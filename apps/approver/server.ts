/**
 * The loopback-only approver HTTP surface (ADR-028 option a). Reuses the console's approve-all handlers and the main API's auth/idempotency
 * core; the ONLY difference is what is registered: GET preview + POST confirm. Everything else is 404 BEFORE auth (no DB access, no oracle).
 * Hook order: loopback ip -> host header -> route allowlist -> CORS (exact console origin) -> bearer auth -> handler.
 */
import type { FastifyInstance } from 'fastify';
import type { Pool } from '../../infrastructure/database/db.js';
import { createApiCore } from '../api/server.js';
import { registerApproveAllRoutes, type ConsoleApprover } from '../api/console-routes.js';

export const APPROVER_ROUTES: Readonly<Record<string, 'GET' | 'POST'>> = Object.freeze({
  '/v1/console/approve-all/preview': 'GET',
  '/v1/console/approve-all/confirm': 'POST',
});
const HOST_OK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\])(:\d{1,5})?$/;   // DNS-rebinding guard; the socket is loopback-only anyway

export function buildApproverServer(pool: Pool, o: { approver: ConsoleApprover; consoleOrigin: string; now?: () => Date }): FastifyInstance {
  const core = createApiCore(pool, {
    beforeAuth: app => {
      app.addHook('onRequest', async (req, reply) => {
        if (!HOST_OK.test(req.headers.host ?? '')) return core.err(reply, 403, 'host_not_allowed');
        const route = APPROVER_ROUTES[req.url.split('?')[0]!];                       // exact path; no trailing slash, no prefix match
        const preflight = req.method === 'OPTIONS';
        if (!route || (!preflight && req.method !== route)) return core.err(reply, 404, 'not_found');   // HEAD/PUT/DELETE/… too
        const origin = req.headers.origin;
        if (origin !== undefined) {
          if (origin !== o.consoleOrigin) return core.err(reply, 403, 'origin_not_allowed');            // no CORS headers for anyone else
          reply.header('access-control-allow-origin', origin).header('vary', 'Origin').header('access-control-expose-headers', 'idempotent-replay');   // no credentials header: bearer only
        }
        if (preflight) {
          if (origin === undefined) return core.err(reply, 404, 'not_found');
          return reply.code(204).header('access-control-allow-methods', `${route}, OPTIONS`).header('access-control-allow-headers', 'authorization, content-type, idempotency-key').header('access-control-max-age', '600').send();
        }
      });
    },
  });
  core.app.setNotFoundHandler((_req, reply) => core.err(reply, 404, 'not_found'));
  registerApproveAllRoutes(core.app, { need: core.need, needIdem: core.needIdem, scopeOf: core.scopeOf, idempotent: core.idempotent, audit: core.audit, err: core.err, approver: o.approver, ...(o.now && { now: o.now }) });
  return core.app;
}
