/** Mutation-killing tests for schedule.resolveLocal / isKnownZone: known DST transitions, validation, exact result shape, independent oracle. */
import { describe, expect, it } from 'vitest';
import { resolveLocal, isKnownZone, type SchedulePolicy, type WallTime } from '../../engines/global-market/schedule.js';

const W = (y: number, m: number, d: number, hh: number, mm: number): WallTime => ({ y, m, d, hh, mm });
const P = (gap: SchedulePolicy['gap'] = 'reject', fold: SchedulePolicy['fold'] = 'reject'): SchedulePolicy => ({ gap, fold });
const iso = (s: string) => Date.parse(s);

describe('exact resolutions around real 2026 transitions', () => {
  it('exact local time: full result shape', () => {
    expect(resolveLocal(W(2026, 1, 15, 9, 30), 'America/New_York', P())).toEqual({ ok: true, utcMs: iso('2026-01-15T14:30:00Z'), iso: '2026-01-15T14:30:00.000Z', offsetMinutes: -300, resolution: 'exact' });
    expect(resolveLocal(W(2026, 7, 15, 9, 30), 'America/New_York', P())).toEqual({ ok: true, utcMs: iso('2026-07-15T13:30:00Z'), iso: '2026-07-15T13:30:00.000Z', offsetMinutes: -240, resolution: 'exact' });
    expect(resolveLocal(W(2026, 7, 15, 0, 0), 'Europe/Berlin', P())).toEqual({ ok: true, utcMs: iso('2026-07-14T22:00:00Z'), iso: '2026-07-14T22:00:00.000Z', offsetMinutes: 120, resolution: 'exact' });
    expect(resolveLocal(W(2026, 7, 15, 23, 59), 'Europe/Berlin', P())).toMatchObject({ iso: '2026-07-15T21:59:00.000Z' });
    expect(resolveLocal(W(2026, 7, 15, 12, 0), 'UTC', P())).toEqual({ ok: true, utcMs: iso('2026-07-15T12:00:00Z'), iso: '2026-07-15T12:00:00.000Z', offsetMinutes: 0, resolution: 'exact' });
  });
  it('non-hour offsets and zone without DST', () => {
    expect(resolveLocal(W(2026, 6, 1, 12, 0), 'Asia/Kolkata', P())).toMatchObject({ ok: true, offsetMinutes: 330, iso: '2026-06-01T06:30:00.000Z' });
    expect(resolveLocal(W(2026, 6, 1, 12, 0), 'Asia/Kathmandu', P())).toMatchObject({ offsetMinutes: 345, iso: '2026-06-01T06:15:00.000Z' });
    expect(resolveLocal(W(2026, 1, 1, 12, 0), 'America/St_Johns', P())).toMatchObject({ offsetMinutes: -210 });
    expect(resolveLocal(W(2026, 1, 1, 12, 0), 'Australia/Lord_Howe', P())).toMatchObject({ offsetMinutes: 660 });
    expect(resolveLocal(W(2026, 7, 1, 12, 0), 'Australia/Lord_Howe', P())).toMatchObject({ offsetMinutes: 630 });
    expect(resolveLocal(W(2026, 1, 1, 12, 0), 'Etc/GMT+5', P())).toMatchObject({ offsetMinutes: -300 });
    expect(resolveLocal(W(2026, 1, 1, 12, 0), 'Pacific/Kiritimati', P())).toMatchObject({ offsetMinutes: 840 });
  });
  it('zone at midnight resolves with correct day (h23 hour cycle, not 24)', () => {
    expect(resolveLocal(W(2026, 3, 1, 0, 0), 'Europe/London', P())).toMatchObject({ iso: '2026-03-01T00:00:00.000Z', offsetMinutes: 0 });
    expect(resolveLocal(W(2026, 1, 1, 0, 0), 'Asia/Tokyo', P())).toMatchObject({ iso: '2025-12-31T15:00:00.000Z', offsetMinutes: 540 });
  });
  it('spring-forward gap (NY 2026-03-08 02:00-02:59 does not exist)', () => {
    expect(resolveLocal(W(2026, 3, 8, 2, 30), 'America/New_York', P('reject'))).toEqual({ ok: false, error: 'NONEXISTENT' });
    expect(resolveLocal(W(2026, 3, 8, 2, 0), 'America/New_York', P('reject'))).toEqual({ ok: false, error: 'NONEXISTENT' });
    expect(resolveLocal(W(2026, 3, 8, 2, 59), 'America/New_York', P('reject'))).toEqual({ ok: false, error: 'NONEXISTENT' });
    expect(resolveLocal(W(2026, 3, 8, 2, 30), 'America/New_York', P('shift_forward'))).toEqual({ ok: true, utcMs: iso('2026-03-08T07:30:00Z'), iso: '2026-03-08T07:30:00.000Z', offsetMinutes: -240, resolution: 'shifted_forward' });
    expect(resolveLocal(W(2026, 3, 8, 2, 0), 'America/New_York', P('shift_forward'))).toMatchObject({ iso: '2026-03-08T07:00:00.000Z', resolution: 'shifted_forward' });
    // neighbours are exact
    expect(resolveLocal(W(2026, 3, 8, 1, 59), 'America/New_York', P('reject'))).toMatchObject({ ok: true, resolution: 'exact', offsetMinutes: -300, iso: '2026-03-08T06:59:00.000Z' });
    expect(resolveLocal(W(2026, 3, 8, 3, 0), 'America/New_York', P('reject'))).toMatchObject({ ok: true, resolution: 'exact', offsetMinutes: -240, iso: '2026-03-08T07:00:00.000Z' });
    // Europe/Berlin 2026-03-29 02:30 does not exist; gap policy only (fold policy irrelevant)
    expect(resolveLocal(W(2026, 3, 29, 2, 30), 'Europe/Berlin', P('reject', 'earlier'))).toEqual({ ok: false, error: 'NONEXISTENT' });
    expect(resolveLocal(W(2026, 3, 29, 2, 30), 'Europe/Berlin', P('shift_forward', 'reject'))).toMatchObject({ ok: true, iso: '2026-03-29T01:30:00.000Z', offsetMinutes: 120, resolution: 'shifted_forward' });
    // half-hour DST (Lord Howe, spring 2026-10-04 02:00 -> 02:30): 02:15 does not exist
    expect(resolveLocal(W(2026, 10, 4, 2, 15), 'Australia/Lord_Howe', P('reject'))).toEqual({ ok: false, error: 'NONEXISTENT' });
    expect(resolveLocal(W(2026, 10, 4, 2, 15), 'Australia/Lord_Howe', P('shift_forward'))).toMatchObject({ ok: true, resolution: 'shifted_forward', offsetMinutes: 660 });
  });
  it('fall-back fold (NY 2026-11-01 01:00-01:59 occurs twice)', () => {
    const w = W(2026, 11, 1, 1, 30);
    expect(resolveLocal(w, 'America/New_York', P('reject', 'reject'))).toEqual({ ok: false, error: 'AMBIGUOUS' });
    expect(resolveLocal(w, 'America/New_York', P('shift_forward', 'reject'))).toEqual({ ok: false, error: 'AMBIGUOUS' });
    expect(resolveLocal(w, 'America/New_York', P('reject', 'earlier'))).toEqual({ ok: true, utcMs: iso('2026-11-01T05:30:00Z'), iso: '2026-11-01T05:30:00.000Z', offsetMinutes: -240, resolution: 'fold_earlier' });
    expect(resolveLocal(w, 'America/New_York', P('reject', 'later'))).toEqual({ ok: true, utcMs: iso('2026-11-01T06:30:00Z'), iso: '2026-11-01T06:30:00.000Z', offsetMinutes: -300, resolution: 'fold_later' });
    expect(resolveLocal(W(2026, 11, 1, 1, 0), 'America/New_York', P('reject', 'reject'))).toEqual({ ok: false, error: 'AMBIGUOUS' });
    expect(resolveLocal(W(2026, 11, 1, 1, 59), 'America/New_York', P('reject', 'reject'))).toEqual({ ok: false, error: 'AMBIGUOUS' });
    expect(resolveLocal(W(2026, 11, 1, 0, 59), 'America/New_York', P('reject', 'reject'))).toMatchObject({ ok: true, resolution: 'exact', offsetMinutes: -240 });
    expect(resolveLocal(W(2026, 11, 1, 2, 0), 'America/New_York', P('reject', 'reject'))).toMatchObject({ ok: true, resolution: 'exact', offsetMinutes: -300 });
    expect(resolveLocal(W(2026, 10, 25, 2, 30), 'Europe/Berlin', P('reject', 'earlier'))).toMatchObject({ iso: '2026-10-25T00:30:00.000Z', offsetMinutes: 120, resolution: 'fold_earlier' });
    expect(resolveLocal(W(2026, 10, 25, 2, 30), 'Europe/Berlin', P('reject', 'later'))).toMatchObject({ iso: '2026-10-25T01:30:00.000Z', offsetMinutes: 60, resolution: 'fold_later' });
    // gap policy is irrelevant in a fold
    expect(resolveLocal(w, 'America/New_York', P('shift_forward', 'earlier'))).toMatchObject({ resolution: 'fold_earlier' });
    expect(resolveLocal(w, 'America/New_York', P('shift_forward', 'later'))).toMatchObject({ resolution: 'fold_later' });
    // fold policy is irrelevant in a gap
    expect(resolveLocal(W(2026, 3, 8, 2, 30), 'America/New_York', P('reject', 'later'))).toEqual({ ok: false, error: 'NONEXISTENT' });
  });
  it('southern hemisphere and inverted DST (Sydney: fold Apr 5 2026 02:00-02:59, gap Oct 4 2026)', () => {
    expect(resolveLocal(W(2026, 4, 5, 2, 30), 'Australia/Sydney', P('reject', 'reject'))).toEqual({ ok: false, error: 'AMBIGUOUS' });
    expect(resolveLocal(W(2026, 4, 5, 2, 30), 'Australia/Sydney', P('reject', 'earlier'))).toMatchObject({ iso: '2026-04-04T15:30:00.000Z', offsetMinutes: 660 });
    expect(resolveLocal(W(2026, 10, 4, 2, 30), 'Australia/Sydney', P('reject', 'reject'))).toEqual({ ok: false, error: 'NONEXISTENT' });
    expect(resolveLocal(W(2026, 10, 4, 2, 30), 'Australia/Sydney', P('shift_forward', 'reject'))).toMatchObject({ iso: '2026-10-03T16:30:00.000Z', offsetMinutes: 660, resolution: 'shifted_forward' });
  });
});

