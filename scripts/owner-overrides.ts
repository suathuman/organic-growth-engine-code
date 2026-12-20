/** Records a brand's owner-overrides document (who/where/when decided) as audit `brand.owner_overrides`. Operator act.
 *  Usage: tsx scripts/owner-overrides.ts <tenantId> <owner-overrides.json> [--apply]   (default: dry run; database: OGE_DB, default oge_dev) */
import fs from 'node:fs';
import { createPool } from '../infrastructure/database/db.js';
import { recordOwnerOverrides } from '../apps/operator/owner-overrides.js';
const [tenantId, file] = process.argv.slice(2).filter(a => !a.startsWith('--')); const apply = process.argv.includes('--apply');
if (!tenantId || !file) { console.error('usage: owner-overrides <tenantId> <owner-overrides.json> [--apply]'); process.exit(2); }
const pool = createPool('oge_operator', process.env.OGE_DB ?? 'oge_dev', 2);
try { console.log(JSON.stringify(await recordOwnerOverrides(pool, tenantId, JSON.parse(fs.readFileSync(file, 'utf8')), { dryRun: !apply, actor: 'operator:owner-overrides' }), null, 2)); }
finally { await pool.end(); }
