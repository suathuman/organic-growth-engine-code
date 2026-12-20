// Geographic share bounds (spec §6): unknown/unreported viewers are never counted for the target.
import { MARKET_IDS, isMarket, type MarketId } from './markets.js';

export const GEO_METRICS = ['views', 'reach', 'engaged_viewers'] as const;
export type GeoMetric = (typeof GEO_METRICS)[number];
export const GEO_BUCKETS: readonly string[] = [...MARKET_IDS, 'OTHER', 'UNKNOWN'];

export interface Rational { num: number; den: number }
export type ShareBoundsResult =
  | { ok: true; lo: Rational; hi: Rational; loNumber: number; hiNumber: number; unreported: number }
  | { ok: false; reason: string };

export interface ShareBoundsInput {
  metric: unknown;
  sourceMetric: unknown;
  total: unknown;
  counts: unknown;
  target: unknown;
}

function gcd(a: number, b: number): number { while (b) { [a, b] = [b, a % b]; } return a; }
function rat(num: number, den: number): Rational {
  const g = gcd(num, den) || 1;
  return { num: num / g, den: den / g };
}
const isNat = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

export function shareBounds(input: ShareBoundsInput): ShareBoundsResult {
  const { metric, sourceMetric, total, counts, target } = input ?? ({} as ShareBoundsInput);
  if (typeof metric !== 'string' || !(GEO_METRICS as readonly string[]).includes(metric)) return { ok: false, reason: 'invalid_metric' };
  if (metric !== sourceMetric) return { ok: false, reason: 'metric_mismatch' };
  if (!isNat(total) || total < 1) return { ok: false, reason: 'invalid_total' };
  if (!isMarket(target)) return { ok: false, reason: 'invalid_target' };
  if (typeof counts !== 'object' || counts === null || Array.isArray(counts)) return { ok: false, reason: 'invalid_counts' };

  let sum = 0;
  const c = counts as Record<string, unknown>;
  for (const key of Object.keys(c)) {
    if (!GEO_BUCKETS.includes(key)) return { ok: false, reason: `unrecognized_bucket:${key}` };
    const v = c[key];
    if (!isNat(v)) return { ok: false, reason: `invalid_count:${key}` };
    sum += v;
    if (sum > total) return { ok: false, reason: 'counts_exceed_total' };
  }
  const own = Object.prototype.hasOwnProperty.call(c, target) ? (c[target] as number) : 0;
  const unknown = Object.prototype.hasOwnProperty.call(c, 'UNKNOWN') ? (c['UNKNOWN'] as number) : 0;
  const unreported = total - sum + unknown;
  const lo = rat(own, total);
  const hi = rat(own + unreported, total);
  return { ok: true, lo, hi, loNumber: own / total, hiNumber: (own + unreported) / total, unreported };
}

export type { MarketId };
