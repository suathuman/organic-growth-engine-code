/** Starts REST v1 on 127.0.0.1 only (default port 55470) + the OAuth callback listener (127.0.0.1:55471, its own server: the
 *  browser redirect carries no bearer token, ADR-021). */
import { createPool } from '../../infrastructure/database/db.js';
import { buildServer } from './server.js';
import { oauthRoutes, buildOAuthCallbackServer } from './oauth-routes.js';
import { OAUTH_PORT, productionOAuthDeps } from './oauth-prod.js';
const db = process.env.OGE_DB ?? 'oge_dev';
const pool = createPool('oge_app', db);
const oauthDeps = productionOAuthDeps(pool);
// ADR-028: the Command Wall talks to the SEPARATE loopback approver (apps/approver); this process never gets the approval key or pool.
const approverOrigin = process.env.OGE_APPROVER_ORIGIN ?? `http://127.0.0.1:${process.env.OGE_APPROVER_PORT ?? 55472}`;
const app = buildServer(pool, { consoleEnv: { db, demo: db !== 'oge_dev' }, approverOrigin });
await app.register(oauthRoutes, { deps: oauthDeps });
await app.listen({ host: '127.0.0.1', port: Number(process.env.OGE_API_PORT ?? 55470) });
const cb = buildOAuthCallbackServer(oauthDeps);
await cb.listen({ host: '127.0.0.1', port: OAUTH_PORT });
console.log(`Komuta Duvarı: http://127.0.0.1:${process.env.OGE_API_PORT ?? 55470}/console`);
console.log(`OGE API listening on http://127.0.0.1:${process.env.OGE_API_PORT ?? 55470} · OAuth callback on http://127.0.0.1:${OAUTH_PORT}`);
