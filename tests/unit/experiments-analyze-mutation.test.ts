/** Mutation-killing tests for experiments.analyze(): hand-computed cases + an independent oracle (pure, DB-free). */
import { describe, expect, it } from 'vitest';
import { analyze, type Metric } from '../../engines/learning/experiments.js';

type Row = { arm: string; stratum: string; y: number };
const rows = (arm: string, stratum: string, ys: number[]): Row[] => ys.map(y => ({ arm, stratum, y }));

/** Independent re-statement of the estimator (inverse-variance pooled within-stratum difference). */
function oracle(rs: Row[], control: string, treatment: string, metric: Metric) {
  const tf = (y: number) => (metric === 'views_48h' ? Math.log(1 + y) : y);
  const by = new Map<string, { c: number[]; t: number[] }>();
  for (const r of rs) { if (r.arm !== control && r.arm !== treatment) continue; const e = by.get(r.stratum) ?? { c: [], t: [] }; by.set(r.stratum, e); (r.arm === control ? e.c : e.t).push(tf(r.y)); }
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
  const variance = (a: number[]) => a.reduce((s, x) => s + (x - mean(a)) ** 2, 0) / (a.length - 1);
  let W = 0, WD = 0, used = 0;
  for (const { c, t } of by.values()) { if (c.length < 2 || t.length < 2) continue; const w = 1 / Math.max(variance(c) / c.length + variance(t) / t.length, 1e-9); W += w; WD += w * (mean(t) - mean(c)); used++; }
  if (W === 0) return null;
  const d = WD / W, se = Math.sqrt(1 / W);
  return { d, lo: d - 1.96 * se, hi: d + 1.96 * se, used };
}

describe('analyze: hand-computed single stratum', () => {
  // control [1,3] (mean 2, var 2), treatment [5,7] (mean 6, var 2): se2 = 1+1 = 2, w = .5, d = 4, se = sqrt(2)
  const data = [...rows('control', 'S', [1, 3]), ...rows('treatment', 'S', [5, 7])];
  it('non-views metric: identity transform, exact numbers, causal, no relative', () => {
    const a = analyze(data, 'control', 'treatment', 2, 'completion_rate_48h');
    expect(a.decision).toBe('treatment_better'); expect(a.arm).toBe('treatment'); expect(a.causal).toBe(true); expect(a.strataUsed).toBe(1);
    expect(a.unitsPerArm).toEqual({ control: 2, treatment: 2 }); expect(a.relative).toBeNull();
    expect(a.effect).toBeCloseTo(4, 12);
    expect(a.ci95![0]).toBeCloseTo(4 - 1.96 * Math.SQRT2, 12); expect(a.ci95![1]).toBeCloseTo(4 + 1.96 * Math.SQRT2, 12);
    expect(analyze(data, 'control', 'treatment', 2, 'orders_per_1k_views_72h').relative).toBeNull();
  });
  it('views metric: log1p transform and relative = expm1(effect)', () => {
    const a = analyze(data, 'control', 'treatment', 2, 'views_48h');
    const o = oracle(data, 'control', 'treatment', 'views_48h')!;
    expect(o.d).not.toBeCloseTo(4, 3);                                    // transform really changes the estimate
    expect(a.effect).toBeCloseTo(o.d, 12); expect(a.ci95![0]).toBeCloseTo(o.lo, 12); expect(a.ci95![1]).toBeCloseTo(o.hi, 12);
    expect(a.relative).toBeCloseTo(Math.exp(o.d) - 1, 12);
    expect(a.decision).toBe('treatment_better');
  });
  it('sign: swapped arms give treatment_worse and a negative effect; relative is negative for views', () => {
    const swapped = [...rows('control', 'S', [5, 7]), ...rows('treatment', 'S', [1, 3])];
    const a = analyze(swapped, 'control', 'treatment', 2, 'completion_rate_48h');
    expect(a.decision).toBe('treatment_worse'); expect(a.causal).toBe(true); expect(a.effect).toBeCloseTo(-4, 12);
    expect(a.ci95![1]).toBeCloseTo(-4 + 1.96 * Math.SQRT2, 12); expect(a.ci95![1]).toBeLessThan(0);
    const v = analyze(swapped, 'control', 'treatment', 2, 'views_48h'); expect(v.relative!).toBeLessThan(0); expect(v.relative!).toBeGreaterThan(-1);
    // the control/treatment parameters decide the sign, not row order or arm names
    expect(analyze(data, 'treatment', 'control', 2, 'completion_rate_48h').decision).toBe('treatment_worse');
    expect(analyze(data, 'treatment', 'control', 2, 'completion_rate_48h').arm).toBe('control');
  });
  it('overlapping arms → no_detectable_difference, not causal, CI straddles 0', () => {
    const d = [...rows('control', 'S', [0, 10]), ...rows('treatment', 'S', [1, 11])];
    const a = analyze(d, 'control', 'treatment', 2, 'completion_rate_48h');
    expect(a.decision).toBe('no_detectable_difference'); expect(a.causal).toBe(false); expect(a.effect).toBeCloseTo(1, 12);
    expect(a.ci95![0]).toBeLessThan(0); expect(a.ci95![1]).toBeGreaterThan(0); expect(a.ci95![1] - a.ci95![0]).toBeCloseTo(2 * 1.96 * Math.sqrt(50), 10);   // se2 = 50/2+50/2 = 50
  });
  it('CI half-width is 1.96 * sqrt(1/W) exactly (single stratum, unequal sizes and variances)', () => {
    const d = [...rows('control', 'S', [1, 2, 4]), ...rows('treatment', 'S', [3, 9, 10, 14, 20])];
    const o = oracle(d, 'control', 'treatment', 'completion_rate_48h')!; const a = analyze(d, 'control', 'treatment', 3, 'completion_rate_48h');
    expect(a.effect).toBeCloseTo(o.d, 12); expect(a.ci95![0]).toBeCloseTo(o.lo, 12); expect(a.ci95![1]).toBeCloseTo(o.hi, 12);
    expect(a.unitsPerArm).toEqual({ control: 3, treatment: 5 });
  });
});

