/**
 * Loopback-only release approver process (ADR-028 option a): makes the Command Wall "Approve all" button live while the main API never
 * holds the approval key. Env: OGE_APPROVER_PRINCIPAL (required), OGE_APPROVER_PORT (55472), OGE_APPROVER_HOST (127.0.0.1 only),
 * OGE_APPROVER_CONSOLE_ORIGIN (CORS; default http://127.0.0.1:$OGE_API_PORT), OGE_DB (oge_dev). Start: `npm run approver`.
 * The key is read from the admin keychain per confirm; this file never prints or logs it (nor any error text from the keychain).
 */
import { createPool } from '../../infrastructure/database/db.js';
import { assertLoopbackHost, parseApproverConfig, startupBanner } from './config.js';
import { makeKeyLoader } from './key.js';
import { buildApproverServer } from './server.js';

const cfg = parseApproverConfig(process.env);
assertLoopbackHost(cfg.host);
const pool = createPool('oge_approver', cfg.db, 6);   // 0038: oge_approver (inherits oge_app for token lookup + idempotency). >2: idempotent() holds one connection while the batch takes another
const loadKey = makeKeyLoader(cfg.keyRef);
// fail fast on a missing/locked keychain; the key object is discarded at once
let keyReadable = true;
try { loadKey(); } catch { keyReadable = false; }
if (!keyReadable) { console.error(`approver key for ${cfg.principal}: NOT readable (admin keychain missing or locked?) — refusing to start`); await pool.end(); process.exit(1); }
console.log(`approver key for ${cfg.principal}: readable`);
const app = buildApproverServer(pool, { approver: { pool, principal: cfg.principal, loadKey, ...(process.env.OGE_CAS_ROOT && { casRoot: process.env.OGE_CAS_ROOT }) }, consoleOrigin: cfg.consoleOrigin });
await app.listen({ host: cfg.host, port: cfg.port });
console.log(startupBanner(cfg));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void app.close().then(() => pool.end()).then(() => process.exit(0)); });
