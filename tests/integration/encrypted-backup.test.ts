/** Encrypted streaming backup of the real test DB: no plaintext on disk, verify-after-write, tamper detection, CAS manifest. */
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decryptFile, encryptedBackup } from '../../infrastructure/database/encrypted-backup.js';
import { connectionConfig } from '../../infrastructure/database/config.js';

describe('encrypted backup', () => {
  it('streams pg_dump through AES-256-GCM, verifies, manifests the CAS, and detects tampering', async () => {
    const out = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-bk-')); const cas = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-bk-cas-'));
    fs.mkdirSync(path.join(cas, 't/b/aa'), { recursive: true }); fs.writeFileSync(path.join(cas, 't/b/aa/blob'), 'media-bytes');
    const key = crypto.randomBytes(32);                                       // test key (production key: Keychain)
    const r = await encryptedBackup('oge_test', connectionConfig('oge_backup', 'oge_test'), { outDir: out, casRoot: cas, key });
    expect(r.verified).toBe(true); expect(r.casFiles).toBe(1); expect(r.dbBytes).toBeGreaterThan(10_000);
    const files = fs.readdirSync(r.dir).sort(); expect(files).toEqual(['manifest.json.enc', 'oge_test.dump.enc']);
    const enc = fs.readFileSync(path.join(r.dir, 'oge_test.dump.enc'));
    expect(enc.includes(Buffer.from('PGDMP'))).toBe(false); expect(enc.includes(Buffer.from('CREATE TABLE'))).toBe(false);   // no plaintext
    expect(JSON.parse(decryptFile(path.join(r.dir, 'manifest.json.enc'), key).toString()).cas[0]).toMatchObject({ rel: 't/b/aa/blob', bytes: 11 });
    const t = Buffer.from(enc); t[100] = t[100]! ^ 1; const tp = path.join(out, 'tampered.enc'); fs.writeFileSync(tp, t);
    expect(() => decryptFile(tp, key)).toThrow(); expect(() => decryptFile(path.join(r.dir, 'oge_test.dump.enc'), crypto.randomBytes(32))).toThrow();
  }, 120_000);
});