describe('validation and ordering of failures', () => {
  const ok = W(2026, 6, 1, 12, 0);
  it('wall time: every field range, integer-ness and type', () => {
    const bad = (w: unknown) => resolveLocal(w as WallTime, 'UTC', P());
    for (const w of [null, undefined, 5, 'x', true, [], {}, { y: 2026 }, { ...ok, y: '2026' }, { ...ok, m: null }, { ...ok, d: undefined }, { ...ok, hh: 1.5 }, { ...ok, mm: NaN }, { ...ok, y: Infinity }, { ...ok, hh: 2 ** 53 }])
      expect(bad(w)).toEqual({ ok: false, error: 'INVALID_WALL_TIME' });
    for (const o of [{ y: 1899 }, { y: 2201 }, { m: 0 }, { m: 13 }, { d: 0 }, { d: 32 }, { hh: -1 }, { hh: 24 }, { mm: -1 }, { mm: 60 }])
      expect(bad({ ...ok, ...o })).toEqual({ ok: false, error: 'INVALID_WALL_TIME' });
    for (const [y, m, d] of [[2026, 2, 29], [2026, 2, 30], [2026, 4, 31], [2026, 6, 31], [2026, 9, 31], [2026, 11, 31], [2100, 2, 29], [2026, 1, 32]]) expect(bad({ y, m, d, hh: 0, mm: 0 })).toEqual({ ok: false, error: 'INVALID_WALL_TIME' });
    for (const [y, m, d] of [[2028, 2, 29], [2000, 2, 29], [2026, 1, 31], [2026, 3, 31], [2026, 5, 31], [2026, 7, 31], [2026, 8, 31], [2026, 10, 31], [2026, 12, 31], [2026, 2, 28], [1900, 1, 1], [2200, 12, 31]])
      expect(bad({ y, m, d, hh: 23, mm: 59 })).toMatchObject({ ok: true });
    expect(bad({ y: 1900, m: 1, d: 1, hh: 0, mm: 0 })).toMatchObject({ ok: true });
    expect(bad({ y: 2200, m: 1, d: 1, hh: 0, mm: 0 })).toMatchObject({ ok: true });
    expect(bad({ ...ok, extra: 1 })).toMatchObject({ ok: true });
  });
  it('policy: both fields, exact enum members', () => {
    const bad = (p: unknown) => resolveLocal(ok, 'UTC', p as SchedulePolicy);
    for (const p of [null, undefined, 5, 'x', {}, { gap: 'reject' }, { fold: 'reject' }, { gap: 'later', fold: 'reject' }, { gap: 'reject', fold: 'shift_forward' }, { gap: 'REJECT', fold: 'reject' }, { gap: 'reject', fold: 'EARLIER' }, { gap: 1, fold: 2 }, { gap: 'earlier', fold: 'later' }])
      expect(bad(p)).toEqual({ ok: false, error: 'INVALID_POLICY' });
    for (const gap of ['reject', 'shift_forward'] as const) for (const fold of ['reject', 'earlier', 'later'] as const) expect(bad({ gap, fold })).toMatchObject({ ok: true });
  });
  it('zone: shape then registry; wall time error wins over policy, policy over zone', () => {
    expect(resolveLocal(ok, 'Mars/Phobos', P())).toEqual({ ok: false, error: 'UNKNOWN_ZONE' });
    for (const z of ['', ' UTC', 'UTC ', '1UTC', 'Europe/', '/UTC', 'Europe//Berlin', 'Europe/Ber lin', 'Europe/Berlin\n', 'EST5EDT', '+01:00', '-05:00', 'Eu%rope/Berlin', null, undefined, 5, ['UTC'], { toString: () => 'UTC' }])
      expect(resolveLocal(ok, z as never, P())).toEqual({ ok: false, error: 'UNKNOWN_ZONE' });
    expect(resolveLocal({ ...ok, y: 1 }, 'Nope/Zone', null as never)).toEqual({ ok: false, error: 'INVALID_WALL_TIME' });
    expect(resolveLocal(ok, 'Nope/Zone', null as never)).toEqual({ ok: false, error: 'INVALID_POLICY' });
    for (const z of ['UTC', 'utc', 'europe/berlin', 'America/Port-au-Prince', 'America/Argentina/Buenos_Aires', 'Etc/GMT-14', 'America/Indiana/Indianapolis', 'GMT', 'CET', 'Asia/Calcutta'])
      expect(resolveLocal(ok, z, P())).toMatchObject({ ok: true });
  });
  it('isKnownZone mirrors the same acceptance', () => {
    for (const z of ['UTC', 'Europe/Berlin', 'America/New_York', 'Etc/GMT+5', 'America/Port-au-Prince']) expect(isKnownZone(z)).toBe(true);
    for (const z of ['Mars/Phobos', '', 'EST5EDT', '+01:00', 'Europe/', ' UTC', 'UTC ', null, undefined, 5, ['UTC'], { toString: () => 'UTC' }, {}]) expect(isKnownZone(z)).toBe(false);
    expect(isKnownZone('Europe/Berlin')).toBe(true);          // cached path gives the same answer
    expect(isKnownZone('Mars/Phobos')).toBe(false);
  });
});

