/** Facebook Reels insights normalization + geo bounds (fixture responses shaped per Meta docs; NOT live data). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../../infrastructure/database/db.js';
import { withScope } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { fetchReelInsights, normalizeReelInsights, reelCountryShare, storeSnapshots } from '../../engines/analytics/facebook-insights.js';
import type { GraphHttp } from '../../integrations/meta/graph.js';

const row = (name: string, value: unknown) => ({ name, period: 'lifetime', values: [{ value }] });
const ROWS = [row('blue_reels_play_count', 1200), row('fb_reels_total_plays', 1500), row('post_impressions_unique', 900), row('post_video_avg_time_watched', 4200),
  row('post_video_view_time', 6_300_000), row('post_video_likes_by_reaction_type', { like: 40, love: 9 }),
  row('post_video_view_time_by_country_id', { US: 60, GB: 20, BR: 10 })];

describe('normalizeReelInsights', () => {
  it('maps provider → canonical with versioned definitions; deprecated flagged; null ≠ 0', () => {
    const s = Object.fromEntries(normalizeReelInsights(ROWS, 'v27.0').map(x => [x.metric, x]));
    expect(s.plays).toMatchObject({ value: 1200, definition: 'facebook:video_insights:blue_reels_play_count@v27.0:lifetime' });
    expect(s.reach!.definition).toMatch(/post_impressions_unique.*DEPRECATED/);
    expect(s.reactions!.value).toBe(49);
    expect(s.replays).toMatchObject({ value: null, nullReason: 'not_exposed' });   // absent ≠ 0
    expect(s.followers_gained).toMatchObject({ value: null, nullReason: 'not_exposed' });
  });
  it('non-integer / negative / string values become NULL invalid_value, never coerced', () => {
    const s = Object.fromEntries(normalizeReelInsights([row('blue_reels_play_count', '1200'), row('fb_reels_total_plays', -1), row('post_video_avg_time_watched', 1.5)], 'v27.0').map(x => [x.metric, x]));
    expect([s.plays!.nullReason, s.total_plays!.nullReason, s.avg_watch_ms!.nullReason]).toEqual(['invalid_value', 'invalid_value', 'invalid_value']);
  });
});

describe('reelCountryShare (Global Market Engine bounds)', () => {
  it('top-45 truncation counts as unreported (upper bound), non-market countries go to OTHER', () => {
    const r = reelCountryShare(ROWS, 'US'); // total 6.3M ms = 105 min; US 60, GB 20, OTHER 10 → 15 min unreported
    expect(r.ok && [r.lo, r.hi, r.unreported]).toEqual([{ num: 4, den: 7 }, { num: 5, den: 7 }, 15]);
  });
  it('unit mismatch (country sum > total) is rejected, not turned into a share', () => {
    const r = reelCountryShare([row('post_video_view_time', 60_000), row('post_video_view_time_by_country_id', { US: 500 })], 'US');
    expect(r).toMatchObject({ ok: false, reason: 'counts_exceed_total' });
  });
  it('no country data → geo_not_exposed (never "0% in market")', () => {
    expect(reelCountryShare([row('post_video_view_time', 60_000)], 'GB')).toMatchObject({ ok: false, reason: 'geo_not_exposed' });
  });
});

describe('fetch + store', () => {
  let pool: Pool;
  beforeAll(() => { pool = appPool(2); });
  afterAll(async () => { await pool.end(); });
  it('requests all metrics with the token in the header only; snapshots stored once', async () => {
    let url = '', auth = '';
    const http: GraphHttp = { async request(r) { url = r.url; auth = r.headers?.authorization ?? ''; return { status: 200, headers: {}, json: { data: ROWS } }; } };
    const rows = await fetchReelInsights(http, 'v27.0', 'tok-123456', '100000000000001');
    expect(url).toContain('/v27.0/100000000000001/video_insights?metric='); expect(url).not.toContain('tok-123456'); expect(auth).toBe('OAuth tok-123456');
    const s = await freshBrand(pool, 'fbins'); const obs = new Date('2026-11-28T10:00:00Z');
    const snaps = normalizeReelInsights(rows, 'v27.0');
    expect(await storeSnapshots(pool, { tenantId: s.tenantId }, '100000000000001', obs, snaps)).toBe(snaps.length);
    expect(await storeSnapshots(pool, { tenantId: s.tenantId }, '100000000000001', obs, snaps)).toBe(0);
    const n = await withScope(pool, { tenantId: s.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.post_snapshots WHERE platform='facebook' AND value IS NULL`).then(r => r.rows[0].n));
    expect(n).toBe(2);
  });
});
