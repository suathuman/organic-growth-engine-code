/** CAS repair: corrupt bytes are preserved in quarantine before the entry is restored; wrong source never touches anything. */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto, { randomUUID } from 'node:crypto';
import { put, readVerified, repair, keyFor } from '../../infrastructure/storage/cas.js';

describe('CAS repair', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-cas-repair-'));
  const t = randomUUID(), b = randomUUID(); const good = crypto.randomBytes(512);
  const { sha256 } = put(t, b, good, root); const file = path.join(root, keyFor(t, b, sha256));
  it('ok entry is left alone', () => expect(repair(t, b, sha256, good, root).status).toBe('ALREADY_OK'));
  it('corrupt entry: original bytes copied to quarantine, then restored', () => {
    const bad = Buffer.concat([good, Buffer.from('tamper')]); fs.writeFileSync(file, bad);
    expect(() => readVerified(t, b, sha256, root)).toThrow();
    const r = repair(t, b, sha256, good, root);
    expect(r.status).toBe('REPAIRED_CORRUPT');
    expect(fs.readFileSync(r.quarantinedTo!).equals(bad)).toBe(true);
    expect(readVerified(t, b, sha256, root).equals(good)).toBe(true);
  });
  it('source that does not hash to the key is refused before any write', () => {
    const bad = Buffer.from('x'); fs.writeFileSync(file, bad);
    expect(() => repair(t, b, sha256, crypto.randomBytes(512), root)).toThrow(/does not match/);
    expect(fs.readFileSync(file).equals(bad)).toBe(true);
    expect(repair(t, b, sha256, good, root).status).toBe('REPAIRED_CORRUPT');
  });
});

describe('audit M-9: put() never trusts an existing entry blindly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-cas-put-'));
  const t = randomUUID(), b = randomUUID(); const good = crypto.randomBytes(300);
  it('re-putting the same bytes over a corrupt / zero-length entry repairs it (quarantine copy kept)', () => {
    const { sha256 } = put(t, b, good, root); const file = path.join(root, keyFor(t, b, sha256));
    fs.writeFileSync(file, Buffer.alloc(0)); // e.g. power loss before data hit disk
    put(t, b, good, root);
    expect(readVerified(t, b, sha256, root).equals(good)).toBe(true);
    expect(fs.readdirSync(path.join(root, '_quarantine'), { recursive: true }).some(x => String(x).endsWith('.corrupt'))).toBe(true);
  });
  it('symlinked entries are refused on read and put', () => {
    const other = crypto.randomBytes(64); const { sha256 } = put(t, b, other, root); const file = path.join(root, keyFor(t, b, sha256));
    fs.renameSync(file, file + '.moved'); fs.symlinkSync(file + '.moved', file);
    expect(() => readVerified(t, b, sha256, root)).toThrow(/not a regular file/);
    expect(() => put(t, b, other, root)).toThrow(/not a regular file/);
  });
});
