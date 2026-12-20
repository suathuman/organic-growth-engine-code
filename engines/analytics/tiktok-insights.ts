/**
 * TikTok video metrics reader (provider 'tiktok', platform 'tiktok') over the Display API `POST /v2/video/list/` (contract §2.8: scope
 * `video.list`, PUBLIC videos only, newest first, 600 req/min, fields `view_count, like_count, comment_count, share_count` …). STATUS: the endpoint and
 * field names are DOC_VERIFIED (contract §2.8); the `video.insights` scope/endpoint is NOT used (not researched). An UNAUDITED client posts SELF_ONLY → its
 * videos are invisible here → every metric NULL with reason `not_in_public_list` (never 0). OGE's remote id is the publish_id (':' for '~'); the list
 * returns video ids, so a publish_id can only match once the audited, public route exposes `publicaly_available_post_id` — until then metrics are NULL.
 */
import type { Http } from '../../integrations/youtube/http.js';
import { InsightError, nn, type InsightReader, type Snapshot } from './insight-types.js';

export const TT_FIELDS = ['id', 'view_count', 'like_count', 'comment_count', 'share_count'] as const;
const MAP: [string, string][] = [['views', 'view_count'], ['likes', 'like_count'], ['comments', 'comment_count'], ['shares', 'share_count']];
export const normalizeTtVideo = (v: Record<string, unknown> | null): Snapshot[] => MAP.map(([metric, f]) => {
  const def = `tiktok:display.video.list.${f}@v2:lifetime`;
  if (!v) return { metric, value: null, nullReason: 'not_in_public_list', definition: def };
  const n = nn(v[f]); return v[f] === undefined ? { metric, value: null, nullReason: 'not_exposed', definition: def } : n === null ? { metric, value: null, nullReason: 'invalid_value', definition: def } : { metric, value: n, nullReason: null, definition: def };
});
export function tiktokInsightReader(http: Http, o: { maxPages?: number; base?: string } = {}): InsightReader {
  const base = o.base ?? 'https://open.tiktokapis.com';
  return { platform: 'tiktok', provider: 'tiktok', async read(token, remoteId) {
    const id = remoteId.replace(/:/g, '~'); let cursor: number | undefined;
    for (let page = 0; page < (o.maxPages ?? 5); page++) {
      const r = await http.request({ method: 'POST', url: `${base}/v2/video/list/?fields=${TT_FIELDS.join(',')}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ max_count: 20, ...(cursor !== undefined && { cursor }) }) });
      const j = r.json as { data?: { videos?: Record<string, unknown>[]; cursor?: number; has_more?: boolean }; error?: { code?: string } } | null; const code = j?.error?.code;
      if (r.status === 401 || code === 'access_token_invalid') throw new InsightError('auth', false, 'tiktok list: auth');
      if (r.status === 403 || code === 'scope_not_authorized') throw new InsightError('permission', false, 'tiktok list: permission');
      if (r.status === 429 || code === 'rate_limit_exceeded') throw new InsightError('rate_limit', true, 'tiktok list: rate_limit', 60_000);
      if (r.status >= 500) throw new InsightError('transient', true, `tiktok list: http ${r.status}`);
      if (r.status >= 400 || (code && code !== 'ok')) throw new InsightError('invalid', false, `tiktok list: ${code ?? r.status}`);
      const vids = j?.data?.videos; if (!Array.isArray(vids)) throw new InsightError('invalid', false, 'tiktok list: malformed response');
      const hit = vids.find(v => v.id === id); if (hit) return normalizeTtVideo(hit);
      if (!j?.data?.has_more || typeof j.data.cursor !== 'number') break; cursor = j.data.cursor;
    }
    return normalizeTtVideo(null);
  } };
}
