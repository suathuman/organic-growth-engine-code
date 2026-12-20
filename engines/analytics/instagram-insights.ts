/**
 * Instagram media insights reader (provider 'meta', platform 'instagram') — Facebook-Login Graph host, same transport/error classes as
 * the publishing adapter. STATUS: DESIGNED / UNVERIFIED. `docs/research/provider-contracts-2026-11-28.md` has NO insights section and the
 * community research doc lists the insights permission as UNVERIFIED; the endpoint (`GET /{ig-media-id}/insights?metric=…`) and the metric
 * names below come from Meta's public reference as the author knows it, NOT from a fetched+dated snapshot. Verify before LIVE use
 * (contract tests with the fake pin only our parsing, not Meta's behaviour). A metric absent from the response → NULL + reason (never 0).
 */
import { authHeader, graphUrl, type GraphHttp } from '../../integrations/meta/graph.js';
import { classifyIgError } from '../../integrations/instagram/errors.js';
import { IG_GRAPH_VERSION } from '../../integrations/instagram/reels.js';
import { InsightError, nn, type InsightReader, type Snapshot } from './insight-types.js';

/** canonical → provider metric (UNVERIFIED names). */
export const IG_METRICS: { canonical: string; provider: string; unit: 'count' | 'ms' }[] = [
  { canonical: 'views', provider: 'views', unit: 'count' }, { canonical: 'reach', provider: 'reach', unit: 'count' }, { canonical: 'likes', provider: 'likes', unit: 'count' },
  { canonical: 'comments', provider: 'comments', unit: 'count' }, { canonical: 'shares', provider: 'shares', unit: 'count' }, { canonical: 'saves', provider: 'saved', unit: 'count' },
  { canonical: 'total_interactions', provider: 'total_interactions', unit: 'count' }, { canonical: 'avg_watch_ms', provider: 'ig_reels_avg_watch_time', unit: 'ms' },
];
type Row = { name?: string; values?: { value?: unknown }[]; total_value?: { value?: unknown } };

export function normalizeIgInsights(rows: Row[], version: string): Snapshot[] {
  return IG_METRICS.map(m => {
    const def = `instagram:insights:${m.provider}@${version}:lifetime:UNVERIFIED`;
    const r = rows.find(x => x.name === m.provider); const v = r ? (r.values?.at(-1)?.value ?? r.total_value?.value) : undefined;
    if (v === undefined) return { metric: m.canonical, value: null, nullReason: 'not_exposed', definition: def };
    const n = nn(typeof v === 'number' ? Math.round(v) : v); return n === null ? { metric: m.canonical, value: null, nullReason: 'invalid_value', definition: def } : { metric: m.canonical, value: n, nullReason: null, definition: def };
  });
}
export function instagramInsightReader(http: GraphHttp, o: { version?: string } = {}): InsightReader {
  const v = o.version ?? IG_GRAPH_VERSION;
  return { platform: 'instagram', provider: 'meta', async read(token, mediaId) {
    if (!/^[0-9]{5,25}$/.test(mediaId)) throw new InsightError('invalid', false, 'invalid media id');
    const r = await http.request({ method: 'GET', url: graphUrl(v, `${mediaId}/insights`, { metric: IG_METRICS.map(m => m.provider).join(',') }), headers: authHeader(token) });
    const e = classifyIgError(r); if (e) throw new InsightError(['auth', 'permission', 'rate_limit', 'transient', 'not_found', 'invalid'].includes(e.klass) ? e.klass as never : 'unknown', e.retryable, `ig insights: ${e.klass} ${e.subcode ?? e.code}`, e.retryAfterMs);
    const d = (r.json as { data?: Row[] } | null)?.data; if (!Array.isArray(d)) throw new InsightError('invalid', false, 'ig insights: malformed response');
    return normalizeIgInsights(d, v);
  } };
}
