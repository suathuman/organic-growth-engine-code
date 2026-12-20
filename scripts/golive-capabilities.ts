/**
 * Go-live capability provisioning CLI (operator role, A3 act). Dry-run unless --apply. Logic + gates: apps/operator/capabilities.ts.
 * Usage: OGE_OPERATOR=<name> tsx scripts/golive-capabilities.ts <tenantId> <accountId> --status DOC_VERIFIED|LIVE_VERIFIED|OPERATIONAL --markets US[,DE]
 *          [--basis "<evidence run id | owner pilot acceptance>"]   (required for LIVE_VERIFIED / OPERATIONAL)
 *          [--ai-label true|false|unknown] [--own-brand-label …] [--paid-label …] [--automation true|false|unknown]
 *          [--valid-days 14] [--scope-days 30] [--rate-limit <posts/day>] [--note "…"] [--apply]     env: OGE_DB (default oge_dev)
 * It re-reads the connected account from the provider and refuses unless the Guardian-attested ownership evidence AND the live readback
 * both show the registered subject. Writes (only with --apply, one transaction, audited): a capability_registry revision and a
 * permission_scopes row, each skipped when an identical live one already exists. Prints JSON; never prints a token.
 */
import { createPool } from '../infrastructure/database/db.js';
import { fetchOAuthTransport } from '../integrations/oauth/http.js';
import { keychainStore } from '../integrations/oauth/secret-store.js';
import { CapabilityError, provisionCapabilities, type CapStatus, type Tri } from '../apps/operator/capabilities.js';

const [tenantId = '', accountId = '', ...rest] = process.argv.slice(2);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
if (!UUID.test(tenantId) || !UUID.test(accountId)) { console.error('usage: golive-capabilities.ts <tenantId> <accountId> --status … --markets … [--apply]  (see header)'); process.exit(2); }
const flag = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
const num = (n: string) => { const v = flag(n); return v === undefined ? undefined : Number(v); };
const tri = (n: string) => flag(n) as Tri | undefined;
const pool = createPool('oge_operator', process.env.OGE_DB ?? 'oge_dev', 2);   // the role is the boundary (0035); its password lives in the admin keychain
try {
  const labels = { ...(tri('ai-label') && { ai: tri('ai-label')! }), ...(tri('own-brand-label') && { ownBrand: tri('own-brand-label')! }), ...(tri('paid-label') && { paid: tri('paid-label')! }) };
  const r = await provisionCapabilities(pool, { http: fetchOAuthTransport(), secrets: keychainStore }, {
    tenantId, accountId, operator: process.env.OGE_OPERATOR ?? '', apply: rest.includes('--apply'), status: (flag('status') ?? '') as CapStatus,
    ...(flag('basis') && { basis: flag('basis')! }), markets: (flag('markets') ?? '').split(',').filter(Boolean),
    ...(num('valid-days') !== undefined && { validDays: num('valid-days')! }), ...(num('scope-days') !== undefined && { scopeDays: num('scope-days')! }),
    ...(num('rate-limit') !== undefined && { rateLimitPerDay: num('rate-limit')! }), ...(tri('automation') && { automation: tri('automation')! }), labels, ...(flag('note') && { note: flag('note')! }) });
  console.log(JSON.stringify(r, null, 1));
  if (r.mode === 'dry-run') console.error('dry-run: nothing written. Re-run with --apply to write the rows above.');
} catch (e) { console.error(`refused: ${e instanceof CapabilityError ? e.message : (e as Error).message}`); process.exitCode = e instanceof CapabilityError ? 1 : 1; } finally { await pool.end(); }
