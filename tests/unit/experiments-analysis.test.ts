/** Property-style checks of the experiment analysis (pure): no false "better" under the null, detects a real effect,
 *  confounded strata cannot create an effect, too few units → insufficient. Deterministic seeds. */
import { describe, expect, it } from 'vitest';
import { analyze } from '../../engines/learning/experiments.js';

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }
const lognormal = (r: () => number, mu: number, sigma: number) => { const u = Math.max(1e-12, r()), v = r(); return Math.exp(mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)); };
function sim(seed: number, n: number, lift: number, strata = ['ig|a', 'tt|b'], strataShift = [0, 0], imbalance = false) {
  const r = rng(seed); const rows: { arm: string; stratum: string; y: number }[] = [];
  for (let i = 0; i < n; i++) for (const arm of ['control', 'treatment']) {
    const k = imbalance ? (arm === 'treatment' ? 1 : 0) : i % strata.length;                    // imbalance: treatment only in stratum 1
    rows.push({ arm, stratum: strata[k]!, y: lognormal(r, 8 + strataShift[k]! + (arm === 'treatment' ? Math.log(1 + lift) : 0), 1.0) });
  }
  return rows;
}
describe('experiment analysis', () => {
  it('under the null, "treatment_better" occurs at ≈ the nominal 2.5 % rate (200 seeded runs)', () => {
    let fp = 0; for (let s = 1; s <= 200; s++) if (analyze(sim(s, 40, 0), 'control', 'treatment', 10, 'views_48h').decision === 'treatment_better') fp++;
    expect(fp).toBeLessThanOrEqual(12);                                                          // ≤ 6 % (binomial slack)
  });
  // power: effect ln(1.6)=0.47 on log scale, σ=1, n=100/arm → se≈0.141, z≈3.3 → theoretical power ≈ 92 % (n=60 gives ≈ 74 %)
  it('detects a real +60 % views lift with ≈ theoretical power and estimates it', () => {
    let hit = 0; const rel: number[] = [];
    for (let s = 1; s <= 100; s++) { const a = analyze(sim(s, 100, 0.6), 'control', 'treatment', 10, 'views_48h'); if (a.decision === 'treatment_better') { hit++; rel.push(a.relative!); } }
    expect(hit).toBeGreaterThanOrEqual(85);
    const mid = rel.sort((x, y) => x - y)[rel.length >> 1]!; expect(mid).toBeGreaterThan(0.3); expect(mid).toBeLessThan(1.0);
  });
  it('confounding: treatment only in a high-reach stratum never yields an effect (no within-stratum comparison possible)', () => {
    const a = analyze(sim(7, 40, 0, ['small|a', 'big|b'], [0, 3], true), 'control', 'treatment', 10, 'views_48h');
    expect(a.decision).toBe('insufficient_data'); expect(a.strataUsed).toBe(0);
  });
  it('too few units → insufficient_data, never a claim', () => {
    expect(analyze(sim(3, 4, 2), 'control', 'treatment', 10, 'views_48h')).toMatchObject({ decision: 'insufficient_data', causal: false });
  });
});
