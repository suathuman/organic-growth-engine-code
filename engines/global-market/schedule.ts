// Local wall time -> UTC using Intl only. Explicit DST policy; fail closed.

export interface WallTime { y: number; m: number; d: number; hh: number; mm: number }
export interface SchedulePolicy {
  gap: 'reject' | 'shift_forward';
  fold: 'reject' | 'earlier' | 'later';
}
export type ResolveError = 'INVALID_WALL_TIME' | 'INVALID_POLICY' | 'UNKNOWN_ZONE' | 'NONEXISTENT' | 'AMBIGUOUS';
export type ResolveResult =
  | {
      ok: true;
      utcMs: number;
      iso: string;
      offsetMinutes: number;
      resolution: 'exact' | 'shifted_forward' | 'fold_earlier' | 'fold_later';
    }
  | { ok: false; error: ResolveError };

const ZONE_SHAPE = /^[A-Za-z][A-Za-z_]*(\/[A-Za-z0-9_+-]+)*$/;
const fmtCache = new Map<string, Intl.DateTimeFormat | null>();

function formatter(zone: string): Intl.DateTimeFormat | null {
  if (typeof zone !== 'string' || !ZONE_SHAPE.test(zone)) return null;
  if (fmtCache.has(zone)) return fmtCache.get(zone) ?? null;
  let f: Intl.DateTimeFormat | null = null;
  try {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
  } catch { f = null; }
  fmtCache.set(zone, f);
  return f;
}

export function isKnownZone(zone: unknown): boolean {
  return typeof zone === 'string' && formatter(zone) !== null;
}

/** Offset (minutes east of UTC) in effect at the given UTC instant. */
function offsetAt(f: Intl.DateTimeFormat, utcMs: number): number {
  const sec = Math.floor(utcMs / 1000) * 1000;
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(new Date(sec))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  return Math.round((asUtc - sec) / 60000);
}

function validWall(w: unknown): w is WallTime {
  if (typeof w !== 'object' || w === null) return false;
  const o = w as Record<string, unknown>;
  for (const k of ['y', 'm', 'd', 'hh', 'mm'] as const) {
    if (typeof o[k] !== 'number' || !Number.isSafeInteger(o[k])) return false;
  }
  const { y, m, d, hh, mm } = o as unknown as WallTime;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function validPolicy(p: unknown): p is SchedulePolicy {
  if (typeof p !== 'object' || p === null) return false;
  const o = p as Record<string, unknown>;
  return (o.gap === 'reject' || o.gap === 'shift_forward') &&
    (o.fold === 'reject' || o.fold === 'earlier' || o.fold === 'later');
}

const DAY = 86_400_000;

export function resolveLocal(wall: WallTime, zone: string, policy: SchedulePolicy): ResolveResult {
  if (!validWall(wall)) return { ok: false, error: 'INVALID_WALL_TIME' };
  if (!validPolicy(policy)) return { ok: false, error: 'INVALID_POLICY' };
  const f = formatter(zone);
  if (!f) return { ok: false, error: 'UNKNOWN_ZONE' };

  const naive = Date.UTC(wall.y, wall.m - 1, wall.d, wall.hh, wall.mm);
  // Offsets a day either side bracket any single transition near the wall time.
  const before = offsetAt(f, naive - DAY);
  const after = offsetAt(f, naive + DAY);
  const candidates = new Set<number>();
  for (const off of new Set([before, after])) {
    const utc = naive - off * 60000;
    if (offsetAt(f, utc) === off) candidates.add(utc);
  }
  const valid = [...candidates].sort((a, b) => a - b);
  const mk = (utcMs: number, resolution: 'exact' | 'shifted_forward' | 'fold_earlier' | 'fold_later'): ResolveResult =>
    ({ ok: true, utcMs, iso: new Date(utcMs).toISOString(), offsetMinutes: offsetAt(f, utcMs), resolution });

  if (valid.length === 1) return mk(valid[0]!, 'exact');
  if (valid.length === 2) {
    if (policy.fold === 'reject') return { ok: false, error: 'AMBIGUOUS' };
    return policy.fold === 'earlier' ? mk(valid[0]!, 'fold_earlier') : mk(valid[1]!, 'fold_later');
  }
  // Gap: no valid candidate.
  if (policy.gap === 'reject') return { ok: false, error: 'NONEXISTENT' };
  // Interpret with the pre-transition offset -> lands after the gap.
  const shifted = naive - before * 60000;
  if (offsetAt(f, shifted) === before) return { ok: false, error: 'NONEXISTENT' }; // not a real gap; fail closed
  return mk(shifted, 'shifted_forward');
}