/** Independent brute-force oracle: scan every UTC minute in a +-2 day window with Intl and keep those whose local wall equals the request. */
function bruteForce(w: WallTime, zone: string) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const wall = (ms: number) => { const p: Record<string, number> = {}; for (const x of f.formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value); return p; };
  const center = Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm); const hits: number[] = [];
  for (let ms = center - 2 * 86400000; ms <= center + 2 * 86400000; ms += 60000) { const p = wall(ms); if (p.year === w.y && p.month === w.m && p.day === w.d && p.hour === w.hh && p.minute === w.mm && p.second === 0) hits.push(ms); }
  return hits;
}
describe('resolveLocal vs brute-force oracle (zones x dates around transitions)', () => {
  const zones = ['America/New_York', 'Europe/Berlin', 'Australia/Lord_Howe', 'Australia/Sydney', 'Asia/Kolkata', 'America/St_Johns', 'Europe/London', 'America/Sao_Paulo', 'Africa/Casablanca'];
  const days: Array<[number, number, number]> = [[2026, 3, 8], [2026, 3, 29], [2026, 4, 5], [2026, 10, 4], [2026, 10, 25], [2026, 11, 1], [2026, 6, 15]];
  for (const zone of zones) it(`matches the oracle in ${zone}`, () => {
    for (const [y, m, d] of days) for (const hh of [0, 1, 2, 3]) for (const mm of [0, 15, 30, 45]) {
      const w = W(y, m, d, hh, mm); const hits = bruteForce(w, zone);
      const rej = resolveLocal(w, zone, P('reject', 'reject'));
      if (hits.length === 1) expect(rej).toMatchObject({ ok: true, utcMs: hits[0], resolution: 'exact' });
      else if (hits.length === 0) { expect(rej).toEqual({ ok: false, error: 'NONEXISTENT' }); const s = resolveLocal(w, zone, P('shift_forward', 'reject')); expect(s).toMatchObject({ ok: true, resolution: 'shifted_forward' }); if (s.ok) expect(s.utcMs).toBeGreaterThan(Date.UTC(y, m - 1, d, hh, mm) - 24 * 3600000); }
      else { expect(hits.length).toBe(2); expect(rej).toEqual({ ok: false, error: 'AMBIGUOUS' });
        expect(resolveLocal(w, zone, P('reject', 'earlier'))).toMatchObject({ ok: true, utcMs: hits[0], resolution: 'fold_earlier' });
        expect(resolveLocal(w, zone, P('reject', 'later'))).toMatchObject({ ok: true, utcMs: hits[1], resolution: 'fold_later' }); }
      if (rej.ok) { expect(rej.iso).toBe(new Date(rej.utcMs).toISOString()); }
    }
  });
});
