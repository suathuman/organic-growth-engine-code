/** Onboards (or re-syncs) a brand from a manifest file. A human/operator act on the app role within one tenant.
 *  Usage: tsx scripts/brand-onboard.ts <tenantId> <manifest.json> [--dry-run]     (database: OGE_DB, default oge_dev) */
import fs from 'node:fs';
import { createPool } from '../infrastructure/database/db.js';
import { onboardBrand } from '../apps/operator/brand-onboard.js';
const [tenantId, file] = process.argv.slice(2).filter(a => !a.startsWith('--')); const dryRun = process.argv.includes('--dry-run');
if (!tenantId || !file) { console.error('usage: brand-onboard <tenantId> <manifest.json> [--dry-run]'); process.exit(2); }
const pool = createPool('oge_app', process.env.OGE_DB ?? 'oge_dev', 2);
try { console.log(JSON.stringify(await onboardBrand(pool, tenantId, JSON.parse(fs.readFileSync(file, 'utf8')), { dryRun }), null, 2)); }
finally { await pool.end(); }
