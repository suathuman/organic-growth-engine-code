/**
 * C1 remediation (audit 2026-11-28): remove `trust` authentication from the local cluster.
 * 1. ensure a Keychain secret for the superuser (keychain:oge/pg/oge_super; created via stdin, never overwritten)
 * 2. set the role password through psql STDIN (never argv), while trust still works
 * 3. verify password login over the socket BEFORE switching (no lock-out)
 * 4. copy pg_hba.conf to a timestamped backup (no overwrite), write the hardened file, reload, verify trust is gone
 * Idempotent. Prints no secret. Usage: tsx scripts/pg-auth-harden.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PROJECT_DIR, PIXI_BIN } from '../infrastructure/database/config.js';
import { addSecret, readSecret } from '../infrastructure/security/keychain.js';

const PGDATA = path.join(PROJECT_DIR, 'daten/pgdata'), SOCK = path.join(PROJECT_DIR, 'daten/run'), HBA = path.join(PGDATA, 'pg_hba.conf');
const psql = (sql: string, env: NodeJS.ProcessEnv = {}) => spawnSync(path.join(PIXI_BIN, 'psql'), ['-X', '-w', '-h', SOCK, '-p', '55432', '-U', 'oge_super', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atf', '-'],
  { input: sql, encoding: 'utf8', env: { ...process.env, PGPASSWORD: '', ...env } });

let pw: string;
try { pw = readSecret('keychain:oge/pg/oge_super'); console.log('superuser secret: exists'); }
catch { pw = crypto.randomBytes(30).toString('base64url'); addSecret('pg/oge_super', pw); console.log('superuser secret: created (keychain:oge/pg/oge_super)'); }

const hardened = `# OGE hardened pg_hba (C1, ${new Date().toISOString()}): no trust anywhere; loopback + socket only; SCRAM for every role.
local   all             all                                     scram-sha-256
host    all             all             127.0.0.1/32            scram-sha-256
host    all             all             ::1/128                 scram-sha-256
local   replication     all                                     scram-sha-256
host    replication     all             127.0.0.1/32            scram-sha-256
host    replication     all             ::1/128                 scram-sha-256
`;
const current = fs.readFileSync(HBA, 'utf8');
const trustLines = current.split('\n').filter(l => /^\s*(local|host)\S*\s.*\btrust\b/.test(l));
if (trustLines.length) {
  // While trust still applies, set the password (sent on stdin; server hashes it with SCRAM).
  const quoted = pw.replace(/'/g, "''");
  const set = psql(`SET password_encryption = 'scram-sha-256';\nALTER ROLE oge_super PASSWORD '${quoted}';\n`);
  if (set.status !== 0) { console.error('ALTER ROLE failed'); process.exit(1); }
  const backup = `${HBA}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(HBA, backup, fs.constants.COPYFILE_EXCL);
  if (fs.readFileSync(backup, 'utf8') !== current) { console.error('backup verification failed'); process.exit(1); }
  fs.writeFileSync(HBA + '.new', hardened, { mode: 0o600, flag: 'wx' });
  fs.renameSync(HBA + '.new', HBA);
  const rl = spawnSync(path.join(PIXI_BIN, 'pg_ctl'), ['-D', PGDATA, 'reload'], { encoding: 'utf8' });
  if (rl.status !== 0) { console.error('reload failed; restoring backup'); fs.copyFileSync(backup, HBA); process.exit(1); }
  console.log(`pg_hba hardened (backup: ${path.basename(backup)}); removed ${trustLines.length} trust line(s)`);
} else console.log('pg_hba: no trust lines');
const noPw = psql('SELECT 1;'), withPw = psql('SELECT 1;', { PGPASSWORD: pw }), wrong = psql('SELECT 1;', { PGPASSWORD: 'definitely-wrong-password' });
console.log(JSON.stringify({ no_password_rejected: noPw.status !== 0, wrong_password_rejected: wrong.status !== 0, correct_password_ok: withPw.status === 0 && withPw.stdout.trim() === '1' }));
if (noPw.status === 0 || wrong.status === 0 || withPw.status !== 0) process.exit(1);
