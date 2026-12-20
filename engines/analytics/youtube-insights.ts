/**
 * YouTube video statistics reader (provider 'google', platform 'youtube'): `videos.list?part=statistics&id=…` (1 quota unit, contract §3.2 cost
 * table). STATUS: DESIGNED / UNVERIFIED — contract §3.6 documents `videos.list` with parts status/processingDetails/snippet only; the
 * `statistics` part and its counters (`viewCount`, `likeCount`, `commentCount` — decimal STRINGS) are from Google's public reference, not the dated
 * snapshot. A counter the owner hides/disables is ABSENT → NULL + reason (never 0). YouTube Analytics API (watch time/retention) is NOT used (not researched).
 */
import { classifyYtError } from '../../integrations/youtube/errors.js';
import type { Http } from '../../integrations/youtube/http.js';
import { InsightError, nn, type InsightReader, type Snapshot } from './insight-types.js';

const FIELDS: { canonical: string; provider: string }[] = [{ canonical: 'views', provider: 'viewCount' }, { canonical: 'likes', provider: 'likeCount' }, { canonical: 'comments', provider: 'commentCount' }];
export function normalizeYtStatistics(stats: Record<string, unknown> | undefined): Snapshot[] {
  return FIELDS.map(f => {
    const def = `youtube:videos.list.statistics.${f.provider}@v3:lifetime:UNVERIFIED`; const raw = stats?.[f.provider];
    if (raw === undefined) return { metric: f.canonical, value: null, nullReason: 'not_exposed_or_hidden', definition: def };
    const n = nn(raw); return n === null ? { metric: f.canonical, value: null, nullReason: 'invalid_value', definition: def } : { metric: f.canonical, value: n, nullReason: null, definition: def };
  });
}
export function youtubeInsightReader(http: Http): InsightReader {
  return { platform: 'youtube', provider: 'google', async read(token, videoId) {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) throw new InsightError('invalid', false, 'invalid video id');
    const r = await http.request({ method: 'GET', url: `https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(videoId)}`, headers: { authorization: `Bearer ${token}` } });
    const e = classifyYtError(r);
    if (e) throw new InsightError(e.klass === 'quota' || e.klass === 'rate_limit' ? 'rate_limit' : ['auth', 'permission', 'transient', 'not_found', 'invalid'].includes(e.klass) ? e.klass as never : 'unknown', e.retryable, `yt statistics: ${e.klass} ${e.reason ?? e.status}`, e.retryAfterMs);
    const items = (r.json as { items?: { statistics?: Record<string, unknown> }[] } | null)?.items;
    if (!Array.isArray(items)) throw new InsightError('invalid', false, 'yt statistics: malformed response');
    if (!items.length) throw new InsightError('not_found', false, 'yt statistics: video not returned (deleted/private?)');
    return normalizeYtStatistics(items[0]!.statistics);
  } };
}
