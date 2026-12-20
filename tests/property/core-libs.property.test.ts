/**
 * Property + regression tests for pure core libraries. Oracles are brute-force / independent of the implementation.
 * Fixed seed for reproducibility.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { shareBounds } from '../../engines/global-market/geo.js';
import { unionLength, fullCoverage, coverageStatus } from '../../engines/deep-research/coverage.js';
import { computeLedger, contribution, breakEvenOrders, CONTRIBUTION_TERMS } from '../../engines/sales-attribution/ledger.js';
import { matchedBaseline } from '../../engines/trend-intelligence/baseline.js';

const SEED = 20261127;
const opt = (numRuns = 200) => ({ seed: SEED, numRuns });

describe('geo share bounds', () => {
  it('spec §6 example: US 400 / total 1000 / unknown 300 → [0.40, 0.70]', () => {
    const r = shareBounds({ metric: 'views', sourceMetric: 'views', total: 1000, counts: { US: 400, DE: 300, UNKNOWN: 300 }, target: 'US' });
    expect(r.ok && [r.loNumber, r.hiNumber]).toEqual([0.4, 0.7]);
  });
  it('property: true share always inside bounds when unknowns hide real countries', () => {
    fc.assert(fc.property(fc.nat(500), fc.nat(500), fc.nat(500), fc.nat(500), fc.double({ min: 0, max: 1, noNaN: true }), (us, de, other, hiddenUs, frac) => {
      const total = us + de + other + hiddenUs; fc.pre(total > 0);
      const unknown = hiddenUs + Math.floor(other * frac); // hidden US + part of other become UNKNOWN
      const counts = { US: us, DE: de, OTHER: other - Math.floor(other * frac), UNKNOWN: unknown };
      const r = shareBounds({ metric: 'views', sourceMetric: 'views', total, counts, target: 'US' });
      expect(r.ok).toBe(true);
      if (r.ok) { const truth = (us + hiddenUs) / total; expect(r.loNumber).toBeLessThanOrEqual(truth + 1e-12); expect(r.hiNumber).toBeGreaterThanOrEqual(truth - 1e-12); expect(r.loNumber).toBeLessThanOrEqual(r.hiNumber); }
    }), opt());
  });
  it.each([
    ['unrecognized bucket ZZ (regression)', { US: 20, ZZ: 80 }],
    ['unrecognized bucket XX (regression)', { US: 20, XX: 80 }],
    ['negative count', { US: -1 }],
    ['float count', { US: 1.5 }],
    ['boolean count', { US: true }],
    ['NaN count', { US: Number.NaN }],
    ['sum above total', { US: 101 }],
  ])('rejects %s', (_n, counts) => {
    expect(shareBounds({ metric: 'views', sourceMetric: 'views', total: 100, counts, target: 'US' }).ok).toBe(false);
  });
  it('rejects metric/denominator mismatch and invalid target', () => {
    expect(shareBounds({ metric: 'views', sourceMetric: 'reach', total: 100, counts: { US: 1 }, target: 'US' }).ok).toBe(false);
    expect(shareBounds({ metric: 'views', sourceMetric: 'views', total: 100, counts: { US: 1 }, target: 'ZZ' }).ok).toBe(false);
    expect(shareBounds({ metric: 'views', sourceMetric: 'views', total: 0, counts: {}, target: 'US' }).ok).toBe(false);
  });
});

describe('coverage (integer ms, half-open)', () => {
  const spanArb = (d: number) => fc.tuple(fc.integer({ min: 0, max: d - 1 }), fc.integer({ min: 1, max: d })).filter(([a, b]) => b > a).map(([a, b]) => ({ start_ms: a, end_ms: b }));
  it('union length equals brute-force set of covered milliseconds', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 300 }).chain(d => fc.tuple(fc.constant(d), fc.array(spanArb(d), { maxLength: 20 }))), ([d, spans]) => {
      const covered = new Set<number>(); for (const s of spans) for (let t = s.start_ms; t < s.end_ms; t++) covered.add(t);
      const r = unionLength(d, spans);
      expect(r.ok && r.lengthMs).toBe(covered.size);
    }), opt(300));
  });
  it('full coverage iff every required modality covers [0,d) with no gap', () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 200 }).chain(d => fc.tuple(fc.constant(d), fc.array(spanArb(d), { maxLength: 8 }), fc.array(spanArb(d), { maxLength: 8 }))), ([d, v, a]) => {
      const full = (sp: { start_ms: number; end_ms: number }[]) => { const s = new Set<number>(); for (const x of sp) for (let t = x.start_ms; t < x.end_ms; t++) s.add(t); return s.size === d; };
      const r = fullCoverage(d, { visual: v, audio: a }, ['visual', 'audio']);
      expect(r.ok && r.full).toBe(full(v) && full(a));
    }), opt(300));
  });
  it('regression: fractional / float timeline is rejected', () => {
    expect(unionLength(10, [{ start_ms: 0.0, end_ms: 10.5 }]).ok).toBe(false);
    expect(unionLength(10.5, [{ start_ms: 0, end_ms: 10 }]).ok).toBe(false);
    expect(fullCoverage(10, { visual: [{ start_ms: 0, end_ms: 9.999 }] }, ['visual']).ok).toBe(false);
  });
  it('rejects negative, inverted, empty and out-of-range spans', () => {
    for (const s of [{ start_ms: -1, end_ms: 2 }, { start_ms: 4, end_ms: 2 }, { start_ms: 2, end_ms: 2 }, { start_ms: 3, end_ms: 7 }])
      expect(unionLength(5, [s]).ok).toBe(false);
  });
  it('transcript alone can never reach FULL_AV_REVIEW; full AV needs reviewer', () => {
    const base = { deleted: false, rightsRestricted: false, accessible: true, durationMs: 1000, hasMetadata: true };
    const transcriptOnly = coverageStatus({ ...base, visualSpans: [], audioSpans: [], hasAudio: true, hasTranscript: true, reviewerId: 'r1' });
    expect(transcriptOnly.ok && transcriptOnly.status).not.toBe('FULL_AV_REVIEW');
    const full = [{ start_ms: 0, end_ms: 1000 }];
    const noReviewer = coverageStatus({ ...base, visualSpans: full, audioSpans: full, hasAudio: true, hasTranscript: true, reviewerId: null });
    expect(noReviewer.ok && noReviewer.status).not.toBe('FULL_AV_REVIEW');
    const ok = coverageStatus({ ...base, visualSpans: full, audioSpans: full, hasAudio: true, hasTranscript: true, reviewerId: 'r1' });
    expect(ok.ok && ok.status).toBe('FULL_AV_REVIEW');
    const gap = coverageStatus({ ...base, visualSpans: [{ start_ms: 0, end_ms: 500 }, { start_ms: 501, end_ms: 1000 }], audioSpans: full, hasAudio: true, hasTranscript: true, reviewerId: 'r1' });
    expect(gap.ok && gap.status).not.toBe('FULL_AV_REVIEW');
    const unknownAudio = coverageStatus({ ...base, visualSpans: full, audioSpans: [], hasAudio: null, hasTranscript: false, reviewerId: 'r1' });
    expect(unknownAudio.ok && unknownAudio.status).not.toBe('FULL_AV_REVIEW');
  });
});

describe('order ledger (minor units)', () => {
  const scope = { orderId: 'o1', brandScope: 'A', currency: 'CHF' };
  const ev = (id: string, kind: string, amountMinor: unknown, over: object = {}) => ({ id, kind, amountMinor, currency: 'CHF', orderId: 'o1', brandScope: 'A', authenticated: true, ...over });
  it('property: duplicates dedupe, foreign/unauthenticated events are ignored, net = paid - refunds (brute-force oracle)', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1_000_000 }), fc.double({ min: 0, max: 1, noNaN: true }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }), fc.integer(), (paid, f, dp, dr, shuffleSeed) => {
      const refund = Math.floor(paid * f);
      const events: unknown[] = [];
      for (let i = 0; i < dp; i++) events.push(ev('p', 'paid', paid));
      if (refund > 0) for (let i = 0; i < dr; i++) events.push(ev('r', 'refund', refund));
      events.push(ev('x1', 'paid', 999_999, { brandScope: 'B' }), ev('x2', 'paid', 999_999, { orderId: 'o2' }), ev('x3', 'paid', 999_999, { authenticated: false }));
      const rnd = fc.sample(fc.shuffledSubarray(events, { minLength: events.length }), { seed: shuffleSeed, numRuns: 1 })[0]!;
      const r = computeLedger(rnd, scope);
      expect(r.ok && r.netMinor).toBe(paid - refund);
    }), opt(300));
  });
  it('regression: negative refund must not inflate revenue', () => {
    const r = computeLedger([ev('p', 'paid', 100), ev('r', 'refund', -50)], scope);
    expect(r.ok).toBe(false);
  });
  it('refunds above payments need reconciliation; same id different payload conflicts', () => {
    expect(computeLedger([ev('p', 'paid', 100), ev('r', 'refund', 150)], scope)).toMatchObject({ ok: false, reason: 'needs_reconciliation' });
    expect(computeLedger([ev('p', 'paid', 100), ev('p', 'paid', 101)], scope)).toMatchObject({ ok: false, reason: 'id_conflict' });
  });
  it('rejects floats, booleans, wrong currency inside scope', () => {
    expect(computeLedger([ev('p', 'paid', 1.1)], scope).ok).toBe(false);
    expect(computeLedger([ev('p', 'paid', true)], scope).ok).toBe(false);
    expect(computeLedger([ev('p', 'paid', 100, { currency: 'USD' })], scope).ok).toBe(false);
  });
  it('regression: truthy string "false" is not a boolean', () => {
    expect(computeLedger([ev('p', 'paid', 100, { authenticated: 'false' })], scope).ok === true && (computeLedger([ev('p', 'paid', 100, { authenticated: 'false' })], scope) as { netMinor: number }).netMinor === 100).toBe(false);
  });
  it('contribution needs every term; unknown cost returns known:false, never a number', () => {
    const all = Object.fromEntries(CONTRIBUTION_TERMS.map(t => [t, 0])) as Record<string, number>;
    all.capturedSalesMinor = 10_000; all.landedCogsMinor = 3_000; all.refundsMinor = 1_000;
    const r = contribution(all);
    expect(r).toMatchObject({ known: true, recognizedNetSalesMinor: 9_000, contributionMinor: 6_000 });
    const { shippingMinor: _drop, ...missing } = all;
    expect(contribution(missing).known).toBe(false);
    expect(contribution({ ...all, shippingMinor: -1 }).known).toBe(false);
  });
  it('break-even = ceil(fixed / per-order contribution), null if not positive', () => {
    expect(breakEvenOrders(1000, 300)).toBe(4);
    expect(breakEvenOrders(900, 300)).toBe(3);
    expect(breakEvenOrders(1000, 0)).toBeNull();
    expect(breakEvenOrders(1000, -5)).toBeNull();
  });
});

describe('matched peer baseline', () => {
  const peer = (id: string, views: number | null, over: object = {}) => ({ platform: 'instagram', externalId: id, metricDefinition: 'plays.v1', organic: true, ageHours: 48, views, ...over });
  const q = { platform: 'instagram', metricDefinition: 'plays.v1', minAgeHours: 24, maxAgeHours: 72, targetValue: 1000, minSample: 3 };
  it('regression: duplicate peer does not inflate sample size', () => {
    const r = matchedBaseline([peer('a', 10), peer('a', 10), peer('a', 10)], q);
    expect(r.ok && r.sampleSize).toBe(1);
    expect(r.ok && r.lowSample).toBe(true);
  });
  it('conflicting duplicate values fail; null views are not zero', () => {
    expect(matchedBaseline([peer('a', 10), peer('a', 11)], q)).toMatchObject({ ok: false, reason: 'conflicting_duplicate' });
    const r = matchedBaseline([peer('a', 100), peer('b', 200), peer('c', 300), peer('d', null)], q);
    expect(r.ok && [r.sampleSize, r.nullCount, r.median]).toEqual([3, 1, 200]);
  });
  it('mismatched platform/definition/age/paid peers are excluded; zero baseline gives no ratio', () => {
    const r = matchedBaseline([peer('a', 0), peer('b', 0), peer('c', 0), peer('y', 1e6, { platform: 'youtube' }), peer('d', 1e6, { metricDefinition: 'v2' }), peer('o', 1e6, { ageHours: 500 }), peer('p', 1e6, { organic: false })], q);
    expect(r.ok && [r.sampleSize, r.excludedByFilter, r.ratio, r.ratioUnavailableReason]).toEqual([3, 4, null, 'zero_baseline']);
  });
  it('property: median equals brute-force median of deduped matched peers', () => {
    fc.assert(fc.property(fc.uniqueArray(fc.tuple(fc.string({ minLength: 1, maxLength: 6 }), fc.nat(10_000)), { selector: x => x[0], minLength: 3, maxLength: 30 }), rows => {
      const r = matchedBaseline(rows.map(([id, v]) => peer(id, v)), q);
      const s = rows.map(x => x[1]).sort((a, b) => a - b); const n = s.length;
      const med = n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
      expect(r.ok && r.median).toBe(med);
    }), opt());
  });
});
