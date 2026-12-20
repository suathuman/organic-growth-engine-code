/** ADR-029: health evaluation (null is not 0, minimum samples) and the slow-down decision (tighten-only, bounded, owner override precedence). DB-free. */
import { describe, expect, it } from 'vitest';
import { loadWarmupPolicy } from '../../engines/warmup/policy.js';
import { decideSlowdown, evaluateHealth, type HealthFacts, type PostFact } from '../../engines/warmup/health.js';

const l = loadWarmupPolicy(); if (!l.ok) throw new Error(l.error); const H = l.policy.health; const S = l.policy.slowdown;
const now = new Date('2026-12-10T12:00:00Z');
const post = (v: number | null, o: Partial<PostFact> = {}): PostFact => ({ postedAt: now, views48h: v, forYouShare: null, nonFollowerReachShare: null, ...o });
const facts = (posts: PostFact[], o: Partial<HealthFacts> = {}): HealthFacts => ({ posts, publishErrors7d: 0, challengeOpen: false, restrictionTransitions: 0, healthState: 'healthy', ...o });
const base = [1000, 900, 1100, 1000, 950].map(v => post(v));   // 5 baseline posts, median 1000

describe('evaluateHealth', () => {
  it('healthy account: ok; fewer samples than required -> not evaluable, never a breach', () => {
    expect(evaluateHealth(facts([post(200), post(100), post(150), ...base]), H).severity).toBe('warn');
    expect(evaluateHealth(facts([post(900), post(800), post(950), ...base]), H).breaches).toEqual([]);
    const few = evaluateHealth(facts([post(1), post(1), post(1), post(1000)]), H); expect(few.breaches).toEqual([]); expect(few.notEvaluable[0]).toMatch(/views_vs_own_median/);
  });
  it('null views are not zero: unmatured posts are skipped, not counted as collapse', () => {
    const e = evaluateHealth(facts([post(null), post(null), post(null), ...base]), H); expect(e.breaches).toEqual([]);
  });
  it('views below the own median on 3 consecutive mature posts is a measured warning with evidence', () => {
    const e = evaluateHealth(facts([post(100), post(120), post(80), ...base]), H);
    expect(e.breaches).toMatchObject([{ code: 'views_below_own_median', severity: 'warn', evidence: { median: 1000, ratio: 0.25, recent48hViews: [100, 120, 80], baselinePosts: 5 } }]);
  });
  it('For-You / non-follower shares: not collected -> not_evaluable; collected and low -> breach', () => {
    expect(evaluateHealth(facts(base), H).notEvaluable.some(x => x.startsWith('for_you_share_low'))).toBe(true);
    const low = [0.1, 0.05, 0.15].map(x => post(1000, { forYouShare: x })); const e = evaluateHealth(facts([...low, ...base]), H);
    expect(e.breaches.map(b => b.code)).toContain('for_you_share_low');
  });
  it('restriction signals are severity restriction; publish errors and degraded health only warn', () => {
    expect(evaluateHealth(facts(base, { challengeOpen: true }), H).severity).toBe('restriction');
    expect(evaluateHealth(facts(base, { restrictionTransitions: 1 }), H).severity).toBe('restriction');
    expect(evaluateHealth(facts(base, { healthState: 'lost' }), H).severity).toBe('restriction');
    expect(evaluateHealth(facts(base, { publishErrors7d: 3 }), H).severity).toBe('warn');
    expect(evaluateHealth(facts(base, { healthState: 'degraded' }), H).severity).toBe('warn');
  });
});

describe('decideSlowdown', () => {
  const warn = evaluateHealth(facts(base, { publishErrors7d: 5 }), H); const restr = evaluateHealth(facts(base, { challengeOpen: true }), H);
  const cur = { level: 0, extendDays: 0, lastAt: null, cooldownUntil: null };
  it('no breach: nothing', () => { expect(decideSlowdown(evaluateHealth(facts(base), H), cur, now, false, S).action).toBe('none'); });
  it('no owner override: a measured warning slows down (level +1, phase extension, no cooldown)', () => {
    expect(decideSlowdown(warn, cur, now, false, S)).toEqual({ action: 'slowdown', level: 1, extendDays: 3, cooldownUntil: null, reason: 'measured_breach' });
  });
  it('owner override: a measured warning only ALERTS; a platform restriction signal slows down with a cooldown', () => {
    expect(decideSlowdown(warn, cur, now, true, S)).toEqual({ action: 'alert', reason: 'owner_override_active_no_platform_signal' });
    const d = decideSlowdown(restr, cur, now, true, S); expect(d).toMatchObject({ action: 'slowdown', level: 1, reason: 'platform_restriction_signal' });
    if (d.action === 'slowdown') expect(d.cooldownUntil!.getTime() - now.getTime()).toBe(72 * 3_600_000);
  });
  it('one incident does not escalate: after a slow-down, only evidence NEWER than it may tighten again; state signals never do', () => {
    const old = new Date(now.getTime() - 100 * 3_600_000); const slowed = { level: 1, extendDays: 3, lastAt: old, cooldownUntil: null };
    const stale = evaluateHealth(facts(base, { restrictionTransitions: 1, lastRestrictionAt: new Date(old.getTime() - 3600_000) }), H);
    expect(decideSlowdown(stale, slowed, now, false, S)).toEqual({ action: 'alert', reason: 'no_new_evidence_since_last_slowdown' });
    expect(decideSlowdown(restr, slowed, now, false, S)).toEqual({ action: 'alert', reason: 'no_new_evidence_since_last_slowdown' });   // open challenge = state, no timestamp
    const fresh = evaluateHealth(facts(base, { restrictionTransitions: 2, lastRestrictionAt: new Date(now.getTime() - 3600_000) }), H);
    expect(decideSlowdown(fresh, slowed, now, false, S)).toMatchObject({ action: 'slowdown', level: 2 });
  });
  it('idempotent per window and bounded: no second tightening inside minHoursBetween, none above maxLevel', () => {
    expect(decideSlowdown(warn, { ...cur, level: 1, extendDays: 3, lastAt: new Date(now.getTime() - 3_600_000) }, now, false, S)).toEqual({ action: 'alert', reason: 'slowdown_window_already_used' });
    expect(decideSlowdown(warn, { ...cur, level: 3, extendDays: 9, lastAt: new Date(now.getTime() - 100 * 3_600_000) }, now, false, S)).toEqual({ action: 'alert', reason: 'max_slowdown_level_reached' });
    const freshWarn = evaluateHealth(facts(base, { publishErrors7d: 5, lastErrorAt: new Date(now.getTime() - 3_600_000) }), H);
    expect(decideSlowdown(freshWarn, { ...cur, level: 1, extendDays: 3, lastAt: new Date(now.getTime() - 100 * 3_600_000) }, now, false, S)).toMatchObject({ action: 'slowdown', level: 2, extendDays: 6 });
  });
});
