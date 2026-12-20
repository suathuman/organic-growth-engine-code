/** Content-addressed media store (spec §2.1): bytes stored under their SHA-256, tenant/brand scoped directory. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECT_DIR } from '../database/config.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
export const DEFAULT_ROOT = path.join(PROJECT_DIR, 'daten/media');

export function keyFor(tenantId: string, brandId: string, sha: string): string {
  if (!UUID.test(tenantId) || !UUID.test(brandId) || !HEX64.test(sha)) throw new Error('invalid CAS key components');
  return path.posix.join(tenantId, brandId, sha.slice(0, 2), sha);
}

export function put(tenantId: string, brandId: string, bytes: Buffer, root = DEFAULT_ROOT): { sha256: string; storageKey: string; byteSize: number } {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('empty media');
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const storageKey = keyFor(tenantId, brandId, sha256);
  const file = path.join(root, storageKey);
  // Audit M-9: an existing entry is trusted only after re-hashing; a corrupt/empty one is repaired losslessly (quarantine copy).
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error('CAS entry is not a regular file');
  if (st) {
    const cur = fs.readFileSync(file);
    if (crypto.createHash('sha256').update(cur).digest('hex') !== sha256) repair(tenantId, brandId, sha256, bytes, root);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } // durable before it becomes visible
    fs.renameSync(tmp, file); // atomic; identical content => identical name, never overwrites different bytes
    const dfd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  }
  return { sha256, storageKey, byteSize: bytes.length };
}

/** Reads bytes and re-verifies their hash; throws on any mismatch (tampering, wrong scope, missing). */
export const MAX_CAS_BYTES = 2 * 1024 ** 3;
export function readVerified(tenantId: string, brandId: string, sha: string, root = DEFAULT_ROOT): Buffer {
  const file = path.join(root, keyFor(tenantId, brandId, sha));
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('CAS entry is not a regular file');
  if (st.size > MAX_CAS_BYTES) throw new Error('CAS entry exceeds size limit');
  const bytes = fs.readFileSync(file);
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha) throw new Error('CAS integrity failure: bytes do not match hash');
  return bytes;
}

export type RepairStatus = 'ALREADY_OK' | 'RESTORED_MISSING' | 'REPAIRED_CORRUPT';
/**
 * Repairs a CAS entry from known-good bytes (review: CAS repair). Never loses data: a corrupt file is first COPIED to
 * `<root>/_quarantine/<key>.<ts>.corrupt` (exclusive create, copy re-read and compared byte-for-byte) and only then is the
 * entry replaced atomically (tmp + rename). Good bytes must hash to `sha` or nothing is touched.
 */
export function repair(tenantId: string, brandId: string, sha: string, goodBytes: Buffer, root = DEFAULT_ROOT): { status: RepairStatus; quarantinedTo?: string } {
  const key = keyFor(tenantId, brandId, sha);
  if (crypto.createHash('sha256').update(goodBytes).digest('hex') !== sha) throw new Error('repair source does not match hash');
  const file = path.join(root, key);
  if (!fs.existsSync(file)) { put(tenantId, brandId, goodBytes, root); return { status: 'RESTORED_MISSING' }; }
  const cur = fs.readFileSync(file);
  if (crypto.createHash('sha256').update(cur).digest('hex') === sha) return { status: 'ALREADY_OK' };
  const q = path.join(root, '_quarantine', `${key}.${new Date().toISOString().replace(/[:.]/g, '-')}.${crypto.randomBytes(3).toString('hex')}.corrupt`);
  fs.mkdirSync(path.dirname(q), { recursive: true, mode: 0o700 });
  fs.copyFileSync(file, q, fs.constants.COPYFILE_EXCL);
  if (!fs.readFileSync(q).equals(cur)) throw new Error('quarantine copy verification failed; original left untouched');
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, goodBytes, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
  readVerified(tenantId, brandId, sha, root);
  return { status: 'REPAIRED_CORRUPT', quarantinedTo: q };
}
