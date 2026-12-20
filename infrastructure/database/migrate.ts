import { preflight } from '../storage/guardian.js';
/** Ordered SQL migration runner with checksums and pre-apply backup (spec §3.1: migration, backup, rollback). */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { CODE_DIR, PROJECT_DIR, PIXI_BIN, connectionConfig } from './config.js';

const DIR = path.join(CODE_DIR, 'infrastructure/database/migrations');
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function list() {
  return fs.readdirSync(DIR).filter(f => /^\d{4}_.+\.up\.sql$/.test(f)).sort().map(f => {
    const version = f.slice(0, 4); const up = fs.readFileSync(path.join(DIR, f), 'utf8');
    const downFile = path.join(DIR, f.replace('.up.sql', '.down.sql'));
    if (!fs.existsSync(downFile)) throw new Error(`missing down migration for ${f}`);
    return { version, name: f, up, down: fs.readFileSync(downFile, 'utf8'), checksum: sha(up) };
  });
}

export function backup(database: string, opts: { snapshot?: string } = {}): string | null {
  preflight(1024 ** 3); // Storage Guardian: dumps go to the SSD only, with reserve

  const dir = path.join(PROJECT_DIR, 'daten/backups'); fs.mkdirSync(dir, { recursive: true });
  const cfg = connectionConfig('oge_backup', database); // ADR-013: owner cannot dump FORCE-RLS tables
  const file = path.join(dir, `${database}-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`);
  execFileSync(path.join(PIXI_BIN, 'pg_dump'), ['-Fc', ...(opts.snapshot ? [`--snapshot=${opts.snapshot}`] : []), '-h', cfg.host, '-p', String(cfg.port), '-U', cfg.user, '-f', file, database], { env: { ...process.env, PGPASSWORD: cfg.password }, stdio: ['ignore', 'ignore', 'inherit'] });
  fs.chmodSync(file, 0o600);
  return file;
}

export async function migrate(direction: 'up' | 'down', database = process.env.OGE_DB ?? 'oge_dev', opts: { backup?: boolean; log?: (s: string) => void } = {}) {
  const log = opts.log ?? console.log;
  const c = new pg.Client(connectionConfig('oge_owner', database)); await c.connect();
  try {
    await c.query('CREATE TABLE IF NOT EXISTS public.schema_migrations (version text PRIMARY KEY, name text NOT NULL, checksum char(64) NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    const applied = new Map((await c.query('SELECT version, checksum FROM public.schema_migrations')).rows.map(r => [r.version, r.checksum]));
    const all = list();
    const lastApplied = [...applied.keys()].sort().at(-1);
    for (const m of all) if (applied.has(m.version) && applied.get(m.version) !== m.checksum && !(direction === 'down' && m.version === lastApplied))
      throw new Error(`checksum drift in applied migration ${m.name} — write a new migration instead (or roll back the last one)`);
    const pending = direction === 'up' ? all.filter(m => !applied.has(m.version)) : all.filter(m => applied.has(m.version)).slice(-1);
    if (!pending.length) { log('no migrations to run'); return []; }
    if (opts.backup ?? database !== 'oge_test') log(`backup: ${backup(database)}`);
    for (const m of pending) {
      await c.query('BEGIN');
      try {
        await c.query(direction === 'up' ? m.up : m.down);
        if (direction === 'up') await c.query('INSERT INTO public.schema_migrations(version,name,checksum) VALUES ($1,$2,$3)', [m.version, m.name, m.checksum]);
        else await c.query('DELETE FROM public.schema_migrations WHERE version=$1', [m.version]);
        await c.query('COMMIT'); log(`${direction} ${m.name}`);
      } catch (e) { await c.query('ROLLBACK'); throw e; }
    }
    return pending.map(m => m.name);
  } finally { await c.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] === 'down' ? 'down' : 'up';
  migrate(dir).catch(e => { console.error(String(e.message ?? e)); process.exit(1); });
}