describe('analyze: gating', () => {
  const ok = [...rows('control', 'S', [1, 3]), ...rows('treatment', 'S', [5, 7])];
  const insufficient = (a: ReturnType<typeof analyze>) => a.decision === 'insufficient_data';
  it('minUnits is inclusive per arm (control and treatment independently)', () => {
    expect(insufficient(analyze(ok, 'control', 'treatment', 2, 'completion_rate_48h'))).toBe(false);
    expect(insufficient(analyze(ok, 'control', 'treatment', 3, 'completion_rate_48h'))).toBe(true);
    const moreT = [...rows('control', 'S', [1, 3]), ...rows('treatment', 'S', [5, 7, 9, 11])];
    expect(insufficient(analyze(moreT, 'control', 'treatment', 3, 'completion_rate_48h'))).toBe(true);     // control short
    const moreC = [...rows('control', 'S', [1, 3, 5, 7]), ...rows('treatment', 'S', [5, 7])];
    expect(insufficient(analyze(moreC, 'control', 'treatment', 3, 'completion_rate_48h'))).toBe(true);     // treatment short
    expect(insufficient(analyze(moreC, 'control', 'treatment', 2, 'completion_rate_48h'))).toBe(false);
  });
  it('insufficient result has the exact shape and still reports counts and strata used', () => {
    expect(analyze(ok, 'control', 'treatment', 3, 'views_48h')).toEqual({ arm: 'treatment', unitsPerArm: { control: 2, treatment: 2 }, strataUsed: 1, decision: 'insufficient_data', effect: null, ci95: null, relative: null, causal: false });
    expect(analyze([], 'control', 'treatment', 0, 'views_48h')).toEqual({ arm: 'treatment', unitsPerArm: {}, strataUsed: 0, decision: 'insufficient_data', effect: null, ci95: null, relative: null, causal: false });
    // missing arm with minUnits 0: no strata with data -> still insufficient (wsum === 0)
    expect(analyze(rows('control', 'S', [1, 2]), 'control', 'treatment', 0, 'views_48h').decision).toBe('insufficient_data');
    expect(analyze(rows('treatment', 'S', [1, 2]), 'control', 'treatment', 0, 'views_48h').decision).toBe('insufficient_data');
  });
  it('enough units overall but no stratum with >= 2 per arm → insufficient (wsum === 0), strataUsed 0', () => {
    const thin = [...rows('control', 'A', [1]), ...rows('treatment', 'A', [5]), ...rows('control', 'B', [3]), ...rows('treatment', 'B', [7])];
    const a = analyze(thin, 'control', 'treatment', 2, 'completion_rate_48h');
    expect(a.decision).toBe('insufficient_data'); expect(a.strataUsed).toBe(0); expect(a.unitsPerArm).toEqual({ control: 2, treatment: 2 });
  });
  it('stratum needs >= 2 in EACH arm (1+2 and 2+1 are skipped, 2+2 is used)', () => {
    const base = [...rows('control', 'U', [1, 3]), ...rows('treatment', 'U', [5, 7])];
    const c1 = [...base, ...rows('control', 'X', [100]), ...rows('treatment', 'X', [0, 0])];
    const t1 = [...base, ...rows('control', 'Y', [100, 100]), ...rows('treatment', 'Y', [0])];
    for (const d of [c1, t1]) { const a = analyze(d, 'control', 'treatment', 2, 'completion_rate_48h'); expect(a.strataUsed).toBe(1); expect(a.effect).toBeCloseTo(4, 12); }
    const both = [...base, ...rows('control', 'Z', [1, 3]), ...rows('treatment', 'Z', [5, 7])];
    expect(analyze(both, 'control', 'treatment', 2, 'completion_rate_48h').strataUsed).toBe(2);
  });
  it('third arms count in unitsPerArm but never enter the estimate', () => {
    const d = [...ok, ...rows('other', 'S', [1000, 2000, 3000]), ...rows('other', 'T', [5])];
    const a = analyze(d, 'control', 'treatment', 2, 'completion_rate_48h');
    expect(a.unitsPerArm).toEqual({ control: 2, treatment: 2, other: 4 }); expect(a.effect).toBeCloseTo(4, 12); expect(a.strataUsed).toBe(1);
    expect(a.arm).toBe('treatment');
  });
  it('the first-seen stratum order and row interleaving do not matter', () => {
    const shuffled = [ok[3]!, ok[0]!, ok[2]!, ok[1]!];
    expect(analyze(shuffled, 'control', 'treatment', 2, 'completion_rate_48h')).toEqual(analyze(ok, 'control', 'treatment', 2, 'completion_rate_48h'));
  });
});

