/**
 * Viral outlier detection + trend velocity (Extension 004). Built on the matched-peer baseline (same platform, metric
 * definition, age window, organic only): a post is an outlier when its value is ≥ k × the peer median AND the sample is large
 * enough. Velocity = growth per hour between two snapshots of the SAME metric definition. Successes AND failures are kept
 * (failures = ≤ 1/k of the median) so the library learns from both. Null metrics are never treated as 0.
 */
import { matchedBaseline, type Peer } from './baseline.js';

export interface Snapshot { externalId: string; metricDefinition: string; observedAt: string; value: number | null }
export type Verdict = 'outlier_success' | 'underperformer' | 'typical' | 'insufficient_data';
export interface OutlierResult { externalId: string; verdict: Verdict; ratio: number | null; peerMedian: number | null; sample: number; reason?: string }

export function classifyOutlier(target: Peer, peers: Peer[], o: { k?: number; minSample?: number; ageWindowHours?: [number, number] } = {}): OutlierResult {
  const k = o.k ?? 3, [lo, hi] = o.ageWindowHours ?? [Math.max(0, target.ageHours * 0.5), target.ageHours * 1.5 + 1];
  const b = matchedBaseline(peers.filter(p => p.externalId !== target.externalId), { platform: target.platform, metricDefinition: target.metricDefinition, minAgeHours: lo, maxAgeHours: hi, targetValue: target.views, minSample: o.minSample ?? 10 });
  if (!b.ok) return { externalId: target.externalId, verdict: 'insufficient_data', ratio: null, peerMedian: null, sample: 0, reason: b.reason };
  if (b.lowSample || b.ratio === null) return { externalId: target.externalId, verdict: 'insufficient_data', ratio: b.ratio, peerMedian: b.median, sample: b.sampleSize, reason: b.lowSample ? 'low_sample' : (b.ratioUnavailableReason ?? 'no_ratio') };
  const verdict: Verdict = b.ratio >= k ? 'outlier_success' : b.ratio <= 1 / k ? 'underperformer' : 'typical';
  return { externalId: target.externalId, verdict, ratio: b.ratio, peerMedian: b.median, sample: b.sampleSize };
}

/** Growth per hour between the two latest comparable snapshots (same definition, non-null, increasing time). */
export function velocity(snaps: Snapshot[]): { perHour: number; from: string; to: string } | { perHour: null; reason: string } {
  const by = new Map<string, Snapshot[]>();
  for (const s of snaps) if (s.value !== null && Number.isFinite(Date.parse(s.observedAt))) (by.get(s.metricDefinition) ?? by.set(s.metricDefinition, []).get(s.metricDefinition)!).push(s);
  if (by.size > 1) return { perHour: null, reason: 'mixed_metric_definitions' };
  const arr = [...(by.values().next().value ?? [])].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  if (arr.length < 2) return { perHour: null, reason: 'need_two_snapshots' };
  const a = arr[arr.length - 2]!, b = arr[arr.length - 1]!; const h = (Date.parse(b.observedAt) - Date.parse(a.observedAt)) / 3_600_000;
  if (h <= 0) return { perHour: null, reason: 'non_increasing_time' };
  return { perHour: ((b.value as number) - (a.value as number)) / h, from: a.observedAt, to: b.observedAt };
}
