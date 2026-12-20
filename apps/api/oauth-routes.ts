/**
 * OAuth routes.
 *  - `oauthRoutes` (Fastify plugin): AUTHENTICATED management API (start, status, select, revoke). Register on the main server AFTER buildServer():
 *        await app.register(oauthRoutes, { deps: oauthDeps });
 *    (the root onRequest hook of server.ts then applies: loopback + bearer; scopes brand:write / brand:read).
 *  - `buildOAuthCallbackServer`: a SEPARATE loopback listener for the provider redirect. The browser redirect cannot carry a bearer
 *    token and server.ts rejects unauthenticated requests, so the callback authenticates by its signed single-use `state` instead.
 *        const cb = buildOAuthCallbackServer(oauthDeps); await cb.listen({ host: '127.0.0.1', port: Number(process.env.OGE_OAUTH_PORT ?? 55471) });
 * Responses never contain tokens, codes or request URLs; the callback page shows a fixed message per result code.
 */
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import { handleCallback, refreshConnection, revokeConnection, selectAccount, startAuthorization, OAuthStartError, type OAuthDeps } from '../../engines/account-manager/oauth-service.js';
import { redactString } from '../../infrastructure/security/redact.js';
import { withScope } from '../../infrastructure/database/db.js';

const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
type Principal = { tenantId: string; brandId: string | null; scopes: string[]; tokenId: string };
const principal = (req: unknown) => (req as { principal?: Principal }).principal;

export const oauthRoutes: FastifyPluginAsync<{ deps: OAuthDeps }> = async (app, { deps }) => {
  const brandScope = (req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    const p = principal(req);
    if (!p) { reply.code(401).send({ error: 'unauthenticated' }); return null; }
    if (!p.brandId) { reply.code(403).send({ error: 'brand_token_required' }); return null; }
    return { p, scope: { tenantId: p.tenantId, brandId: p.brandId } };
  };
  const need = (s: string) => async (req: any, reply: any) => { if (!principal(req)?.scopes.includes(s)) return reply.code(403).send({ error: `missing_scope:${s}` }); };

  app.post('/v1/oauth/authorize', { preHandler: need('brand:write'), schema: { body: { type: 'object', additionalProperties: false, required: ['platform', 'capabilities'], properties: {
    platform: { enum: ['facebook', 'instagram', 'youtube', 'tiktok'] }, provider: { enum: ['meta_facebook', 'meta_instagram', 'google', 'tiktok'] },
    capabilities: { type: 'array', minItems: 1, maxItems: 5, uniqueItems: true, items: { enum: ['publish', 'comments', 'messages', 'insights', 'profile'] } },
    runId: { type: 'string', pattern: UUID }, accountId: { type: 'string', pattern: UUID } } } } }, async (req, reply) => {
    const c = brandScope(req, reply); if (!c) return;
    const b = req.body as any;
    try {
      const r = await startAuthorization(deps, c.scope, { platform: b.platform, ...(b.provider && { provider: b.provider }), capabilities: b.capabilities, ...(b.runId && { runId: b.runId }), ...(b.accountId && { accountId: b.accountId }), actor: `api-token:${c.p.tokenId}` });
      return reply.code(201).send(r);                                  // the URL contains only the signed state + PKCE challenge, never a secret
    } catch (e) { if (e instanceof OAuthStartError) return reply.code(422).send({ error: e.code }); throw e; }
  });

  app.get('/v1/oauth/connections', { preHandler: need('brand:read') }, async (req, reply) => {
    const c = brandScope(req, reply); if (!c) return;
    const rows = (await withScope(deps.pool, c.scope, q => q.query(`SELECT id, provider, status, reason, token_version, access_expires_at, refresh_expires_at, granted_scopes, required_scopes, last_refreshed_at,
      (pending_selection IS NOT NULL) AS selection_pending FROM oge.oauth_connections ORDER BY created_at`))).rows;
    return { connections: rows };                                      // refs are not even selected
  });

  app.post('/v1/oauth/connections/:id/select', { preHandler: need('brand:write'), schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID } }, required: ['id'] },
    body: { type: 'object', additionalProperties: false, required: ['subjectId'], properties: { subjectId: { type: 'string', minLength: 1, maxLength: 128 } } } } }, async (req, reply) => {
    const c = brandScope(req, reply); if (!c) return;
    const r = await selectAccount(deps, c.scope, (req.params as any).id, (req.body as any).subjectId);
    return reply.code(r.ok ? 200 : 422).send({ ok: r.ok, code: r.code, message: r.message, accountId: r.accountId ?? null });
  });

  app.post('/v1/oauth/connections/:id/refresh', { preHandler: need('brand:write'), schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID } }, required: ['id'] } } }, async (req, reply) => {
    const c = brandScope(req, reply); if (!c) return;
    return refreshConnection(deps, c.scope, (req.params as any).id, { force: true });
  });

  app.post('/v1/oauth/connections/:id/revoke', { preHandler: need('brand:write'), schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID } }, required: ['id'] } } }, async (req, reply) => {
    const c = brandScope(req, reply); if (!c) return;
    const r = await revokeConnection(deps, c.scope, (req.params as any).id, `api-token:${c.p.tokenId}`);
    return reply.code(r.status === 'not_found' ? 404 : 200).send(r);
  });
};

