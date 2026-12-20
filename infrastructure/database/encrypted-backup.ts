/**
 * Encrypted backups (master §4.3, T19; audit gap 14). pg_dump (oge_backup role, -Fc) is STREAMED through AES-256-GCM — no
 * plaintext dump ever touches disk. The CAS media store is covered by an encrypted manifest (path, size, sha256 of every blob)
 * so a later copy can be verified completely. Key: Keychain `oge/backup/encryption-key` (32 bytes, generated once, never
 * overwritten). Each backup is immediately decrypted in memory and its sha256 compared (verify-after-write). Measured: duration,
 * bytes, RPO reference (backup time). Off-device copy remains an operator decision (same SSD = same failure domain).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { PIXI_BIN, PROJECT_DIR } from './config.js';
import { addSecret, readSecret } from '../security/keychain.js';

const MAGIC = Buffer.from('OGEENC1\n');
export function backupKey(): Buffer {
  try { const k = Buffer.from(readSecret('keychain:oge/backup/encryption-key'), 'base64'); if (k.length === 32) return k; throw new Error('backup key has wrong length'); }
  catch (e) { if (!/not found/i.test(String((e as Error).message))) throw e; }
  addSecret('backup/encryption-key', crypto.randomBytes(32).toString('base64'));       // addSecret never overwrites
  return backupKey();
}
/** File format: MAGIC | iv(12) | ciphertext | tag(16). */
async function encryptStream(src: NodeJS.ReadableStream, out: string, key: Buffer) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const fd = fs.createWriteStream(out, { mode: 0o600 }); fd.write(MAGIC); fd.write(iv);
  const plainHash = crypto.createHash('sha256'); let plainBytes = 0;
  src.on('data', (d: Buffer) => { plainHash.update(d); plainBytes += d.length; });
  await pipeline(src, c, fd, { end: false } as never).catch(async e => { fd.destroy(); throw e; });
  await new Promise<void>((r, j) => fd.end(c.getAuthTag(), (e?: Error | null) => e ? j(e) : r()));
  return { plainSha256: plainHash.digest('hex'), plainBytes };
}
export function decryptFile(file: string, key: Buffer): Buffer {
  const b = fs.readFileSync(file); if (!b.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not an OGE encrypted backup');
  const iv = b.subarray(MAGIC.length, MAGIC.length + 12), tag = b.subarray(b.length - 16), ct = b.subarray(MAGIC.length + 12, b.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag); return Buffer.concat([d.update(ct), d.final()]);
}
function casManifest(root: string) {
  const files: { rel: string; bytes: number; sha256: string }[] = [];
  const walk = (dir: string) => { if (!fs.existsSync(dir)) return; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p); else if (e.isFile()) files.push({ rel: path.relative(root, p), bytes: fs.statSync(p).size, sha256: crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') }); } };
  walk(root); return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** `conn` = the oge_backup connection, supplied by the OPERATOR script (scripts/backup-encrypted.ts): runtime code never opens privileged roles. */
export async function encryptedBackup(database: string, conn: { host: string; port: number; user: string; password: string }, o: { outDir?: string; casRoot?: string; key?: Buffer } = {}) {
  const t0 = Date.now(); const key = o.key ?? backupKey();
  const dir = path.join(o.outDir ?? path.join(PROJECT_DIR, 'daten/backups/encrypted'), new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cfg = conn;
  const p = spawn(path.join(PIXI_BIN, 'pg_dump'), ['-Fc', '-h', cfg.host, '-p', String(cfg.port), '-U', cfg.user, database], { env: { ...process.env, PGPASSWORD: cfg.password }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; p.stderr.on('data', d => { err += d; });
  const exit = new Promise<number>(r => p.on('close', c => r(c ?? 1)));
  const db = await encryptStream(p.stdout, path.join(dir, `${database}.dump.enc`), key);
  if ((await exit) !== 0) throw new Error(`pg_dump failed: ${err.slice(0, 200)}`);
  const man = Buffer.from(JSON.stringify({ database, at: new Date().toISOString(), dbPlainSha256: db.plainSha256, dbPlainBytes: db.plainBytes, cas: casManifest(o.casRoot ?? path.join(PROJECT_DIR, 'daten/media')) }));
  const { Readable } = await import('node:stream');
  await encryptStream(Readable.from([man]), path.join(dir, 'manifest.json.enc'), key);
  // verify-after-write: decrypt both and compare hashes
  const dec = decryptFile(path.join(dir, `${database}.dump.enc`), key);
  if (crypto.createHash('sha256').update(dec).digest('hex') !== db.plainSha256 || !dec.subarray(0, 5).equals(Buffer.from('PGDMP'))) throw new Error('backup verification failed');
  const m = JSON.parse(decryptFile(path.join(dir, 'manifest.json.enc'), key).toString());
  return { dir, dbBytes: db.plainBytes, casFiles: m.cas.length, ms: Date.now() - t0, verified: true };
}