describe('analyze: pooling across strata vs oracle', () => {
  it('two strata with different variances and effects are inverse-variance weighted', () => {
    const d = [...rows('control', 'A', [1, 2, 3, 4]), ...rows('treatment', 'A', [2, 3, 4, 5, 6]), ...rows('control', 'B', [10, 30]), ...rows('treatment', 'B', [60, 20, 40])];
    const o = oracle(d, 'control', 'treatment', 'completion_rate_48h')!; const a = analyze(d, 'control', 'treatment', 2, 'completion_rate_48h');
    expect(o.used).toBe(2); expect(a.strataUsed).toBe(2);
    expect(a.effect).toBeCloseTo(o.d, 10); expect(a.ci95![0]).toBeCloseTo(o.lo, 10); expect(a.ci95![1]).toBeCloseTo(o.hi, 10);
    // pooled effect lies strictly between the two stratum effects (A: 1.5 ... B: 10) and is dominated by the low-variance stratum A
    expect(a.effect!).toBeGreaterThan(1.5); expect(a.effect!).toBeLessThan(10); expect(a.effect!).toBeLessThan(3);
  });
  it('zero-variance strata hit the 1e-9 variance floor (weight 1e9), staying finite', () => {
    const d = [...rows('control', 'S', [1, 1]), ...rows('treatment', 'S', [3, 3])];
    const a = analyze(d, 'control', 'treatment', 2, 'completion_rate_48h');
    expect(a.effect).toBeCloseTo(2, 12); expect(a.decision).toBe('treatment_better');
    expect(a.ci95![1] - a.ci95![0]).toBeCloseTo(2 * 1.96 * Math.sqrt(1e-9), 12);
    // identical arms with zero variance: effect exactly 0, CI straddles 0 or is tiny around it
    const z = analyze([...rows('control', 'S', [2, 2]), ...rows('treatment', 'S', [2, 2])], 'control', 'treatment', 2, 'completion_rate_48h');
    expect(z.effect).toBe(0); expect(z.decision).toBe('no_detectable_difference'); expect(z.causal).toBe(false);
  });
  it('sample variance uses n-1 (3+ observations distinguish n-1 from n and from max/min mixups)', () => {
    const d = [...rows('control', 'S', [0, 0, 6]), ...rows('treatment', 'S', [1, 1, 1])];   // var(c)=12, var(t)=0
    const a = analyze(d, 'control', 'treatment', 3, 'completion_rate_48h'); const se2 = 12 / 3 + 0 / 3;
    expect(a.ci95![1] - a.ci95![0]).toBeCloseTo(2 * 1.96 * Math.sqrt(se2), 12);
    expect(a.effect).toBeCloseTo(1 - 2, 12);
  });
  it('randomised agreement with the oracle (100 seeded datasets, mixed metrics, strata and sizes)', () => {
    let s = 12345; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
    for (let k = 0; k < 100; k++) {
      const metric: Metric = (['views_48h', 'completion_rate_48h', 'orders_per_1k_views_72h'] as const)[k % 3]!;
      const d: Row[] = []; const nStrata = 1 + Math.floor(rnd() * 4);
      for (let st = 0; st < nStrata; st++) for (const arm of ['control', 'treatment', 'x']) { const n = Math.floor(rnd() * 6); for (let i = 0; i < n; i++) d.push({ arm, stratum: `s${st}`, y: Math.floor(rnd() * 1000) + (arm === 'treatment' ? Math.floor(rnd() * 300) : 0) }); }
      const o = oracle(d, 'control', 'treatment', metric); const a = analyze(d, 'control', 'treatment', 0, metric);
      if (!o) { expect(a.decision).toBe('insufficient_data'); continue; }
      expect(a.effect).toBeCloseTo(o.d, 9); expect(a.ci95![0]).toBeCloseTo(o.lo, 9); expect(a.ci95![1]).toBeCloseTo(o.hi, 9); expect(a.strataUsed).toBe(o.used);
      const dec = o.lo > 0 ? 'treatment_better' : o.hi < 0 ? 'treatment_worse' : 'no_detectable_difference';
      expect(a.decision).toBe(dec); expect(a.causal).toBe(dec !== 'no_detectable_difference');
      expect(a.relative === null).toBe(metric !== 'views_48h'); if (metric === 'views_48h') expect(a.relative).toBeCloseTo(Math.exp(o.d) - 1, 9);
    }
  });
});
