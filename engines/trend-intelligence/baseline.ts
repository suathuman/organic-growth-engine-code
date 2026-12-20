// Matched peer baseline (spec §8.2): same platform/definition/age window/organic, deduped, median.

export interface Peer {
  platform: string; externalId: string; metricDefinition: string;
  organic: boolean; ageHours: number; views: number | null;
}
export interface BaselineQuery {
  platform: string; metricDefinition: string;
  minAgeHours: number; maxAgeHours: number;
  /** Value of the post being compared; null when unavailable. */
  targetValue: number | null;
  minSample?: number;
}
export type BaselineResult =
  | {
      ok: true;
      sampleSize: number; nullCount: number; duplicatesRemoved: number; excludedByFilter: number;
      minSample: number; lowSample: boolean; // lowSample = explicit uncertainty flag
      median: number | null; p25: number | null; p75: number | null;
      ratio: number | null; ratioUnavailableReason: 'no_target' | 'no_sample' | 'zero_baseline' | null;
    }
  | { ok: false; reason: 'invalid_query' | 'malformed_peer' | 'conflicting_duplicate'; detail?: string };

export const DEFAULT_MIN_SAMPLE = 10;
const isNat = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isStr = (x: unknown): x is string => typeof x === 'string' && x !== '';

function quantile(sorted: number[], q: number): number {
  // nearest-rank
  const idx = Math.max(0, Math.ceil(q * sorted.length) - 1);
  return sorted[idx]!;
}

export function matchedBaseline(peers: unknown, q: BaselineQuery): BaselineResult {
  const minSample = q?.minSample ?? DEFAULT_MIN_SAMPLE;
  if (!q || !isStr(q.platform) || !isStr(q.metricDefinition) || typeof q.minAgeHours !== 'number' ||
    typeof q.maxAgeHours !== 'number' || !Number.isFinite(q.minAgeHours) || !Number.isFinite(q.maxAgeHours) ||
    q.minAgeHours < 0 || q.maxAgeHours < q.minAgeHours || !Number.isSafeInteger(minSample) || minSample < 1 ||
    !(q.targetValue === null || isNat(q.targetValue))) return { ok: false, reason: 'invalid_query' };
  if (!Array.isArray(peers)) return { ok: false, reason: 'malformed_peer', detail: 'not_array' };

  const byKey = new Map<string, number | null>();
  let excludedByFilter = 0;
  let duplicatesRemoved = 0;
  for (let i = 0; i < peers.length; i++) {
    const p = peers[i] as Record<string, unknown> | null;
    if (typeof p !== 'object' || p === null || !isStr(p.platform) || !isStr(p.externalId) || !isStr(p.metricDefinition) ||
      typeof p.organic !== 'boolean' || typeof p.ageHours !== 'number' || !Number.isFinite(p.ageHours) || p.ageHours < 0 ||
      !(p.views === null || isNat(p.views))) return { ok: false, reason: 'malformed_peer', detail: `index:${i}` };
    if (p.platform !== q.platform || p.metricDefinition !== q.metricDefinition || p.organic !== true ||
      p.ageHours < q.minAgeHours || p.ageHours > q.maxAgeHours) { excludedByFilter++; continue; }
    const key = JSON.stringify([p.platform, p.externalId]);
    if (byKey.has(key)) {
      if (byKey.get(key) !== p.views) return { ok: false, reason: 'conflicting_duplicate', detail: p.externalId };
      duplicatesRemoved++;
      continue;
    }
    byKey.set(key, p.views as number | null);
  }
  const values: number[] = [];
  let nullCount = 0;
  for (const v of byKey.values()) { if (v === null) nullCount++; else values.push(v); } // null != 0
  values.sort((a, b) => a - b);
  const n = values.length;
  let median: number | null = null;
  if (n > 0) median = n % 2 ? values[(n - 1) / 2]! : (values[n / 2 - 1]! + values[n / 2]!) / 2;
  let ratio: number | null = null;
  let reason: 'no_target' | 'no_sample' | 'zero_baseline' | null = null;
  if (q.targetValue === null) reason = 'no_target';
  else if (median === null) reason = 'no_sample';
  else if (median === 0) reason = 'zero_baseline';
  else ratio = q.targetValue / median;
  return {
    ok: true, sampleSize: n, nullCount, duplicatesRemoved, excludedByFilter, minSample, lowSample: n < minSample,
    median, p25: n ? quantile(values, 0.25) : null, p75: n ? quantile(values, 0.75) : null,
    ratio, ratioUnavailableReason: reason,
  };
}
