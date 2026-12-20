/**
 * Storage Guardian (Extension 002 §1). All OGE scratch/test/render data lives on the project SSD — never silently on the
 * internal disk. Every large write (download, render, test run) passes a capacity preflight with a configurable reserve.
 *  - workRoot(): <project>/daten/tmp, refused if the SSD is not mounted (no fallback to os.tmpdir()).
 *  - createRunDir(): per-run directory with an owner marker (pid, started_at, purpose).
 *  - cleanupRun(): removes ONLY directories carrying our marker under workRoot (never arbitrary paths).
 *  - recoverAbandoned(): removes marked run dirs whose owning pid is gone and that are older than a grace period.
 * Reserve defaults: SSD keeps ≥ 20 GiB free, internal disk ≥ 5 GiB (OGE_SSD_RESERVE_GB / OGE_INTERNAL_RESERVE_GB).
 * L2 (security review 2026-11-30): an env override can never go below the FLOOR (SSD 5 GiB, internal 2 GiB) and every override is
 * appended to daten/logs/storage-guardian-overrides.log (who: pid/argv0, when, requested, effective).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { PROJECT_DIR } from '../database/config.js';

export const MARKER = '.oge-run.json';
const GiB = 1024 ** 3;
export class StorageError extends Error { constructor(public code: string, msg: string) { super(`${code}: ${msg}`); this.name = 'StorageError'; } }

export interface GuardianConfig { projectDir: string; ssdMount: string; ssdReserveBytes: number; internalReserveBytes: number }
export const RESERVE_FLOOR_GB = { ssd: 5, internal: 2 } as const;
const logged = new Set<string>();
function logOverride(k: string, requested: string, effective: number): void {
  const key = `${k}=${requested}`; if (logged.has(key)) return; logged.add(key);
  try {
    const dir = path.join(PROJECT_DIR, 'daten', 'logs'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'storage-guardian-overrides.log'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, argv0: path.basename(process.argv[1] ?? ''), key: k, requested, effectiveGb: effective }) + '\n');
  } catch { /* the SSD check in workRoot() is what refuses work; logging must never be the reason a run fails */ }
}
/** Reserve in GiB from the env: default when unset/invalid, never below the floor, every override logged. */
export function reserveGb(k: 'OGE_SSD_RESERVE_GB' | 'OGE_INTERNAL_RESERVE_GB', dflt: number, floor: number): number {
  const raw = process.env[k]; if (raw === undefined || raw === '') return dflt;
  const v = Number(raw); const eff = Number.isFinite(v) && v >= 0 ? Math.max(floor, v) : dflt;
  if (eff !== dflt) logOverride(k, raw, eff);
  return eff;
}
export function config(over: Partial<GuardianConfig> = {}): GuardianConfig {
  return { projectDir: PROJECT_DIR, ssdMount: '/Volumes/MENTIS SSD', ssdReserveBytes: reserveGb('OGE_SSD_RESERVE_GB', 20, RESERVE_FLOOR_GB.ssd) * GiB,
    internalReserveBytes: reserveGb('OGE_INTERNAL_RESERVE_GB', 5, RESERVE_FLOOR_GB.internal) * GiB, ...over };
}

export function freeBytes(p: string): number { const s = fs.statfsSync(p); return Number(s.bavail) * Number(s.bsize); }

/** Throws unless the SSD is mounted (its own device, distinct from '/') and the project lives on it. */
export function assertSsd(c = config()): void {
  let mount: fs.Stats, root: fs.Stats, proj: fs.Stats;
  try { mount = fs.statSync(c.ssdMount); root = fs.statSync('/'); proj = fs.statSync(c.projectDir); }
  catch { throw new StorageError('ssd_unavailable', `${c.ssdMount} or project dir not reachable — refusing to fall back to the internal disk`); }
  if (mount.dev === root.dev) throw new StorageError('ssd_not_mounted', `${c.ssdMount} is on the internal disk device (not mounted?)`);
  if (proj.dev !== mount.dev) throw new StorageError('project_not_on_ssd', 'project directory is not on the SSD');
}

export function workRoot(c = config()): string {
  assertSsd(c);
  const r = path.join(c.projectDir, 'daten', 'tmp');
  fs.mkdirSync(r, { recursive: true, mode: 0o700 });
  return r;
}

