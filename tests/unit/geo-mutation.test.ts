/** Mutation-killing tests for geo.shareBounds: every guard, exact reasons, exact rationals (pure). */
import { describe, expect, it } from 'vitest';
import { shareBounds, GEO_METRICS, GEO_BUCKETS } from '../../engines/global-market/geo.js';

const base = { metric: 'views', sourceMetric: 'views', total: 1000, counts: { US: 400, UNKNOWN: 300 }, target: 'US' };
const r = (o: Record<string, unknown> = {}) => shareBounds({ ...base, ...o } as never);

describe('shareBounds', () => {
  it('constants', () => {
    expect([...GEO_METRICS]).toEqual(['views', 'reach', 'engaged_viewers']);
    expect([...GEO_BUCKETS]).toEqual(['US', 'GB', 'DE', 'FR', 'CH', 'CA', 'AU', 'OTHER', 'UNKNOWN']);
  });
  it('spec example: exact fractions, numbers and unreported', () => {
    // sum 700, unreported = 1000 - 700 + 300 = 600 -> lo 400/1000 = 2/5, hi 1000/1000 = 1/1
    expect(r()).toEqual({ ok: true, lo: { num: 2, den: 5 }, hi: { num: 1, den: 1 }, loNumber: 0.4, hiNumber: 1, unreported: 600 });
  });
  it('unreported = (total - sum) + UNKNOWN; hi = (own + unreported) / total', () => {
    expect(r({ counts: { US: 100, GB: 200, UNKNOWN: 50 }, total: 1000 })).toEqual({ ok: true, lo: { num: 1, den: 10 }, hi: { num: 4, den: 5 }, loNumber: 0.1, hiNumber: 0.8, unreported: 700 });
    expect(r({ counts: { GB: 100 }, total: 400 })).toEqual({ ok: true, lo: { num: 0, den: 1 }, hi: { num: 3, den: 4 }, loNumber: 0, hiNumber: 0.75, unreported: 300 });
    expect(r({ counts: {}, total: 8 })).toEqual({ ok: true, lo: { num: 0, den: 1 }, hi: { num: 1, den: 1 }, loNumber: 0, hiNumber: 1, unreported: 8 });
    expect(r({ counts: { US: 7, OTHER: 3 }, total: 10 })).toEqual({ ok: true, lo: { num: 7, den: 10 }, hi: { num: 7, den: 10 }, loNumber: 0.7, hiNumber: 0.7, unreported: 0 });
    expect(r({ counts: { US: 6 }, total: 9 })).toEqual({ ok: true, lo: { num: 2, den: 3 }, hi: { num: 1, den: 1 }, loNumber: 6 / 9, hiNumber: 1, unreported: 3 });   // gcd reduction
    expect(r({ counts: { US: 10, UNKNOWN: 10 }, total: 20 })).toEqual({ ok: true, lo: { num: 1, den: 2 }, hi: { num: 1, den: 1 }, loNumber: 0.5, hiNumber: 1, unreported: 10 });
  });
  it('target other than US reads its own bucket; absent target is 0; UNKNOWN is both counted and unreported', () => {
    expect(r({ target: 'DE', counts: { DE: 30, US: 20, UNKNOWN: 10 }, total: 100 })).toEqual({ ok: true, lo: { num: 3, den: 10 }, hi: { num: 4, den: 5 }, loNumber: 0.3, hiNumber: 0.8, unreported: 50 });
    expect(r({ target: 'AU', counts: { US: 20 }, total: 100 })).toMatchObject({ lo: { num: 0, den: 1 }, hi: { num: 4, den: 5 }, unreported: 80 });
    expect(r({ target: 'GB', counts: { GB: 0 }, total: 5 })).toMatchObject({ lo: { num: 0, den: 1 }, hi: { num: 1, den: 1 } });
  });
  it('sum may equal the total exactly; one over is rejected, wherever it happens', () => {
    expect(r({ counts: { US: 600, GB: 400 } })).toMatchObject({ ok: true, unreported: 0 });
    expect(r({ counts: { US: 600, GB: 401 } })).toEqual({ ok: false, reason: 'counts_exceed_total' });
    expect(r({ counts: { US: 1001 } })).toEqual({ ok: false, reason: 'counts_exceed_total' });
    expect(r({ counts: { US: 1000 } })).toMatchObject({ ok: true, loNumber: 1, hiNumber: 1 });
  });
  it('total must be a safe integer >= 1', () => {
    for (const t of [0, -1, 1.5, NaN, Infinity, '10', null, undefined, 2 ** 53, true]) expect(r({ total: t })).toEqual({ ok: false, reason: 'invalid_total' });
    expect(r({ total: 1, counts: {} })).toMatchObject({ ok: true, lo: { num: 0, den: 1 }, hi: { num: 1, den: 1 } });
    expect(r({ total: 1, counts: { US: 1 } })).toMatchObject({ ok: true, loNumber: 1 });
    expect(r({ total: Number.MAX_SAFE_INTEGER, counts: {} })).toMatchObject({ ok: true, unreported: Number.MAX_SAFE_INTEGER });
  });
  it('metric validation and match', () => {
    for (const m of ['view', 'Views', '', null, undefined, 5, {}, ['views']]) expect(r({ metric: m, sourceMetric: m })).toEqual({ ok: false, reason: 'invalid_metric' });
    for (const m of ['views', 'reach', 'engaged_viewers']) expect(r({ metric: m, sourceMetric: m })).toMatchObject({ ok: true });
    expect(r({ metric: 'views', sourceMetric: 'reach' })).toEqual({ ok: false, reason: 'metric_mismatch' });
    expect(r({ sourceMetric: undefined })).toEqual({ ok: false, reason: 'metric_mismatch' });
    expect(shareBounds(undefined as never)).toEqual({ ok: false, reason: 'invalid_metric' });
    expect(shareBounds(null as never)).toEqual({ ok: false, reason: 'invalid_metric' });
  });
  it('target must be a registered market (OTHER / UNKNOWN / lowercase / inherited names are not)', () => {
    for (const t of ['OTHER', 'UNKNOWN', 'us', 'XX', '', null, undefined, 5, 'toString', '__proto__', 'constructor']) expect(r({ target: t })).toEqual({ ok: false, reason: 'invalid_target' });
  });
  it('counts must be a plain keyed object', () => {
    for (const c of [null, undefined, 5, 'US', [], [1], true]) expect(r({ counts: c })).toEqual({ ok: false, reason: 'invalid_counts' });
  });
  it('unknown buckets and bad values name the offending key', () => {
    expect(r({ counts: { ZZ: 1 } })).toEqual({ ok: false, reason: 'unrecognized_bucket:ZZ' });
    expect(r({ counts: { us: 1 } })).toEqual({ ok: false, reason: 'unrecognized_bucket:us' });
    expect(r({ counts: { toString: 1 } })).toEqual({ ok: false, reason: 'unrecognized_bucket:toString' });
    for (const v of [-1, 1.5, NaN, Infinity, '5', null, undefined, true, 2 ** 53, {}]) expect(r({ counts: { DE: v } })).toEqual({ ok: false, reason: 'invalid_count:DE' });
    expect(r({ counts: { US: 0 } })).toMatchObject({ ok: true });
    // first failure in key order wins
    expect(r({ counts: { ZZ: 1, US: -1 } })).toEqual({ ok: false, reason: 'unrecognized_bucket:ZZ' });
    expect(r({ counts: { US: -1, ZZ: 1 } })).toEqual({ ok: false, reason: 'invalid_count:US' });
    expect(r({ counts: { US: 2000, ZZ: 1 } })).toEqual({ ok: false, reason: 'counts_exceed_total' });
    expect(r({ counts: { ZZ: 1, US: 2000 } })).toEqual({ ok: false, reason: 'unrecognized_bucket:ZZ' });
  });
  it('guard order: metric, mismatch, total, target, counts', () => {
    expect(shareBounds({ metric: 'x', sourceMetric: 'y', total: 0, counts: null, target: 'X' } as never)).toEqual({ ok: false, reason: 'invalid_metric' });
    expect(shareBounds({ metric: 'views', sourceMetric: 'y', total: 0, counts: null, target: 'X' } as never)).toEqual({ ok: false, reason: 'metric_mismatch' });
    expect(shareBounds({ metric: 'views', sourceMetric: 'views', total: 0, counts: null, target: 'X' } as never)).toEqual({ ok: false, reason: 'invalid_total' });
    expect(shareBounds({ metric: 'views', sourceMetric: 'views', total: 5, counts: null, target: 'X' } as never)).toEqual({ ok: false, reason: 'invalid_target' });
    expect(shareBounds({ metric: 'views', sourceMetric: 'views', total: 5, counts: null, target: 'US' } as never)).toEqual({ ok: false, reason: 'invalid_counts' });
  });
  it('lo <= hi and both within [0,1] for random valid inputs; fractions are in lowest terms', () => {
    let s = 7; const rnd = (n: number) => { s = (s * 48271) % 2147483647; return s % n; };
    const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
    for (let k = 0; k < 300; k++) {
      const total = 1 + rnd(500); const counts: Record<string, number> = {}; let left = total;
      for (const b of GEO_BUCKETS) if (rnd(2)) { const v = rnd(left + 1); counts[b] = v; left -= v; }
      const t = (['US', 'GB', 'DE', 'FR', 'CH', 'CA', 'AU'] as const)[rnd(7)]!;
      const x = shareBounds({ metric: 'reach', sourceMetric: 'reach', total, counts, target: t }); if (!x.ok) throw new Error(x.reason);
      const own = counts[t] ?? 0; const unrep = total - Object.values(counts).reduce((a, b) => a + b, 0) + (counts.UNKNOWN ?? 0);
      expect(x.unreported).toBe(unrep); expect(x.loNumber).toBe(own / total); expect(x.hiNumber).toBe((own + unrep) / total);
      expect(x.lo.num / x.lo.den).toBeCloseTo(own / total, 12); expect(x.hi.num / x.hi.den).toBeCloseTo((own + unrep) / total, 12);
      expect(gcd(x.lo.num, x.lo.den)).toBe(own === 0 ? x.lo.den : 1); expect(x.lo.den).toBeGreaterThanOrEqual(1); expect(gcd(x.hi.num, x.hi.den)).toBe(own + unrep === 0 ? x.hi.den : 1);
      expect(x.hiNumber).toBeGreaterThanOrEqual(x.loNumber); expect(x.hiNumber).toBeLessThanOrEqual(1);
    }
  });
});