const PAGE: Record<string, [number, string]> = {
  connected: [200, 'Account connected. You can close this tab.'], reauthorized: [200, 'Account reconnected. You can close this tab.'],
  selection_required: [200, 'Connected. Several accounts are visible: choose one in OGE.'], no_account_found: [200, 'Connected, but no account of this platform was found yet.'],
  scope_shortfall: [200, 'Connected, but some requested permissions were not granted. Reconnect and approve them.'],
  denied: [200, 'Authorization was cancelled.'], invalid_state: [400, 'Invalid authorization link.'], state_expired: [400, 'This authorization link expired. Start again in OGE.'],
  state_replayed: [400, 'This authorization link was already used.'], exchange_failed: [502, 'The provider did not accept the authorization.'],
  ownership_pending: [200, 'Connected. Ownership verification is pending.'], ownership_unverified: [409, 'The provider did not confirm ownership of this account.'],
  subject_mismatch: [409, 'The authorized account is not the registered account.'], conflict: [409, 'This account cannot be bound (conflict). Ask the operator.'], error: [500, 'Internal error.'],
};
export function buildOAuthCallbackServer(deps: OAuthDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1024 });                   // logger off: req.url carries the code
  app.addHook('onRequest', async (req, reply) => { if (!LOOPBACK.includes(req.ip)) return reply.code(403).send({ error: 'loopback_only' }); });
  app.addHook('onSend', async (_req, reply) => { reply.header('cache-control', 'no-store'); reply.header('referrer-policy', 'no-referrer'); reply.header('x-content-type-options', 'nosniff'); });
  // `/oauth/callback/:provider/` too: TikTok Business redirect URIs must end with `/` (forwarded to this loopback server by the operator's proxy)
  const handler = async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    const q = req.query as Record<string, unknown>;
    const r = await handleCallback(deps, { code: q.code ?? q.auth_code /* TikTok Business names it auth_code (UNVERIFIED) */, state: q.state, error: q.error, error_description: q.error_description }).catch((e: Error) => { deps.log?.({ event: 'oauth.callback.error', msg: redactString(String(e?.message)).slice(0, 200) }); return { ok: false, code: 'error' as const, message: 'error' }; });
    const [status, text] = PAGE[r.code] ?? [500, 'Internal error.'];
    reply.code(status).type('text/html; charset=utf-8').send(`<!doctype html><meta charset="utf-8"><title>OGE</title><p>${text}</p>`);
  };
  app.get('/oauth/callback/:provider', handler); app.get('/oauth/callback/:provider/', handler);
  return app;
}
