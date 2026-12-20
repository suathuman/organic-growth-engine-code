/** ADR-029: phase / cadence / spacing / windows, owner-override precedence, slow-down brake, next allowed time. DB-free. */
import { describe, expect, it } from 'vitest';
import { loadWarmupPolicy } from '../../engines/warmup/policy.js';
import { accountAgeDays, checkNow, nextAllowedPublishAt, NO_SLOW, rulesAt, type Slow } from '../../engines/warmup/phase.js';
import { warmupStage } from '../../engines/planning/next-cycle.js';
import type { OwnerCadence } from '../../engines/planning/owner-overrides.js';

const l = loadWarmupPolicy(); if (!l.ok) throw new Error(l.error);
const pp = l.policy.platforms.instagram!; const factor = l.policy.slowdown.cadenceFactor.value;
const TZ = 'Europe/Berlin'; const created = new Date('2026-12-01T00:00:00Z');
const at = (ageDays: number, hh = 12, mm = 0) => { const d = new Date(created.getTime() + ageDays * 86_400_000); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm)); };   // UTC wall time on that day
const base = { policy: pp, factor, owner: null as OwnerCadence | null, slow: NO_SLOW, createdAt: created, tz: TZ };
const OWN: OwnerCadence = { fromAccountAgeDay: 4, postsPerPlatformPerDay: 4, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', slots: ['08:30', '12:00', '15:30', '19:00'], minGapMinutes: 210 };

describe('age and phase (same age arithmetic as the planner WARM-01)', () => {
  it('age is floor(24 h units); day = age + 1', () => { expect(accountAgeDays(created, at(0, 11))).toBe(0); expect(accountAgeDays(created, new Date(created.getTime() + 86_399_000))).toBe(0); expect(accountAgeDays(created, new Date(created.getTime() + 86_400_000))).toBe(1); });
  it('quiet exactly while the planner stage is setup; day-4 starts the ramp', () => {
    for (let a = 0; a <= 40; a++) { const r = rulesAt({ ...base, at: at(a) }); expect(r.phase === 'quiet').toBe(warmupStage(a, 'instagram').stage === 'setup'); }
    expect(rulesAt({ ...base, at: at(2) }).cap).toBe(0); expect(rulesAt({ ...base, at: at(3) })).toMatchObject({ day: 4, cap: 1, phase: 'ramp' });
  });
  it('ramp caps: days 4-7 = 1, 8-14 = 2, 15-30 = 3, then established (no cap, no content restriction)', () => {
    expect([3, 6, 7, 13, 14, 29].map(a => rulesAt({ ...base, at: at(a) }).cap)).toEqual([1, 1, 2, 2, 3, 3]);
    expect(rulesAt({ ...base, at: at(30) })).toMatchObject({ phase: 'established', cap: null, contentRestricted: false, windows: null });
  });
  it('slow-down: cadence x0.5 per level (min 1), phase extension never re-enters the quiet days', () => {
    const s: Slow = { level: 1, extendDays: 3, cooldownUntil: null };
    expect(rulesAt({ ...base, slow: s, at: at(14) })).toMatchObject({ cap: 1, baseCap: 2, slowedLevel: 1 });   // day 15 - 3 = day 12 -> 2/day, halved
    expect(rulesAt({ ...base, slow: s, at: at(4) }).phase).toBe('ramp');                                       // day 5 - 3 < quiet+1 -> clamps to day 4
    expect(rulesAt({ ...base, slow: s, at: at(30) }).phase).toBe('ramp');                                      // day 31 - 3 = 28: still warming
  });
});

describe('gate decision (exact reasons)', () => {
  const g = (a: number, hh: number, times: Date[] = [], extra: Partial<Parameters<typeof checkNow>[0]> = {}) => checkNow({ ...base, now: at(a, hh), times, ...extra });
  it('quiet days hold with the day and quiet_days', () => { expect(g(1, 11).holds).toEqual(['warmup_quiet_period:day=2,quiet_days=3,src=policy_default']); });
  it('CET window arithmetic (winter: UTC+1)', () => {
    expect(g(3, 8).holds).toEqual([]);   // 09:00 Berlin, window 08:00-10:00
    expect(g(3, 10).holds).toEqual(['warmup_outside_window:local=11:00,windows=08:00-10:00|13:00-15:00|19:00-21:00|21:00-22:30,src=policy_default']);
    expect(g(3, 18).holds).toEqual([]);  // 19:00 Berlin
  });
  it('noWindows (planner/stagger/owner slot is the single source of posting time): no window hold, quiet days / cap / spacing still apply', () => {
    expect(g(3, 10, [], { noWindows: true }).holds).toEqual([]);
    expect(g(1, 10, [], { noWindows: true }).holds[0]).toMatch(/^warmup_quiet_period/);
    expect(g(3, 10, [at(3, 4)], { noWindows: true }).holds[0]).toMatch(/^warmup_daily_cap/);
  });
  it('daily cap and spacing carry the numbers and the source', () => {
    const first = at(3, 8); const h = g(3, 18, [first]);   // second post same local day on days 4-7 (cap 1)
    expect(h.holds.some(x => x.startsWith('warmup_daily_cap:used=1,max=1,base=1,slowed_level=0,src=policy_default'))).toBe(true);
    const h2 = g(9, 8, [new Date(at(9, 8).getTime() - 60 * 60_000)]);
    expect(h2.holds.some(x => x.startsWith('warmup_min_spacing:wait_until='))).toBe(true);
  });
  it('cooldown holds with its end time', () => { const until = new Date(at(5, 8).getTime() + 3600_000); expect(g(5, 8, [], { slow: { level: 1, extendDays: 3, cooldownUntil: until } }).holds[0]).toBe(`warmup_cooldown:until=${until.toISOString()},level=1`); });
});

describe('owner override wins over policy defaults; the brake sits on top', () => {
  it('owner cadence: 0 before its first day (stricter than the policy on day 4), 4/day after; slots replace windows; gap is the owner gap', () => {
    const t = (a: number) => rulesAt({ ...base, owner: OWN, at: at(a) });
    expect(t(3)).toMatchObject({ cap: 0, capSource: 'owner_override' }); expect(t(4)).toMatchObject({ cap: 4, capSource: 'owner_override', windows: null, windowSource: 'owner_override', gapMinutes: 210, gapSource: 'owner_override' });
    expect(checkNow({ ...base, owner: OWN, now: at(5, 3), times: [] }).holds).toEqual([]);          // 04:00 Berlin is fine under owner slots (the planner allocates them)
    expect(checkNow({ ...base, owner: OWN, now: at(5, 8), times: [at(5, 5)] }).holds).toEqual([]);   // owner slots: gap is enforced by the planner on due times, not on (late) dispatch times
    expect(checkNow({ ...base, owner: OWN, now: at(3, 12), times: [] }).holds).toEqual(['warmup_quiet_period:day=4,src=owner_override']);
    expect(checkNow({ ...base, owner: OWN, now: at(6, 12), times: [1, 2, 3, 4].map(i => at(6, i)) }).holds[0]).toMatch(/^warmup_daily_cap:used=4,max=4,base=4,slowed_level=0,src=owner_override/);
  });
  it('a slow-down lowers even the owner cap (restriction signal only; the watch decides when)', () => {
    expect(rulesAt({ ...base, owner: OWN, slow: { level: 1, extendDays: 3, cooldownUntil: null }, at: at(8) })).toMatchObject({ cap: 2, baseCap: 4, slowedLevel: 1 });
  });
});

describe('nextAllowedPublishAt', () => {
  it('from day 1: first allowed instant is the first window of day 4 (08:00 Berlin = 07:00 UTC)', () => {
    const n = nextAllowedPublishAt({ ...base, times: [], from: at(0, 12) })!; expect(n.toISOString()).toBe('2026-12-04T07:00:00.000Z');
  });
  it('respects the daily cap and spacing: second post on a 2/day day lands at least the gap later', () => {
    const t0 = new Date('2026-12-09T07:00:00Z');   // day 9 (age 8), 08:00 Berlin
    const n = nextAllowedPublishAt({ ...base, times: [t0], from: t0 })!; expect(n.getTime() - t0.getTime()).toBeGreaterThanOrEqual(240 * 60_000); expect(n.toISOString()).toBe('2026-12-09T12:00:00.000Z');
  });
  it('is consistent with checkNow (what the planner picks, the gate accepts)', () => {
    const times = [new Date('2026-12-09T07:00:00Z')]; const n = nextAllowedPublishAt({ ...base, times, from: new Date('2026-12-09T07:30:00Z') })!;
    expect(checkNow({ ...base, now: n, times }).holds).toEqual([]);
  });
  it('a cooldown pushes it past the cooldown', () => {
    const until = new Date('2026-12-10T00:00:00Z'); const n = nextAllowedPublishAt({ ...base, slow: { level: 1, extendDays: 3, cooldownUntil: until }, times: [], from: new Date('2026-12-09T07:00:00Z') })!;
    expect(n.getTime()).toBeGreaterThanOrEqual(until.getTime());
  });
});

describe('graduated accounts and owner rhythm (ADR-029)', () => {
  it('after warm-up (day 31+) the gate applies none of cap, spacing, quiet days, windows', () => {
    const many = [0, 1, 2, 3, 4, 5, 6, 7].map(i => at(40, i));
    expect(checkNow({ ...base, now: at(40, 4), times: many }).holds).toEqual([]);
    expect(checkNow({ ...base, now: at(40, 4), times: many }).rules).toMatchObject({ phase: 'established', cap: null, contentRestricted: false });
  });
  it('owner slots: four posts a day on the owner slots (day 5+, 210 min apart) pass; a fifth extra post is held by the cap, never by spacing', () => {
    // brand tz Berlin (winter UTC+1): slots 08:30 / 12:00 / 15:30 / 19:00 local = 07:30 / 11:00 / 14:30 / 18:00 UTC
    const slots = [[7, 30], [11, 0], [14, 30], [18, 0]] as const; const day = 6;
    slots.forEach(([h, m], k) => {
      const done = slots.slice(0, k).map(([hh, mm]) => at(day, hh, mm));
      expect(checkNow({ ...base, owner: OWN, now: at(day, h, m + 2), times: done }).holds).toEqual([]);   // dispatched a little late: still no spacing hold
    });
    const four = slots.map(([h, m]) => at(day, h, m));
    const fifth = checkNow({ ...base, owner: OWN, now: at(day, 18, 10), times: four }).holds;
    expect(fifth).toHaveLength(1); expect(fifth[0]).toMatch(/^warmup_daily_cap:used=4,max=4,.*src=owner_override$/);
  });
  it('an owner override without slots has no policy spacing either', () => {
    const ownNoSlots: OwnerCadence = { ...OWN, slots: undefined, minGapMinutes: undefined };
    expect(checkNow({ ...base, owner: ownNoSlots, now: at(6, 12, 5), times: [at(6, 12)] }).holds).toEqual([]);
  });
});
