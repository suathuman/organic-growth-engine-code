/** O7 owner cadence: a per-brand owner override (source + date) gives EVERY publishable platform its own daily cap (0 before the owner's first
 *  posting day, then N) — 4 per platform × 4 platforms, not 4 in total. Global warm-up defaults and brands without an override are unchanged. */
import { describe, expect, it } from 'vitest';
import { allocateSlots, decideBrand, DEFAULT_POLICY, slotLogicalId, type BrandInputs } from '../../engines/planning/next-cycle.js';
import { effectiveProfileLinkSet, isLinkKeywordComment, ownerCadenceOf, ownerPlatformCap, parseOwnerOverrides, type OwnerCadence } from '../../engines/planning/owner-overrides.js';

const NOW = new Date('2026-12-02T12:00:00Z');
const OC: OwnerCadence = { fromAccountAgeDay: 4, postsPerPlatformPerDay: 4, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02' };
const PLATS = ['instagram', 'tiktok', 'youtube', 'facebook'];
const plat = (platform: string, age: number | null, today = 0) => ({ platform, accounts: 1, accountAgeDays: age, posts: 0, medianViews48h: null, ordersPer1kViews: null, snapshotIds: [], publish: { ok: true, reasons: [] }, drafted: 0, today });
const base = (ages: (number | null)[], o: Partial<BrandInputs> = {}): BrandInputs => ({ brandId: 'b', slug: 'scalpriva', tz: 'Europe/London', markets: [{ market: 'GB', locale: 'en-GB' }], insights: [{ id: 'i', confidence: 0.8, category: 'x' }],
  products: [{ id: 'p', title: 'P', briefs: 0 }], platforms: ages.map((a, k) => plat(PLATS[k]!, a)), openBriefs: 0, briefsToday: 0, pendingDrafts: 0, lastPlannedAt: 0,
  llmRemainingMinor: 100_000, genRemainingMinor: 100_000, runningPostingExperiment: null, concludedPostingExperiment: null, lessons: [], ownerCadence: OC, ...o });
const pol = DEFAULT_POLICY(NOW);   // the GLOBAL defaults (2 open / 2 per day / 6 per tick) stay as they are
const count = (xs: string[]) => xs.reduce<Record<string, number>>((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {});

describe('owner cadence override (O7)', () => {
  it('day 4+: 4 per platform on each of 4 platforms = 16 slots, despite the global 2/day default', () => {
    const d = decideBrand(base([4, 4, 4, 4]), pol);
    expect(d.eligible).toBe(true); expect(d.briefDemand).toBe(16);
    expect(count(d.slotPlatforms)).toEqual({ instagram: 4, tiktok: 4, youtube: 4, facebook: 4 });
    expect(d.ownerCadence).toMatchObject({ source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', perPlatform: { tiktok: { cap: 4, remaining: 4 } } });
    expect(d.slotPlatforms.slice(0, 4).sort()).toEqual([...PLATS].sort());   // round robin: one per platform per round
  });
  it('days 0-3: no posts (the default would already allow one on day 3)', () => {
    for (const age of [0, 1, 2, 3]) { const d = decideBrand(base([age, age, age, age]), pol); expect(d.eligible).toBe(false); expect(d.briefDemand).toBe(0); expect(d.blockedBy.join()).toMatch(/owner_cadence_setup/); }
    expect(ownerPlatformCap(OC, 3)).toBe(0); expect(ownerPlatformCap(OC, 4)).toBe(4); expect(ownerPlatformCap(OC, 45)).toBe(4);
  });
  it('a young platform is skipped, the others are not starved (default: the picked platform blocks the brand)', () => {
    const d = decideBrand(base([2, 10, 10, 10]), pol);
    expect(d.eligible).toBe(true); expect(count(d.slotPlatforms)).toEqual({ tiktok: 4, youtube: 4, facebook: 4 });
  });
  it('per-platform daily count: a platform that already has 4 today gets nothing more', () => {
    const i = base([5, 5, 5, 5]); i.platforms[1]!.today = 4; i.platforms[0]!.today = 3;
    const d = decideBrand(i, pol); expect(count(d.slotPlatforms)).toEqual({ instagram: 1, youtube: 4, facebook: 4 });
    for (const x of i.platforms) x.today = 4; const full = decideBrand(i, pol);
    expect(full.briefDemand).toBe(0); expect(full.blockedBy).toContain('owner_cadence_platform_caps_reached');
  });
  it('convert unlock stays on the warm-up defaults (no convert before day 15), per slot platform', () => {
    const mix = { contentMix: { reach: 0, consider: 0, convert: 1 } };
    expect(new Set(decideBrand(base([5, 5, 5, 5], mix), pol).objectives)).toEqual(new Set(['reach']));
    const d = decideBrand(base([20, 5, 20, 5], mix), pol);
    d.slotPlatforms.forEach((pl, n) => expect(d.objectives[n]).toBe(['instagram', 'youtube'].includes(pl) ? 'convert' : 'reach'));
  });
  it('other caps still bind: budget, open briefs in the pipeline, the global per-tick slot budget', () => {
    expect(decideBrand(base([5, 5, 5, 5], { llmRemainingMinor: 600 }), pol).briefDemand).toBe(4);                // 600 / 150 per brief
    expect(decideBrand(base([5, 5, 5, 5], { openBriefs: 14 }), pol).briefDemand).toBe(2);                         // open-brief cap = one day's worth (16)
    const d = decideBrand(base([5, 5, 5, 5]), pol);
    expect(allocateSlots([{ brandId: 'b', demand: d.briefDemand, lastPlannedAt: 0 }], pol.maxBriefsPerTick).b).toBe(6);   // 6 per 30-min tick
  });
  it('slot keys are per platform and never reuse a failed slot\'s key (slotBase counts jobs in ANY state today)', () => {
    const i = base([5, 5, 5, 5]); i.platforms[1]!.today = 1; i.platforms[1]!.slotBase = 2;      // tiktok: 1 brief today + 1 terminally failed job → next index 2
    const d = decideBrand(i, pol); const keys = d.slotPlatforms.map((_, n) => slotLogicalId(d, '2026-12-02', 0, n));
    expect(new Set(keys).size).toBe(keys.length);
    const tk = keys.filter(k => k.includes(':tiktok:')); expect(tk).toEqual(['planner:brief:b:2026-12-02:tiktok:2', 'planner:brief:b:2026-12-02:tiktok:3', 'planner:brief:b:2026-12-02:tiktok:4']);
    expect(count(d.slotPlatforms).tiktok).toBe(3);                                              // the failed slot is re-offered under a NEW key: still 4 that day
    const legacy = decideBrand(base([5, 5, 5, 5], { ownerCadence: null }), { ...pol, perBrandMaxOpenBriefs: 10, perBrandMaxBriefsPerDay: 10 });
    expect(slotLogicalId(legacy, '2026-12-02', 3, 0)).toBe('planner:brief:b:2026-12-02:3');
  });
  it('no override = legacy warm-up behaviour (one platform, warm-up caps)', () => {
    const d = decideBrand(base([5, 5, 5, 5], { ownerCadence: null }), { ...pol, perBrandMaxOpenBriefs: 10, perBrandMaxBriefsPerDay: 10 });
    expect(d.ownerCadence).toBeNull(); expect(d.briefDemand).toBe(1); expect(new Set(d.slotPlatforms).size).toBe(1);
    expect(decideBrand(base([1, 1, 1, 1], { ownerCadence: null }), pol).blockedBy.join()).toMatch(/warmup_setup/);
  });
});

describe('owner overrides document', () => {
  const doc = { schema: 'oge.owner_overrides.v1', brandSlug: 'scalpriva', source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner',
    cadence: { fromAccountAgeDay: 4, postsPerPlatformPerDay: 4 }, creative: { noPriceInCreative: true, effectBeatEveryVideo: true }, community: { instagramProfileLinkFromDay: 8, linkKeywords: ['LINK'] } };
  it('parses; invalid documents are ignored (defaults apply)', () => {
    expect(ownerCadenceOf(parseOwnerOverrides(doc))).toEqual(OC);
    expect(parseOwnerOverrides({ ...doc, source: '' })).toBeNull(); expect(parseOwnerOverrides({ ...doc, cadence: { fromAccountAgeDay: 4, postsPerPlatformPerDay: 50 } })).toBeNull();
    expect(parseOwnerOverrides(null)).toBeNull();
  });
  it('O8: Instagram profile link only from the owner day; never widens a policy that says false', () => {
    const o = parseOwnerOverrides(doc);
    expect(effectiveProfileLinkSet(true, 'instagram', 7, o)).toBe(false); expect(effectiveProfileLinkSet(true, 'instagram', 8, o)).toBe(true);
    expect(effectiveProfileLinkSet(true, 'instagram', null, o)).toBe(false); expect(effectiveProfileLinkSet(false, 'instagram', 30, o)).toBe(false);
    expect(effectiveProfileLinkSet(true, 'tiktok', 1, o)).toBe(true); expect(effectiveProfileLinkSet(true, 'instagram', 1, null)).toBe(true);
  });
  it('O8 keyword: only a comment that IS the keyword', () => {
    expect(isLinkKeywordComment('LINK', ['LINK'])).toBe('LINK'); expect(isLinkKeywordComment('  link!! 🔥', ['LINK'])).toBe('LINK');
    expect(isLinkKeywordComment('this link is broken', ['LINK'])).toBeNull(); expect(isLinkKeywordComment('LINK', [])).toBeNull();
  });
});
