/** ADR-029: warm-up HOLDs defer or end terminally; they never burn attempts into DEAD_LETTER. DB-free. */
import { describe, expect, it } from 'vitest';
import { classifyWarmupHolds, deferDelayMs, MAX_DEFER_MS, MIN_DEFER_MS } from '../../engines/warmup/defer.js';

const H = (code: string) => ({ level: 'HOLD', code });
const now = new Date('2026-12-10T10:00:00Z');
describe('warm-up HOLD handling', () => {
  it('timing holds wait; caption / policy holds are terminal; others are untouched', () => {
    expect(classifyWarmupHolds([H('warmup_min_spacing:wait_until=2026-12-10T14:00:00.000Z,gap_min=240,src=policy_default')])).toBe('wait');
    expect(classifyWarmupHolds([H('warmup_daily_cap:used=1,max=1'), H('not_due')])).toBe('wait');
    expect(classifyWarmupHolds([H('warmup_quiet_period:day=2'), H('warmup_caption_link:x.com')])).toBe('terminal');
    expect(classifyWarmupHolds([H('warmup_policy_invalid:x')])).toBe('terminal');
    expect(classifyWarmupHolds([H('no_creative_brief')])).toBe('none');
    expect(classifyWarmupHolds([H('warmup_min_spacing:wait_until=2026-12-10T14:00:00.000Z'), H('stock:OUT')])).toBe('none');
    expect(classifyWarmupHolds([{ level: 'DENIED', code: 'stale_plan' }, H('warmup_min_spacing:wait_until=2026-12-10T14:00:00.000Z')])).toBe('none');
  });
  it('the delay is the named time, clamped; 10 minutes when none is named', () => {
    expect(deferDelayMs([H('warmup_min_spacing:wait_until=2026-12-10T11:00:00.000Z,gap_min=240')], now)).toBe(3_600_000);
    expect(deferDelayMs([H('warmup_cooldown:until=2026-12-20T00:00:00.000Z,level=1')], now)).toBe(MAX_DEFER_MS);
    expect(deferDelayMs([H('warmup_min_spacing:wait_until=2026-12-10T10:00:05.000Z')], now)).toBe(MIN_DEFER_MS);
    expect(deferDelayMs([H('warmup_daily_cap:used=1,max=1')], now)).toBe(600_000);
  });
});
