/**
 * Facebook Reels Insights (Extension 001 §4, §5) → normalized, versioned snapshots + geographic shares for the Global Market
 * Engine. Source: GET /{video-id}/video_insights (docs/research/facebook-graph-api.md §11; DOC_VERIFIED, not live-tested).
 * Rules: null ≠ 0 (a metric absent from the response is NULL with a reason); every value carries its provider definition;
 * deprecated metrics are flagged; country data is top-45-truncated → fed to shareBounds as unreported, never as 0.
 */
import type { Pool, Scope } from '../../infrastructure/database/db.js';
import { withScope } from '../../infrastructure/database/db.js';
import { authHeader, classifyGraphError, graphUrl, type GraphHttp } from '../../integrations/meta/graph.js';
import { isMarket } from '../global-market/markets.js';
import { shareBounds, type ShareBoundsResult } from '../global-market/geo.js';

/** canonical name → provider metric (first available wins); `deprecated` per Meta's deprecation pages. */
export const FB_REEL_METRICS: { canonical: string; provider: string[]; unit: 'count' | 'ms'; note?: string }[] = [
  { canonical: 'plays', provider: ['blue_reels_play_count'], unit: 'count', note: 'initial plays, excludes replays' },
  { canonical: 'total_plays', provider: ['fb_reels_total_plays'], unit: 'count' },
  { canonical: 'replays', provider: ['fb_reels_replay_count'], unit: 'count' },
  { canonical: 'reach', provider: ['post_total_media_view_unique', 'post_impressions_unique'], unit: 'count', note: 'post_impressions_unique deprecated (2025-06-15 / v25)' },
  { canonical: 'avg_watch_ms', provider: ['post_video_avg_time_watched'], unit: 'ms' },
  { canonical: 'view_time_ms', provider: ['post_video_view_time'], unit: 'ms' },
  { canonical: 'followers_gained', provider: ['post_video_followers'], unit: 'count' },
  { canonical: 'reactions', provider: ['post_video_likes_by_reaction_type'], unit: 'count', note: 'sum over reaction types' },
];
export const FB_COUNTRY_METRIC = 'post_video_view_time_by_country_id';
export const DEPRECATED = new Set(['post_impressions_unique', 'post_impressions', 'page_impressions_unique']);

export interface Snapshot { metric: string; value: number | null; nullReason: string | null; definition: string }
type InsightRow = { name?: string; period?: string; values?: { value?: unknown }[] };

export async function fetchReelInsights(http: GraphHttp, version: string, token: string, videoId: string): Promise<InsightRow[]> {
  if (!/^[0-9]{5,25}$/.test(videoId)) throw new Error('invalid video id');
  const metrics = [...new Set([...FB_REEL_METRICS.flatMap(m => m.provider), FB_COUNTRY_METRIC])].join(',');
  const r = await http.request({ method: 'GET', url: graphUrl(version, `${videoId}/video_insights`, { metric: metrics }), headers: authHeader(token) });
  const e = classifyGraphError(r); if (e) throw new Error(`insights: ${e.klass} ${e.code}`);
  const d = (r.json as { data?: InsightRow[] })?.data; if (!Array.isArray(d)) throw new Error('insights: malformed response');
  return d;
}

const lifetimeValue = (rows: InsightRow[], name: string): unknown => rows.find(x => x.name === name)?.values?.at(-1)?.value;

export function normalizeReelInsights(rows: InsightRow[], version: string): Snapshot[] {
  return FB_REEL_METRICS.map(m => {
    for (const p of m.provider) {
      const v = lifetimeValue(rows, p);
      if (v === undefined) continue;
      const def = `facebook:video_insights:${p}@${version}:lifetime${DEPRECATED.has(p) ? ':DEPRECATED' : ''}`;
      if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? { metric: m.canonical, value: v, nullReason: null, definition: def } : { metric: m.canonical, value: null, nullReason: 'invalid_value', definition: def };
      if (m.canonical === 'reactions' && v && typeof v === 'object') {
        const vals = Object.values(v as Record<string, unknown>);
        return vals.every(x => Number.isSafeInteger(x) && (x as number) >= 0) ? { metric: m.canonical, value: vals.reduce<number>((a, b) => a + (b as number), 0), nullReason: null, definition: def }
          : { metric: m.canonical, value: null, nullReason: 'invalid_value', definition: def };
      }
      return { metric: m.canonical, value: null, nullReason: 'invalid_value', definition: def };
    }
    return { metric: m.canonical, value: null, nullReason: 'not_exposed', definition: `facebook:video_insights:${m.provider[0]}@${version}:lifetime` };
  });
}

/**
 * Country share bounds for one market from view time. The by-country metric is documented in MINUTES while
 * post_video_view_time is in ms (research §11 — unit not live-verified): we convert total to minutes; if the country sum then
 * exceeds the total, the unit assumption is wrong and shareBounds rejects (counts_exceed_total) instead of inventing a share.
 */
export function reelCountryShare(rows: InsightRow[], target: string): ShareBoundsResult & { assumption: string } {
  const total = lifetimeValue(rows, 'post_video_view_time'); const by = lifetimeValue(rows, FB_COUNTRY_METRIC);
  const assumption = 'by_country in minutes, total ms → minutes (top-45 countries; remainder unreported)';
  if (typeof total !== 'number' || !by || typeof by !== 'object') return { ok: false, reason: 'geo_not_exposed', assumption };
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(by as Record<string, unknown>)) {
    if (typeof v !== 'number' || v < 0) return { ok: false, reason: `invalid_count:${k}`, assumption };
    const bucket = isMarket(k) ? k : 'OTHER';
    counts[bucket] = (counts[bucket] ?? 0) + Math.floor(v);
  }
  return { ...shareBounds({ metric: 'views', sourceMetric: 'views', total: Math.max(1, Math.floor(total / 60_000)), counts, target }), assumption };
}

export async function storeSnapshots(pool: Pool, scope: Scope, externalId: string, observedAt: Date, snaps: Snapshot[]): Promise<number> {
  return withScope(pool, scope, async c => {
    let n = 0;
    for (const s of snaps) {
      const r = await c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value, null_reason) VALUES ($1,'facebook',$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [scope.tenantId, externalId, observedAt, s.metric, s.definition, s.value, s.nullReason]);
      n += r.rowCount ?? 0;
    }
    return n;
  });
}
