import { describe, expect, it } from 'vitest';
import { resolveLocal, type WallTime } from '../../engines/global-market/schedule.js';

const w = (iso: string): WallTime => {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)$/.exec(iso)!;
  return { y: +m[1]!, m: +m[2]!, d: +m[3]!, hh: +m[4]!, mm: +m[5]! };
};
const REJECT = { gap: 'reject', fold: 'reject' } as const;

// Exact 2026 fixtures from evidence/reference-audits/original/oge_global_audit/global_audit.py
const FIXTURES = [
  ['America/New_York', '2026-03-08T02:30', '2026-11-01T01:30', '2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'],
  ['Europe/Berlin', '2026-03-29T02:30', '2026-10-25T02:30', '2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z'],
  ['Europe/London', '2026-03-29T01:30', '2026-10-25T01:30', '2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z'],
] as const;

describe('resolveLocal DST fixtures', () => {
  for (const [zone, gap, fold, early, late] of FIXTURES) {
    it(`${zone}: gap`, () => {
      expect(resolveLocal(w(gap), zone, REJECT)).toEqual({ ok: false, error: 'NONEXISTENT' });
      const s = resolveLocal(w(gap), zone, { gap: 'shift_forward', fold: 'reject' });
      expect(s.ok && s.resolution).toBe('shifted_forward');
    });
    it(`${zone}: fold`, () => {
      expect(resolveLocal(w(fold), zone, REJECT)).toEqual({ ok: false, error: 'AMBIGUOUS' });
      const e = resolveLocal(w(fold), zone, { gap: 'reject', fold: 'earlier' });
      const l = resolveLocal(w(fold), zone, { gap: 'reject', fold: 'later' });
      expect(e.ok && e.iso).toBe(early);
      expect(l.ok && l.iso).toBe(late);
    });
  }
  it('shift_forward lands at the first valid instant after the gap (NY 02:30 -> 03:30 EDT = 07:30Z)', () => {
    const r = resolveLocal(w('2026-03-08T02:30'), 'America/New_York', { gap: 'shift_forward', fold: 'reject' });
    expect(r.ok && r.iso).toBe('2026-03-08T07:30:00.000Z');
    const b = resolveLocal(w('2026-03-29T02:30'), 'Europe/Berlin', { gap: 'shift_forward', fold: 'reject' });
    expect(b.ok && b.iso).toBe('2026-03-29T01:30:00.000Z');
  });
  it('ordinary times resolve exactly regardless of policy', () => {
    const r = resolveLocal(w('2026-07-01T12:00'), 'Europe/Zurich', REJECT);
    expect(r).toMatchObject({ ok: true, iso: '2026-07-01T10:00:00.000Z', offsetMinutes: 120, resolution: 'exact' });
    const s = resolveLocal(w('2026-01-15T09:00'), 'America/Los_Angeles', REJECT);
    expect(s).toMatchObject({ ok: true, iso: '2026-01-15T17:00:00.000Z', offsetMinutes: -480 });
  });
  it('fails closed on unknown zone, bad wall time and bad policy', () => {
    const ok = w('2026-07-01T12:00');
    for (const z of ['Mars/Olympus', '', 'UTC+5', '+05:00', 'europe/berlin/../x', 5 as unknown as string]) {
      expect(resolveLocal(ok, z, REJECT)).toEqual({ ok: false, error: 'UNKNOWN_ZONE' });
    }
    for (const bad of [{ ...ok, m: 13 }, { ...ok, d: 31, m: 4 }, { ...ok, d: 29, m: 2 }, { ...ok, hh: 24 }, { ...ok, mm: 60 },
      { ...ok, hh: 1.5 }, { ...ok, y: NaN }, { ...ok, hh: '1' as unknown as number }, null as unknown as WallTime]) {
      expect(resolveLocal(bad, 'Europe/Berlin', REJECT)).toEqual({ ok: false, error: 'INVALID_WALL_TIME' });
    }
    expect(resolveLocal(ok, 'Europe/Berlin', { gap: 'x', fold: 'reject' } as never)).toEqual({ ok: false, error: 'INVALID_POLICY' });
    expect(resolveLocal(ok, 'Europe/Berlin', undefined as never)).toEqual({ ok: false, error: 'INVALID_POLICY' });
    // 2028 is a leap year
    expect(resolveLocal({ y: 2028, m: 2, d: 29, hh: 12, mm: 0 }, 'Europe/Berlin', REJECT).ok).toBe(true);
  });
});
