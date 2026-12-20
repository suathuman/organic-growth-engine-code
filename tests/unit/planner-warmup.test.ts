/** WARM-01 planner: a young account is warmed up — no briefs in the setup days, one a day while young, no convert (product-led) briefs before the unlock day;
 *  unknown age (legacy) and accounts older than 30 days are unaffected. */
import { describe, expect, it } from 'vitest';
import { decideBrand, DEFAULT_POLICY, warmupStage, WARMUP_CONVERT_UNLOCK_DAY, type BrandInputs } from '../../engines/planning/next-cycle.js';

const NOW = new Date('2026-12-02T12:00:00Z');
const base = (age: number | null | undefined, o: Partial<BrandInputs> = {}): BrandInputs => ({ brandId: 'b', slug: 'b', tz: 'UTC', markets: [{ market: 'GB', locale: 'en-GB' }], insights: [{ id: 'i', confidence: 0.8, category: 'x' }],
  products: [{ id: 'p', title: 'P', briefs: 0 }], platforms: [{ platform: 'tiktok', accounts: 1, accountAgeDays: age, posts: 0, medianViews48h: null, ordersPer1kViews: null, snapshotIds: [], publish: { ok: true, reasons: [] }, drafted: 0 }],
  openBriefs: 0, briefsToday: 0, pendingDrafts: 0, lastPlannedAt: 0, llmRemainingMinor: 10_000, genRemainingMinor: 10_000, runningPostingExperiment: null, concludedPostingExperiment: null, lessons: [], ...o });
const pol = { ...DEFAULT_POLICY(NOW), perBrandMaxOpenBriefs: 10, perBrandMaxBriefsPerDay: 10 };
const convertHeavy = { contentMix: { reach: 0, consider: 0, convert: 1 } };

describe('warmupStage', () => {
  it('stages by age; unknown/old = warm', () => {
    expect(warmupStage(0, 'tiktok')).toMatchObject({ stage: 'setup', maxBriefsPerDay: 0 });
    expect(warmupStage(5, 'instagram')).toMatchObject({ stage: 'early', maxBriefsPerDay: 1, convertAllowed: false });
    expect(warmupStage(WARMUP_CONVERT_UNLOCK_DAY - 1, 'tiktok')).toMatchObject({ stage: 'building', convertAllowed: false });
    expect(warmupStage(WARMUP_CONVERT_UNLOCK_DAY, 'tiktok')).toMatchObject({ stage: 'ramp', maxBriefsPerDay: 2, convertAllowed: true });
    expect(warmupStage(20, 'instagram').maxBriefsPerDay).toBe(1);
    expect(warmupStage(null, 'tiktok').stage).toBe('warm'); expect(warmupStage(31, 'tiktok').stage).toBe('warm');
  });
});

describe('decideBrand warm-up', () => {
  it('setup days block drafting for that platform', () => {
    const d = decideBrand(base(1), pol); expect(d.eligible).toBe(false); expect(d.blockedBy).toContain('warmup_setup:tiktok:day1'); expect(d.briefDemand).toBe(0);
  });
  it('a young account gets at most one brief a day and no convert objective', () => {
    const d = decideBrand(base(5, convertHeavy), pol);
    expect(d).toMatchObject({ eligible: true, briefDemand: 1, warmup: { platform: 'tiktok', stage: 'early', convertAllowed: false } }); expect(d.objectives).toEqual(['reach']);
    expect(decideBrand(base(5, { ...convertHeavy, briefsToday: 1 }), pol).briefDemand).toBe(0);
  });
  it('after the unlock day convert returns; unknown age keeps legacy behaviour', () => {
    expect(decideBrand(base(16, convertHeavy), pol).objectives).toEqual(['convert', 'convert']);
    const legacy = decideBrand(base(undefined, convertHeavy), pol); expect(legacy.warmup).toBeNull(); expect(legacy.briefDemand).toBeGreaterThan(2);
  });
});
