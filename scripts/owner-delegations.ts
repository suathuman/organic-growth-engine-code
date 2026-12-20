/** O8/O9 owner delegations, recorded by the OPERATOR (never by the worker; default DRY RUN). The document names who decided, where and when.
 *  Usage: tsx scripts/owner-delegations.ts <tenantId> <brandId> community|release <delegation.json> [--apply]
 *         tsx scripts/owner-delegations.ts <tenantId> <brandId> summary        (read-only: the day's summary + the owner's <=2-minute tap list)
 *  database: OGE_DB (default oge_dev) */
import fs from 'node:fs';
import { createPool } from '../infrastructure/database/db.js';
import { grantCommunityDelegation } from '../apps/operator/community-delegation.js';
import { grantReleaseDelegation } from '../apps/operator/release-delegation.js';
import { dailySummary } from '../engines/account-lifecycle/warmup-daily.js';
const [tenantId = '', brandId = '', kind = '', file] = process.argv.slice(2).filter(a => !a.startsWith('--')); const apply = process.argv.includes('--apply');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
if (!UUID.test(tenantId) || !UUID.test(brandId) || !['community', 'release', 'summary'].includes(kind) || (kind !== 'summary' && !file)) { console.error('usage: see header'); process.exit(2); }
const S = { tenantId, brandId }; const db = process.env.OGE_DB ?? 'oge_dev';
const pool = createPool(kind === 'summary' ? 'oge_app' : 'oge_operator', db, 2);
try {
  const doc = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const r = kind === 'summary' ? await dailySummary(pool, S, new Date())
    : kind === 'community' ? await grantCommunityDelegation(pool, S, doc, { dryRun: !apply }) : await grantReleaseDelegation(pool, S, doc, { dryRun: !apply });
  console.log(JSON.stringify(r, null, 2));
} catch (e) { console.error(`refused: ${(e as Error).message}`); process.exitCode = 1; } finally { await pool.end(); }
