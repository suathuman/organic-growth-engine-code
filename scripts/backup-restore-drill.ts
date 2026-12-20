import { readSecret } from '../infrastructure/security/keychain.js';
/**
 * T19 backup/restore drill: dump a DB with the read-only backup role, restore into a fresh drill DB as the local
 * superuser (unix socket, SCRAM password from Keychain — C1), and compare exact per-table row counts + content checksums,
 * sequence positions and a schema fingerprint (policies, triggers, functions, grants, FORCE RLS). Audit M-11: the source
 * fingerprint is taken in the SAME snapshot pg_dump uses (pg_export_snapshot → --snapshot), so the comparison is exact.
 * Measures dump time, restore time (RTO proxy) and records evidence JSON. Never touches the source DB.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { backup } from '../infrastructure/database/migrate.js';
import { PIXI_BIN, PROJECT_DIR, CODE_DIR, connectionConfig } from '../infrastructure/database/config.js';

const SRC = process.argv[2] ?? 'oge_dev';
const DRILL = `oge_restore_drill_${Date.now()}`;
const SOCK = path.join(PROJECT_DIR, 'daten/run');
// C1: superuser needs its password (Keychain) — no trust auth any more; passed via env, never argv.
const SUPER_PW = readSecret('keychain:oge/pg/oge_super');
const su = (args: string[]) => execFileSync(path.join(PIXI_BIN, args[0]!), ['-w', ...args.slice(1)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PGPASSWORD: SUPER_PW } }).toString();

async function snapshotWith(c: pg.Client) {
  {
    const tables = (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname='oge' ORDER BY 1`)).rows.map(r => r.tablename as string);
    const out: Record<string, { rows: number; md5: string }> = {};
    for (const t of tables) {
      const r = (await c.query(`SELECT count(*)::int n, coalesce(md5(string_agg(md5(x::text), '' ORDER BY md5(x::text))), '') h FROM oge.${t} x`)).rows[0];
      out[t] = { rows: r.n, md5: r.h };
    }
    const mig = (await c.query(`SELECT version, checksum FROM public.schema_migrations ORDER BY 1`)).rows;
    const seqs: Record<string, string> = {};
    for (const s of (await c.query(`SELECT sequencename FROM pg_sequences WHERE schemaname='oge' ORDER BY 1`)).rows.map(r => r.sequencename as string))
      seqs[s] = (await c.query(`SELECT last_value::text || ':' || is_called AS v FROM oge.${s}`)).rows[0].v;
    const fp = async (sql: string) => (await c.query(`SELECT count(*)::int n, coalesce(md5(string_agg(x, '|' ORDER BY x)), '') h FROM (${sql}) q(x)`)).rows[0] as { n: number; h: string };
    const schema = {
      policies: await fp(`SELECT tablename||':'||policyname||':'||cmd||':'||coalesce(qual,'')||':'||coalesce(with_check,'') FROM pg_policies WHERE schemaname='oge'`),
      triggers: await fp(`SELECT tgrelid::regclass::text||':'||tgname||':'||pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text LIKE 'oge.%'`),
      functions: await fp(`SELECT p.proname||':'||md5(p.prosrc)||':'||p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='oge'`),
      grants: await fp(`SELECT grantee||':'||table_name||':'||privilege_type FROM information_schema.role_table_grants WHERE table_schema='oge'`),
      force_rls: await fp(`SELECT c.relname||':'||c.relrowsecurity||':'||c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='oge' AND c.relkind='r'`),
    };
    return { tables: out, migrations: mig, sequences: seqs, schema };
  }
}
async function snapshot(db: string) {
  const c = new pg.Client(connectionConfig('oge_backup', db)); await c.connect();
  try { return await snapshotWith(c); } finally { await c.end(); }
}

const t0 = Date.now();
// One snapshot for both the reference fingerprint and pg_dump (no drift between "before" and the dump).
const src = new pg.Client(connectionConfig('oge_backup', SRC)); await src.connect();
await src.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
const snapId = (await src.query('SELECT pg_export_snapshot() AS s')).rows[0].s as string;
const before = await snapshotWith(src);
const tDump0 = Date.now(); const file = backup(SRC, { snapshot: snapId })!; const dumpMs = Date.now() - tDump0;
await src.query('COMMIT'); await src.end();
const tRes0 = Date.now();
su(['createdb', '-h', SOCK, '-p', '55432', '-U', 'oge_super', '-O', 'oge_owner', DRILL]);
su(['pg_restore', '-h', SOCK, '-p', '55432', '-U', 'oge_super', '-d', DRILL, '--exit-on-error', file]);
const restoreMs = Date.now() - tRes0;
const after = await snapshot(DRILL);
const mismatches = Object.keys({ ...before.tables, ...after.tables }).filter(t => JSON.stringify(before.tables[t]) !== JSON.stringify(after.tables[t]));
const migOk = JSON.stringify(before.migrations) === JSON.stringify(after.migrations);
const seqMismatch = Object.keys({ ...before.sequences, ...after.sequences }).filter(k => before.sequences[k] !== after.sequences[k]);
const schemaMismatch = Object.keys(before.schema).filter(k => JSON.stringify((before.schema as Record<string, unknown>)[k]) !== JSON.stringify((after.schema as Record<string, unknown>)[k]));
const RTO_TARGET_MS = Number(process.env.OGE_RTO_TARGET_MS ?? 15 * 60_000);
// RLS still enforced after restore?
const drillPolicies = Number(su(['psql', '-h', SOCK, '-p', '55432', '-U', 'oge_super', '-d', DRILL, '-Atc', `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='oge' AND c.relkind='r' AND c.relforcerowsecurity`]).trim());
const result = {
  run_id: `restore-drill-${new Date().toISOString()}`, source_db: SRC, drill_db: DRILL, dump_file: path.relative(PROJECT_DIR, file),
  dump_bytes: fs.statSync(file).size, dump_ms: dumpMs, restore_ms: restoreMs, total_ms: Date.now() - t0,
  tables_compared: Object.keys(before.tables).length, total_rows: Object.values(before.tables).reduce((a, b) => a + b.rows, 0),
  row_and_content_mismatches: mismatches, migrations_match: migOk, force_rls_tables_after_restore: drillPolicies,
  sequence_mismatches: seqMismatch, schema_fingerprint_mismatches: schemaMismatch, schema_fingerprint: before.schema,
  rto_target_ms: RTO_TARGET_MS, rto_met: restoreMs <= RTO_TARGET_MS,
  passed: mismatches.length === 0 && migOk && seqMismatch.length === 0 && schemaMismatch.length === 0 && restoreMs <= RTO_TARGET_MS,
  not_covered: ['CAS media bytes (daten/media) — separate copy/verify needed', 'Keychain secrets and cluster roles (pg_dumpall --globals)', 'off-device copy (dump lives on the same SSD = same failure domain)', 'PITR/WAL archiving: RPO = time since last dump'],
  note: 'Local drill. Snapshot-consistent comparison. Drill DB kept (no deletion) — drop manually if desired.',
};
// Evidence goes to the run directory given by OGE_EVIDENCE_DIR (never into an older run); exclusive create, no overwrite.
const dir = process.env.OGE_EVIDENCE_DIR ? path.resolve(process.env.OGE_EVIDENCE_DIR) : path.join(CODE_DIR, 'evidence/runs', `${new Date().toISOString().slice(0, 10)}-restore-drill`);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `restore-drill-${SRC}-${Date.now()}.json`), JSON.stringify(result, null, 1), { flag: 'wx' });
console.log(JSON.stringify(result, null, 1));
if (!result.passed) process.exit(1);
