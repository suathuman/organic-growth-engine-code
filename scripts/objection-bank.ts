/** Imports the owner's objection & reply bank as APPROVED community knowledge (operator act; default DRY RUN).
 *  Usage: tsx scripts/objection-bank.ts <tenantId> <brandId> <objection-reply-bank.md> [--apply]    database: OGE_DB (default oge_dev) */
import fs from 'node:fs';
import { createPool } from '../infrastructure/database/db.js';
import { importObjectionBank, parseObjectionBank } from '../apps/operator/objection-bank.js';
const [tenantId = '', brandId = '', file = ''] = process.argv.slice(2).filter(a => !a.startsWith('--')); const apply = process.argv.includes('--apply');
if (!tenantId || !brandId || !file) { console.error('usage: objection-bank <tenantId> <brandId> <bank.md> [--apply]'); process.exit(2); }
const { cards, skipped } = parseObjectionBank(fs.readFileSync(file, 'utf8'));
const pool = createPool('oge_operator', process.env.OGE_DB ?? 'oge_dev', 2);
try { const r = await importObjectionBank(pool, { tenantId, brandId }, cards, { dryRun: !apply, approvedBy: 'owner (objection bank 2026-12-02, owner chat 2026-12-02)' }); console.log(JSON.stringify({ cards: cards.length, replies: r.rows.length, written: r.written, skipped }, null, 2)); }
finally { await pool.end(); }
