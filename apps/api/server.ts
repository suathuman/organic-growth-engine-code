/**
 * REST v1 (spec §16.2). Loopback only, bearer token resolved by hash via SECURITY DEFINER fn, scope-checked per route,
 * strict JSON schemas (additionalProperties:false), mutations need Idempotency-Key, brand-bound IDs, no shell/URL execution.
 * Long jobs return job state; nothing pretends to be synchronously complete.
 */
import crypto from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { getJob, requestCancelIn } from '../../engines/orchestrator/tasks.js';
import { requestStopIn, type StopLevel } from '../../guardian/emergency-stop/stop.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import { redact } from '../../infrastructure/security/redact.js';
import { registerWebhookRoutes, WEBHOOK_PREFIX, type WebhookDeps } from './webhooks.js';
import { isConsoleStatic, registerConsoleRoutes, type ConsoleApprover } from './console-routes.js';

export type ApiScope = 'brand:write' | 'brand:read' | 'job:read' | 'job:write' | 'system:stop' | 'system:stop:global' | 'console:read' | 'release:approve';
interface Principal { tokenId: string; tenantId: string; brandId: string | null; scopes: string[] }
declare module 'fastify' { interface FastifyRequest { principal?: Principal } }

const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const IDEM = /^[A-Za-z0-9_-]{16,128}$/;

/** The shared auth/idempotency core of every REST process (main API and the loopback approver, ADR-028). Moved out of buildServer verbatim. */
export interface ApiCore {
  app: FastifyInstance; err: (reply: FastifyReply, code: number, error: string) => FastifyReply;
  need: (s: ApiScope) => (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>; needIdem: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  scopeOf: (req: FastifyRequest) => Scope; audit: (c: Client, req: FastifyRequest, action: string, objectType: string, objectId: string, detail: unknown) => Promise<unknown>;
  idempotent: (req: FastifyRequest, reply: FastifyReply, run: (c: Client) => Promise<{ code: number; body: unknown; replay?: boolean }>) => Promise<unknown>;
}
export const LOOPBACK_IPS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

export function createApiCore(pool: Pool, o: { exempt?: (req: FastifyRequest) => boolean; beforeAuth?: (app: FastifyInstance) => void } = {}): ApiCore {
  const app = Fastify({
    logger: false, bodyLimit: 64 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false, allErrors: false } },
  });

  const err = (reply: FastifyReply, code: number, error: string) => reply.code(code).send({ error });

  app.addHook('onRequest', async (req, reply) => {
    if (!LOOPBACK_IPS.includes(req.ip)) return err(reply, 403, 'loopback_only');
  });
  o.beforeAuth?.(app);   // approver: CORS + route allowlist run BEFORE auth (a preflight carries no bearer token; unknown paths must not reach the DB)
  app.addHook('onRequest', async (req, reply) => {
    if (o.exempt?.(req)) return; // webhooks: provider HMAC over the raw body is the authentication (apps/api/webhooks.ts); console static shell: ADR-023
    const h = req.headers.authorization;
    if (typeof h !== 'string' || !/^Bearer [A-Za-z0-9_-]{32,128}$/.test(h)) return err(reply, 401, 'unauthenticated');
    const sha = crypto.createHash('sha256').update(h.slice(7)).digest('hex');
    const r = await pool.query('SELECT token_id, tenant_id, brand_id, scopes FROM oge.resolve_api_token($1)', [sha]);
    if (!r.rowCount) return err(reply, 401, 'unauthenticated');
    const row = r.rows[0];
    req.principal = { tokenId: row.token_id, tenantId: row.tenant_id, brandId: row.brand_id, scopes: row.scopes };
  });
  const need = (s: ApiScope) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.principal?.scopes.includes(s)) return err(reply, 403, `missing_scope:${s}`);
  };
  const needIdem = async (req: FastifyRequest, reply: FastifyReply) => {
    const k = req.headers['idempotency-key'];
    if (typeof k !== 'string' || !IDEM.test(k)) return err(reply, 400, 'idempotency_key_required');
  };
  const scopeOf = (req: FastifyRequest): Scope => ({ tenantId: req.principal!.tenantId, brandId: req.principal!.brandId });
  const audit = (c: Client, req: FastifyRequest, action: string, objectType: string, objectId: string, detail: unknown) =>
    c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [req.principal!.tenantId, req.principal!.brandId, `api-token:${req.principal!.tokenId}`, action, objectType, objectId, JSON.stringify(redact(detail))]);

  /**
   * Review #13: Idempotency-Key is persisted per token. The key row, the mutation, its audit event and the stored response
   * commit in ONE transaction. Same key + same request → stored response replayed (header idempotent-replay: true).
   * Same key + different request → 409. A concurrent duplicate blocks on the key row until the first commits, then replays.
   * If the mutation throws, everything rolls back (no half-recorded key; the client may retry with the same key).
   */
  type Out = { code: number; body: unknown; replay?: boolean };
  const idempotent = async (req: FastifyRequest, reply: FastifyReply, run: (c: Client) => Promise<Out>) => {
    const p = req.principal!; const key = req.headers['idempotency-key'] as string;
    const reqHash = crypto.createHash('sha256').update(`${req.method}\n${req.url}\n${canonicalJson((req.body ?? null) as never)}`).digest('hex');
    const out = await withScope(pool, scopeOf(req), async c => {
      const ins = await c.query(`INSERT INTO oge.api_idempotency(tenant_id, brand_id, token_id, idem_key, route, request_sha256) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (token_id, idem_key) DO NOTHING RETURNING 1`, [p.tenantId, p.brandId, p.tokenId, key, req.routeOptions.url ?? req.url, reqHash]);
      if (!ins.rowCount) {
        const ex = (await c.query(`SELECT request_sha256, status_code, response FROM oge.api_idempotency WHERE token_id=$1 AND idem_key=$2`, [p.tokenId, key])).rows[0];
        if (!ex || ex.request_sha256 !== reqHash) return { code: 409, body: { error: 'idempotency_key_reused_with_different_request' } };
        if (ex.status_code == null) return { code: 409, body: { error: 'idempotency_in_progress' } };
        return { code: ex.status_code as number, body: ex.response, replay: true };
      }
      const r = await run(c);
      await c.query(`UPDATE oge.api_idempotency SET status_code=$3, response=$4::jsonb, completed_at=now() WHERE token_id=$1 AND idem_key=$2`, [p.tokenId, key, r.code, JSON.stringify(r.body)]);
      return r;
    });
    if (out.replay) reply.header('idempotent-replay', 'true');
    return reply.code(out.code).send(out.body);
  };

  app.setErrorHandler((e: { validation?: unknown; statusCode?: number }, _req, reply) => {
    if (e.validation) return err(reply, 400, 'invalid_request');
    if (e.statusCode && e.statusCode < 500) return err(reply, e.statusCode, 'bad_request');
    return err(reply, 500, 'internal_error'); // never leak internals
  });
  return { app, err, need, needIdem, scopeOf, audit, idempotent };
}

