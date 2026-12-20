/**
 * Webhook HTTP ingress (audit §3 item 5). Authentication is the provider HMAC over the RAW body bytes — NOT the bearer token — so the
 * routes live in an encapsulated Fastify plugin with its own buffer content-type parser and body limit (the global JSON parser and the
 * 64 KB API limit are untouched). Loopback-only still applies (public exposure = an ingress/tunnel decision, A3).
 *
 *   POST /v1/webhooks/shopify   resolve store by claimed domain → verify with THAT store's secret → inbox (idempotent) → order/lines/attribution
 *   GET  /v1/webhooks/meta      subscription handshake (hub.verify_token, constant-time)
 *   POST /v1/webhooks/meta      X-Hub-Signature-256 over raw body; account resolved pre-auth, then bound by the verifier
 *
 * Responses never reveal why authentication failed (uniform 401 {"error":"unauthorized"}); `onReject` receives the enum reason for ops.
 * Verified-but-unsupported topics/fields are acknowledged with 200 {"status":"ignored"} (a non-2xx would make the provider retry and
 * eventually disable the subscription). Duplicates / replayed bodies / event-id conflicts are acknowledged 200 and never re-applied.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from '../../infrastructure/database/db.js';
import { receiveShopifyDelivery } from '../../integrations/shopify/delivery.js';
import { receiveMetaWebhook, verifySubscription } from '../../integrations/meta/webhook.js';

export const WEBHOOK_PREFIX = '/v1/webhooks/';
export interface WebhookDeps {
  /** Resolves a keychain reference (production: readSecret). Throwing = secret unavailable. */
  secretFor: (ref: string) => string;
  metaAppSecret?: () => string; metaVerifyToken?: () => string;
  now?: () => Date; maxBodyBytes?: number;
  onReject?: (e: { provider: 'shopify' | 'meta'; reason: string }) => void;
}

export async function registerWebhookRoutes(app: FastifyInstance, pool: Pool, deps: WebhookDeps): Promise<void> {
  const limit = deps.maxBodyBytes ?? 1024 * 1024;
  await app.register(async (s) => {
    s.removeAllContentTypeParsers();
    s.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: limit }, (_req, body, done) => done(null, body));
    s.setErrorHandler((e: { statusCode?: number }, _req, reply) => {
      if (e.statusCode === 413) return reply.code(413).send({ error: 'payload_too_large' });
      if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'bad_request' });
      return reply.code(500).send({ error: 'internal_error' });
    });
    const unauthorized = (reply: FastifyReply, provider: 'shopify' | 'meta', reason: string) => { deps.onReject?.({ provider, reason }); return reply.code(401).send({ error: 'unauthorized' }); };
    const rawOf = (b: unknown): Buffer => (Buffer.isBuffer(b) ? b : Buffer.alloc(0));

    s.post(`${WEBHOOK_PREFIX}shopify`, { bodyLimit: limit }, async (req, reply) => {
      const r = await receiveShopifyDelivery(pool, { headers: req.headers, rawBody: rawOf(req.body), secretFor: deps.secretFor, ...(deps.now && { now: deps.now }) });
      if (!r.ok) {
        if (r.reason === 'TOPIC_NOT_ALLOWED') return reply.code(200).send({ status: 'ignored' });
        if (r.reason === 'SECRET_UNAVAILABLE') { deps.onReject?.({ provider: 'shopify', reason: r.reason }); return reply.code(503).send({ error: 'unavailable' }); }
        return unauthorized(reply, 'shopify', r.reason);
      }
      if (r.ingest === 'ACCEPTED') return reply.code(200).send({ status: 'accepted', ...(r.applied && { applied: r.applied }) });
      if (r.ingest === 'DUPLICATE') return reply.code(200).send({ status: 'duplicate' });
      return reply.code(200).send({ status: 'quarantined' }); // conflict/malformed: stored for review, never applied, never retried
    });

    s.get(`${WEBHOOK_PREFIX}meta`, async (req, reply) => {
      let token: string; try { token = deps.metaVerifyToken?.() ?? ''; } catch { token = ''; }
      const v = verifySubscription(req.query as Record<string, string | string[] | undefined>, token);
      if (!v.ok) return unauthorized(reply, 'meta', 'BAD_SUBSCRIPTION');
      return reply.code(200).type('text/plain').send(v.challenge);
    });

    s.post(`${WEBHOOK_PREFIX}meta`, { bodyLimit: limit }, async (req, reply) => {
      const raw = rawOf(req.body);
      // Pre-auth routing only: pick the tenant from the (unsigned) Page/IG id; the verifier then requires a valid HMAC AND that every entry is that account.
      let j: { object?: unknown; entry?: { id?: unknown }[] };
      try { j = JSON.parse(raw.toString('utf8')); } catch { return unauthorized(reply, 'meta', 'BAD_JSON'); }
      const ids = [...new Set((Array.isArray(j.entry) ? j.entry : []).map(e => String(e?.id)))];
      const platform = j.object === 'page' ? 'facebook' : j.object === 'instagram' ? 'instagram' : null;
      if (!platform || ids.length !== 1 || !/^[0-9]{5,25}$/.test(ids[0]!)) return unauthorized(reply, 'meta', 'BAD_OBJECT');
      const rows = (await pool.query(`SELECT tenant_id, brand_id FROM oge.resolve_meta_account($1,$2)`, [platform, ids[0]])).rows;
      if (rows.length !== 1) return unauthorized(reply, 'meta', rows.length ? 'AMBIGUOUS_ACCOUNT' : 'UNKNOWN_ACCOUNT');
      let secret: string; try { secret = deps.metaAppSecret?.() ?? ''; } catch { secret = ''; }
      const r = await receiveMetaWebhook(pool, { tenantId: rows[0].tenant_id }, { headers: req.headers, rawBody: raw, appSecret: secret, boundAccountId: ids[0]!, ...(deps.now && { now: deps.now }) });
      if (!r.verify.ok) {
        if (r.verify.reason === 'FIELD_NOT_ALLOWED') return reply.code(200).send({ status: 'ignored' });
        return unauthorized(reply, 'meta', r.verify.reason);
      }
      return reply.code(200).send({ status: r.ingest?.status === 'ACCEPTED' ? 'accepted' : r.ingest?.status === 'DUPLICATE' ? 'duplicate' : 'quarantined' });
    });
  });
}
