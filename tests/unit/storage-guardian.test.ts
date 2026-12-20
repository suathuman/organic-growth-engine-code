/** Storage Guardian: SSD-only work root, capacity preflight, marker-scoped cleanup, abandoned-run recovery, no fallback. */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupRun, config, createRunDir, MARKER, preflight, recoverAbandoned, workRoot } from '../../infrastructure/storage/guardian.js';

describe('Storage Guardian', () => {
  it('this test process already runs with TMPDIR inside the SSD work root', () => {
    expect(os.tmpdir().startsWith(workRoot())).toBe(true);
    expect(fs.statSync(os.tmpdir()).dev).not.toBe(fs.statSync('/').dev);
  });
  it('SSD disconnected (mount path missing / same device as /) → refuses, never falls back', () => {
    expect(() => workRoot(config({ ssdMount: '/Volumes/OGE-NOT-MOUNTED' }))).toThrow(/ssd_unavailable/);
    expect(() => workRoot(config({ ssdMount: '/tmp' }))).toThrow(/ssd_not_mounted/);
    expect(() => workRoot(config({ projectDir: os.homedir() }))).toThrow(/project_not_on_ssd/);
  });
  it('storage exhaustion: a write that would cut into the reserve is refused before it starts', () => {
    expect(() => preflight(Number.MAX_SAFE_INTEGER)).toThrow(/ssd_reserve/);
    expect(() => preflight(0, config({ internalReserveBytes: Number.MAX_SAFE_INTEGER }))).toThrow(/internal_reserve/);
    expect(() => preflight(-1)).toThrow(/invalid_size/);
    expect(preflight(1024).ssdFree).toBeGreaterThan(0);
  });
  it('cleanup removes only marked dirs directly under the work root', () => {
    const d = createRunDir('unit-guardian');
    expect(fs.existsSync(path.join(d, MARKER))).toBe(true);
    const unmarked = fs.mkdtempSync(path.join(workRoot(), 'unmarked-'));
    expect(cleanupRun(unmarked)).toBe(false); expect(fs.existsSync(unmarked)).toBe(true);
    expect(cleanupRun(os.homedir())).toBe(false);
    expect(cleanupRun(path.join(d, '..', '..'))).toBe(false);
    expect(cleanupRun(d)).toBe(true); expect(fs.existsSync(d)).toBe(false);
    fs.rmdirSync(unmarked); // our own empty test dir
  });
  it('abandoned runs (dead pid, past grace) are recovered; live or fresh ones are kept', () => {
    const dead = createRunDir('unit-abandoned'); const fresh = createRunDir('unit-fresh');
    fs.writeFileSync(path.join(dead, MARKER), JSON.stringify({ pid: 999999, purpose: 'x', started_at: new Date(Date.now() - 86400_000).toISOString() }));
    const removed = recoverAbandoned(3600_000);
    expect(removed).toContain(path.basename(dead)); expect(fs.existsSync(fresh)).toBe(true);
    cleanupRun(fresh);
  });
});

import { reserveGb, RESERVE_FLOOR_GB } from '../../infrastructure/storage/guardian.js';
describe('L2: reserve overrides have a floor and are logged', () => {
  const K = 'OGE_INTERNAL_RESERVE_GB' as const;
  const withEnv = <T>(v: string | undefined, f: () => T): T => { const old = process.env[K]; if (v === undefined) delete process.env[K]; else process.env[K] = v; try { return f(); } finally { if (old === undefined) delete process.env[K]; else process.env[K] = old; } };
  it('unset → default; valid → used; below the floor → the floor; garbage → default', () => {
    expect(withEnv(undefined, () => reserveGb(K, 5, RESERVE_FLOOR_GB.internal))).toBe(5);
    expect(withEnv('3', () => reserveGb(K, 5, RESERVE_FLOOR_GB.internal))).toBe(3);
    expect(withEnv('0', () => reserveGb(K, 5, RESERVE_FLOOR_GB.internal))).toBe(2);
    expect(withEnv('0.5', () => reserveGb(K, 5, RESERVE_FLOOR_GB.internal))).toBe(2);
    expect(withEnv('-4', () => reserveGb(K, 5, RESERVE_FLOOR_GB.internal))).toBe(5);
    expect(withEnv('lots', () => reserveGb(K, 5, RESERVE_FLOOR_GB.internal))).toBe(5);
  });
});
