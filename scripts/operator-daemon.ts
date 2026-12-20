/**
 * Operator daemon CLI (H-NEW-1): the only process that holds the oge_operator role. Confirms pending OAuth consents for one tenant.
 * Usage: tsx scripts/operator-daemon.ts <tenantId>      env: OGE_DB (default oge_dev), OGE_CONSENT_POLL_MS (default 15000)
 * Credentials: Keychain `pg/oge_operator` (moves to the admin keychain with C1b). Run it as its own launch unit (ops/launchd, WP-10).
 */
import { createPool } from '../infrastructure/database/db.js';
import { productionOAuthDeps } from '../apps/api/oauth-prod.js';
import { runConsentDaemon } from '../apps/operator/consent-daemon.js';

const tenantId = process.argv[2] ?? '';
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tenantId)) { console.error('usage: operator-daemon.ts <tenantId>'); process.exit(2); }
const db = process.env.OGE_DB ?? 'oge_dev';
const pool = createPool('oge_app', db, 2);
const deps = productionOAuthDeps(pool, db, { operator: true });
const ac = new AbortController();
for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => { process.stderr.write(`[operator-daemon] ${s}: stopping\n`); ac.abort(); });
process.stderr.write(`[operator-daemon] tenant ${tenantId} on ${db}: confirming pending consents every ${Number(process.env.OGE_CONSENT_POLL_MS ?? 15000)} ms\n`);
await runConsentDaemon(deps, tenantId, { pollMs: Number(process.env.OGE_CONSENT_POLL_MS ?? 15000), signal: ac.signal, log: l => process.stdout.write(l + '\n') });
const op = await Promise.resolve(deps.operatorPool()).catch(() => null); await op?.end(); await pool.end();