/** Capacity preflight before a large write. `bytes` = expected size; both SSD and internal disk reserves are enforced. */
export function preflight(bytes: number, c = config()): { ssdFree: number; internalFree: number } {
  if (!Number.isFinite(bytes) || bytes < 0) throw new StorageError('invalid_size', 'expected bytes must be a finite non-negative number');
  const root = workRoot(c);
  const ssdFree = freeBytes(root), internalFree = freeBytes('/');
  if (ssdFree - bytes < c.ssdReserveBytes) throw new StorageError('ssd_reserve', `SSD free ${(ssdFree / GiB).toFixed(1)} GiB − ${(bytes / GiB).toFixed(2)} GiB < reserve ${(c.ssdReserveBytes / GiB).toFixed(1)} GiB`);
  if (internalFree < c.internalReserveBytes) throw new StorageError('internal_reserve', `internal disk free ${(internalFree / GiB).toFixed(1)} GiB < reserve ${(c.internalReserveBytes / GiB).toFixed(1)} GiB`);
  return { ssdFree, internalFree };
}

export function createRunDir(purpose: string, expectedBytes = 0, c = config()): string {
  if (!/^[a-z0-9-]{1,40}$/.test(purpose)) throw new StorageError('invalid_purpose', 'purpose must be [a-z0-9-]');
  preflight(expectedBytes, c);
  // Short name: Unix socket paths (tsx IPC, Postgres) are limited to 104 bytes on macOS; the timestamp lives in the marker.
  const dir = path.join(workRoot(c), `${purpose.slice(0, 8)}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ pid: process.pid, purpose, started_at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
  return dir;
}

/** Removes a run directory only if it is directly under workRoot and carries our marker. Returns false if it refused. */
export function cleanupRun(dir: string, c = config()): boolean {
  const root = workRoot(c), abs = path.resolve(dir);
  if (path.dirname(abs) !== root) return false;
  const st = fs.lstatSync(abs, { throwIfNoEntry: false }); if (!st || !st.isDirectory() || st.isSymbolicLink()) return false;
  if (!fs.existsSync(path.join(abs, MARKER))) return false;
  fs.rmSync(abs, { recursive: true, force: true });
  return true;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
/** Removes abandoned marked run dirs (owner pid gone AND older than graceMs). Unmarked dirs are never touched. */
export function recoverAbandoned(graceMs = 6 * 3600_000, c = config()): string[] {
  const root = workRoot(c), removed: string[] = [];
  for (const name of fs.readdirSync(root)) {
    const d = path.join(root, name), m = path.join(d, MARKER);
    try {
      const meta = JSON.parse(fs.readFileSync(m, 'utf8')) as { pid?: number; started_at?: string };
      const age = Date.now() - Date.parse(meta.started_at ?? '');
      if (Number.isFinite(age) && age > graceMs && !(typeof meta.pid === 'number' && meta.pid !== process.pid && alive(meta.pid))) {
        if (cleanupRun(d, c)) removed.push(name);
      }
    } catch { /* unmarked or unreadable → leave alone */ }
  }
  return removed;
}

/** Disk + swap snapshot (non-destructive) for attributing storage incidents (root-cause diagnosis 2026-11-28: swap growth). */
export function systemHealth(c = config()): { internalFreeBytes: number; ssdFreeBytes: number | null; swapUsedMB: number | null; swapTotalMB: number | null; at: string } {
  let swapUsedMB: number | null = null, swapTotalMB: number | null = null;
  try {
    const out = execFileSync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8', timeout: 5000 });
    const t = /total = ([0-9.]+)M/.exec(out), u = /used = ([0-9.]+)M/.exec(out);
    swapTotalMB = t ? Number(t[1]) : null; swapUsedMB = u ? Number(u[1]) : null;
  } catch { /* not macOS / not available */ }
  let ssd: number | null = null; try { ssd = freeBytes(c.ssdMount); } catch { ssd = null; }
  return { internalFreeBytes: freeBytes('/'), ssdFreeBytes: ssd, swapUsedMB, swapTotalMB, at: new Date().toISOString() };
}