export function buildServer(pool: Pool, opts: { webhooks?: WebhookDeps; now?: () => Date; consoleEnv?: { db: string; demo: boolean }; approver?: ConsoleApprover; approverOrigin?: string } = {}): FastifyInstance {
  const { app, err, need, needIdem, scopeOf, audit, idempotent } = createApiCore(pool, {
    exempt: req => req.url.startsWith(WEBHOOK_PREFIX) || isConsoleStatic(req.method, req.url),
  });

  app.post('/v1/brands', {
    preHandler: [need('brand:write'), needIdem],
    schema: { body: { type: 'object', additionalProperties: false, required: ['slug', 'name', 'default_currency', 'timezone'], properties: {
      slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,62}$' }, name: { type: 'string', minLength: 1, maxLength: 200 },
      default_currency: { type: 'string', pattern: '^[A-Z]{3}$' }, timezone: { type: 'string', pattern: '^[A-Za-z_]+/[A-Za-z_]+$' },
      legal_country: { type: 'string', pattern: '^[A-Z]{2}$' } } } },
  }, async (req, reply) => {
    if (req.principal!.brandId) return err(reply, 403, 'brand_scoped_token_cannot_create_brands');
    const b = req.body as { slug: string; name: string; default_currency: string; timezone: string; legal_country?: string };
    return idempotent(req, reply, async c => {
      const ins = await c.query(`INSERT INTO oge.brands(tenant_id, slug, name, default_currency, timezone, legal_country) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id, slug, status, revision`, [req.principal!.tenantId, b.slug, b.name, b.default_currency, b.timezone, b.legal_country ?? null]);
      let res: { created: boolean; same?: boolean; brand: { id: string; slug: string; status: string; revision: number } };
      if (ins.rowCount) res = { created: true, brand: ins.rows[0] };
      else {
        const ex = (await c.query(`SELECT id, slug, status, revision, name, default_currency, timezone, legal_country FROM oge.brands WHERE slug=$1`, [b.slug])).rows[0];
        const same = ex.name === b.name && ex.default_currency.trim() === b.default_currency && ex.timezone === b.timezone && (ex.legal_country ?? undefined) === b.legal_country;
        res = { created: false, same, brand: { id: ex.id, slug: ex.slug, status: ex.status, revision: ex.revision } };
      }
      if (!res.created && !res.same) return { code: 409, body: { error: 'slug_exists_with_different_payload' } };
      await audit(c, req, 'brand.create', 'brand', res.brand.id, { slug: b.slug, created: res.created });
      return { code: res.created ? 201 : 200, body: { brand: res.brand, created: res.created } };
    });
  });

  const idParam = { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', pattern: UUID } } };

  app.get('/v1/jobs/:id', { preHandler: [need('job:read')], schema: { params: idParam } }, async (req, reply) => {
    const j = await getJob(pool, scopeOf(req), (req.params as { id: string }).id);
    if (!j) return err(reply, 404, 'not_found'); // also for other tenants' jobs: no existence oracle
    return { job_id: j.id, brand_id: j.brand_id, kind: j.kind, status: j.state, attempts: j.attempts, blocked_reason: j.state.startsWith('WAIT_') ? j.state : null,
      last_error: j.last_error, updated_at: j.updated_at };
  });

  app.post('/v1/jobs/:id/cancel', { preHandler: [need('job:write'), needIdem], schema: { params: idParam } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    return idempotent(req, reply, async c => {
      const state = await requestCancelIn(c, id);
      if (!state) return { code: 404, body: { error: 'not_found' } };
      await audit(c, req, 'job.cancel', 'job', id, { state });
      return { code: 202, body: { job_id: id, status: state, confirmed: state === 'CANCELED_CONFIRMED' } }; // CANCEL_REQUESTED ≠ success
    });
  });

  app.post('/v1/system/stop', {
    preHandler: [need('system:stop'), needIdem],
    schema: { body: { type: 'object', additionalProperties: false, required: ['level', 'reason'], properties: {
      level: { type: 'string', enum: ['global', 'tenant', 'brand', 'account', 'campaign', 'task'] }, target_id: { type: 'string', pattern: UUID },
      reason: { type: 'string', minLength: 3, maxLength: 500 } } } },
  }, async (req, reply) => {
    const b = req.body as { level: StopLevel; target_id?: string; reason: string };
    if (b.level === 'global' && !req.principal!.scopes.includes('system:stop:global')) return err(reply, 403, 'missing_scope:system:stop:global');
    if (req.principal!.brandId && (b.level === 'global' || b.level === 'tenant' || (b.level === 'brand' && b.target_id !== req.principal!.brandId))) return err(reply, 403, 'outside_token_brand');
    if (b.level === 'global') return err(reply, 403, 'global_stop_operator_only'); // review #4: operator CLI path only
    if (!['global', 'tenant'].includes(b.level) && !b.target_id) return err(reply, 400, 'target_id_required');
    return idempotent(req, reply, async c => {
      let id: string;
      try { id = await requestStopIn(c, scopeOf(req), b.level, b.target_id ?? null, b.reason, `api-token:${req.principal!.tokenId}`); } // audits in-tx
      catch (e) { if (String((e as Error).message).includes('not found in scope')) return { code: 404, body: { error: 'target_not_found' } }; throw e; }
      return { code: 202, body: { stop_id: id, level: b.level, note: 'Local dispatch blocked. In-flight/remote scheduled effects are reconciled separately; cancellation is not guaranteed.' } };
    });
  });

  registerConsoleRoutes(app, pool, { need, needIdem, scopeOf, idempotent, audit, err, ...(opts.approverOrigin && { approverOrigin: opts.approverOrigin }), ...(opts.now && { now: opts.now }), ...(opts.consoleEnv && { env: opts.consoleEnv }), ...(opts.approver && { approver: opts.approver }) });
  if (opts.webhooks) void app.register(async a => { await registerWebhookRoutes(a, pool, opts.webhooks!); });
  return app;
}

/** Mint a token for a tenant/brand. Returns the raw token ONCE — caller must store it in Keychain, never print/log it. */
export async function mintToken(pool: Pool, scope: Scope, label: string, scopes: ApiScope[], ttlMs: number): Promise<{ tokenId: string; token: string }> {
  const token = crypto.randomBytes(32).toString('base64url');
  const sha = crypto.createHash('sha256').update(token).digest('hex');
  const r = await withScope(pool, scope, c => c.query(`INSERT INTO oge.api_tokens(tenant_id, brand_id, token_sha256, label, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [scope.tenantId, scope.brandId ?? null, sha, label, scopes, new Date(Date.now() + ttlMs)]));
  return { tokenId: r.rows[0].id, token };
}
