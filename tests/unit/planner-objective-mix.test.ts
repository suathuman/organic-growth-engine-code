/** ENG-01 planner: the brand's content mix assigns an objective to every brief slot (deterministic, long-run shares match); a brand whose
 *  product is not sellable yet gets REACH briefs only (when its mix allows reach); no mix = the legacy commercial brief (no objective field). */
import { describe, expect, it } from 'vitest';
import { decideBrand, DEFAULT_POLICY, normalizeMix, objectiveForSlot, type BrandInputs } from '../../engines/planning/next-cycle.js';

const NOW = new Date('2026-12-02T12:00:00Z');
const base = (o: Partial<BrandInputs> = {}): BrandInputs => ({ brandId: 'b', slug: 'b', tz: 'UTC', markets: [{ market: 'GB', locale: 'en-GB' }], insights: [{ id: 'i', confidence: 0.8, category: 'x' }],
  products: [{ id: 'p', title: 'P', briefs: 0 }], platforms: [{ platform: 'tiktok', accounts: 1, posts: 0, medianViews48h: null, ordersPer1kViews: null, snapshotIds: [], publish: { ok: true, reasons: [] }, drafted: 0 }],
  openBriefs: 0, briefsToday: 0, pendingDrafts: 0, lastPlannedAt: 0, llmRemainingMinor: 10_000, genRemainingMinor: 10_000, runningPostingExperiment: null, concludedPostingExperiment: null, lessons: [], ...o });
const pol = { ...DEFAULT_POLICY(NOW), perBrandMaxOpenBriefs: 10, perBrandMaxBriefsPerDay: 10 };

describe('content mix', () => {
  it('normalises weights; rejects negative / empty mixes', () => {
    expect(normalizeMix({ reach: 6, consider: 3, convert: 1 })).toEqual({ reach: 0.6, consider: 0.3, convert: 0.1 });
    expect(normalizeMix({ reach: -1, convert: 2 })).toBeNull(); expect(normalizeMix({})).toBeNull(); expect(normalizeMix(null)).toBeNull();
  });
  it('slot objectives are deterministic and match the shares over a cycle', () => {
    const mix = normalizeMix({ reach: 0.6, consider: 0.3, convert: 0.1 })!;
    const seq = Array.from({ length: 20 }, (_, k) => objectiveForSlot(mix, k));
    expect(seq.filter(x => x === 'reach')).toHaveLength(12); expect(seq.filter(x => x === 'consider')).toHaveLength(6); expect(seq.filter(x => x === 'convert')).toHaveLength(2);
    expect(Array.from({ length: 20 }, (_, k) => objectiveForSlot(mix, k))).toEqual(seq);
  });
});

describe('decideBrand with objectives', () => {
  it('no mix → legacy behaviour (no objectives, not sellable → blocked)', () => {
    expect(decideBrand(base(), pol)).toMatchObject({ objectives: [], mode: 'standard', eligible: true });
    expect(decideBrand(base({ products: [], prelaunchProducts: [{ id: 'q', title: 'Q', briefs: 0 }] }), pol).blockedBy).toContain('no_sellable_product');
  });
  it('a mix assigns one objective per demanded slot', () => {
    const d = decideBrand(base({ contentMix: { reach: 0.6, consider: 0.3, convert: 0.1 } }), pol);
    expect(d.objectives).toHaveLength(d.briefDemand); expect(d.objectives[0]).toBe('reach'); expect(new Set(d.objectives)).toContain('consider');
  });
  it('over many days at the default 2 briefs/day the mix is honoured (slot key is the lifetime count, not the day)', () => {
    const p2 = DEFAULT_POLICY(NOW); const got: string[] = []; let total = 0;
    for (let day = 0; day < 10; day++) { const d = decideBrand(base({ contentMix: { reach: 0.6, consider: 0.3, convert: 0.1 }, briefsTotal: total }), p2); got.push(...d.objectives); total += d.objectives.length; }
    expect(got).toHaveLength(20); expect(got.filter(x => x === 'reach')).toHaveLength(12); expect(got.filter(x => x === 'consider')).toHaveLength(6); expect(got.filter(x => x === 'convert')).toHaveLength(2);
  });
  it('prelaunch: product exists but is not sellable → reach-only briefs on that product; without reach in the mix it stays blocked', () => {
    const d = decideBrand(base({ products: [], prelaunchProducts: [{ id: 'q', title: 'Q', briefs: 0 }], contentMix: { reach: 0.6, consider: 0.3, convert: 0.1 } }), pol);
    expect(d).toMatchObject({ eligible: true, mode: 'prelaunch_reach_only', product: { id: 'q' } }); expect(d.objectives.every(o => o === 'reach')).toBe(true); expect(d.objectives.length).toBeGreaterThan(0);
    expect(decideBrand(base({ products: [], prelaunchProducts: [{ id: 'q', title: 'Q', briefs: 0 }], contentMix: { reach: 0, consider: 1, convert: 0 } }), pol).blockedBy).toContain('no_sellable_product');
  });
});
