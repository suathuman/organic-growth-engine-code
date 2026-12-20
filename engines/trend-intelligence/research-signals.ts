/**
 * Research signals on COLLECTED data (Extension 004): viral outlier / underperformer detection (matched baseline, same account first),
 * trend velocity between snapshots, music/sound usage velocity, and geographic split (only where the data provides a country).
 * Built on the existing matchedBaseline/classifyOutlier/velocity/shareBounds code; this file adds loading from the brand's own
 * collected rows (brand isolation via actor_runs.brand_id) and persistence into oge.trend_signals with metric definition + expiry.
 * Null metrics are never treated as 0; sponsored posts never enter an organic baseline.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { extractPostAttrs, type PostAttrs } from '../../integrations/apify/mappings.js';
import { shareBounds } from '../global-market/geo.js';
import { isMarket } from '../global-market/markets.js';
import type { Peer } from './baseline.js';
import { classifyOutlier, velocity, type Snapshot } from './outliers.js';

const HOUR = 3_600_000;
export interface CollectedPost {
  platform: string; externalId: string; inventoryId: string | null; actorRunId: string | null; publishedAt: Date | null; durationMs: number | null;
  observedAt: Date | null; views: number | null; viewsNullReason: string | null; likes: number | null; comments: number | null; metricDefinition: string | null;
  attrs: PostAttrs; viewSnapshots: Snapshot[];
}
type Brand = Scope & { brandId: string };

export async function loadCollectedPosts(pool: Pool, scope: Brand, o: { platform?: string; runIds?: string[] } = {}): Promise<CollectedPost[]> {
  return withScope(pool, scope, async c => {
    const runs = o.runIds ?? (await c.query(`SELECT id FROM oge.actor_runs WHERE brand_id=$1 AND purpose='research'`, [scope.brandId])).rows.map(r => r.id as string);
    if (!runs.length) return [];
    const snaps = (await c.query(`SELECT platform, external_id, observed_at, metric, metric_definition, value::text, null_reason FROM oge.post_snapshots WHERE actor_run_id = ANY($1::uuid[]) AND ($2::text IS NULL OR platform=$2)`, [runs, o.platform ?? null])).rows;
    const raws = (await c.query(`SELECT DISTINCT ON (platform, external_id) platform, external_id, body, actor_run_id FROM oge.raw_records WHERE actor_run_id = ANY($1::uuid[]) AND ($2::text IS NULL OR platform=$2) ORDER BY platform, external_id, retrieved_at DESC`, [runs, o.platform ?? null])).rows;
    const inv = (await c.query(`SELECT DISTINCT ON (platform, external_id) id::text, platform, external_id, published_at, duration_ms FROM oge.research_inventory WHERE brand_id=$1 ORDER BY platform, external_id, cutoff_at DESC`, [scope.brandId])).rows;
    const invBy = new Map(inv.map(r => [`${r.platform}|${r.external_id}`, r])); const posts = new Map<string, CollectedPost>();
    for (const r of raws) { const k = `${r.platform}|${r.external_id}`; const i = invBy.get(k);
      posts.set(k, { platform: r.platform, externalId: r.external_id, inventoryId: i?.id ?? null, actorRunId: r.actor_run_id, publishedAt: i?.published_at ?? null, durationMs: i?.duration_ms ?? null, observedAt: null, views: null, viewsNullReason: null, likes: null, comments: null, metricDefinition: null, attrs: extractPostAttrs(r.platform, r.body), viewSnapshots: [] }); }
    for (const s of snaps) { const p = posts.get(`${s.platform}|${s.external_id}`); if (!p) continue; const at = new Date(s.observed_at); const val = s.value === null ? null : Number(s.value);
      if (s.metric === 'views') { p.viewSnapshots.push({ externalId: p.externalId, metricDefinition: s.metric_definition, observedAt: at.toISOString(), value: val });
        if (!p.observedAt || at > p.observedAt) { p.observedAt = at; p.views = val; p.viewsNullReason = s.null_reason; p.metricDefinition = s.metric_definition; } } }
    for (const s of snaps) { const p = posts.get(`${s.platform}|${s.external_id}`); if (!p || !p.observedAt || new Date(s.observed_at).getTime() !== p.observedAt.getTime()) continue; if (s.metric === 'likes') p.likes = s.value === null ? null : Number(s.value); if (s.metric === 'comments') p.comments = s.value === null ? null : Number(s.value); }
    return [...posts.values()];
  });
}

const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); const n = a.length; return n ? (n % 2 ? a[(n - 1) / 2]! : (a[n / 2 - 1]! + a[n / 2]!) / 2) : null; };
const ageH = (p: CollectedPost) => (p.publishedAt && p.observedAt ? (p.observedAt.getTime() - p.publishedAt.getTime()) / HOUR : null);
const toPeer = (p: CollectedPost): Peer | null => { const a = ageH(p); return a === null || a < 0 || !p.metricDefinition ? null : { platform: p.platform, externalId: p.externalId, metricDefinition: p.metricDefinition, organic: !p.attrs.sponsored, ageHours: a, views: p.views }; };

export interface OutlierFinding { post: CollectedPost; verdict: 'outlier_success' | 'underperformer'; ratio: number; peerMedian: number; sample: number; baselineScope: 'account' | 'platform' }
export interface OutlierOptions { k?: number; minSample?: number }
/** Matched-baseline classification per post: same-account peers first, platform-wide peers only when the account sample is too small. */
export function detectOutliers(posts: CollectedPost[], o: OutlierOptions = {}): { findings: OutlierFinding[]; insufficient: Array<{ externalId: string; reason: string }> } {
  const findings: OutlierFinding[] = []; const insufficient: Array<{ externalId: string; reason: string }> = []; const minSample = o.minSample ?? 10;
  const peersAll = posts.map(toPeer).filter((x): x is Peer => !!x);
  const byAuthor = new Map<string, Peer[]>(); const authorOf = new Map(posts.map(p => [p.externalId, p.attrs.author ?? '?']));
  for (const pe of peersAll) { const a = authorOf.get(pe.externalId)!; (byAuthor.get(a) ?? byAuthor.set(a, []).get(a)!).push(pe); }
  for (const p of posts) {
    if (p.attrs.sponsored) { insufficient.push({ externalId: p.externalId, reason: 'sponsored_not_organic' }); continue; }
    const t = toPeer(p); if (!t) { insufficient.push({ externalId: p.externalId, reason: 'no_age_or_definition' }); continue; }
    if (t.views === null) { insufficient.push({ externalId: p.externalId, reason: 'views_not_exposed' }); continue; }   // null != 0
    let scope: 'account' | 'platform' = 'account';
    let r = classifyOutlier(t, byAuthor.get(p.attrs.author ?? '?') ?? [], { k: o.k ?? 3, minSample });
    if (r.verdict === 'insufficient_data' && r.reason === 'low_sample') { scope = 'platform'; r = classifyOutlier(t, peersAll, { k: o.k ?? 3, minSample }); }
    if (r.verdict === 'insufficient_data') { insufficient.push({ externalId: p.externalId, reason: r.reason ?? 'insufficient' }); continue; }
    if (r.verdict === 'typical' || r.ratio === null || r.peerMedian === null) continue;
    findings.push({ post: p, verdict: r.verdict, ratio: r.ratio, peerMedian: r.peerMedian, sample: r.sample, baselineScope: scope });
  }
  return { findings, insufficient };
}

export interface VelocityFinding { post: CollectedPost; perHour: number; peerMedianPerHour: number; ratio: number; from: string; to: string }
export function detectRisingVelocity(posts: CollectedPost[], o: { minPeers?: number; k?: number } = {}): { findings: VelocityFinding[]; measured: number } {
  const per = posts.map(p => ({ p, v: velocity(p.viewSnapshots) })).filter((x): x is { p: CollectedPost; v: { perHour: number; from: string; to: string } } => x.v.perHour !== null && !x.p.attrs.sponsored);
  const byAuthor = new Map<string, number[]>(); for (const x of per) (byAuthor.get(x.p.attrs.author ?? '?') ?? byAuthor.set(x.p.attrs.author ?? '?', []).get(x.p.attrs.author ?? '?')!).push(x.v.perHour);
  const out: VelocityFinding[] = [];
  for (const x of per) { const peers = byAuthor.get(x.p.attrs.author ?? '?')!; if (peers.length < (o.minPeers ?? 5)) continue; const med = median(peers.filter(v => v > 0)); if (!med || med <= 0) continue;
    const ratio = x.v.perHour / med; if (ratio >= (o.k ?? 3) && x.v.perHour > 0) out.push({ post: x.p, perHour: x.v.perHour, peerMedianPerHour: med, ratio, from: x.v.from, to: x.v.to }); }
  return { findings: out, measured: per.length };
}

export interface SoundTrend { soundId: string; title: string | null; recent: number; previous: number; recentAuthors: number; perHourRecent: number; perHourPrevious: number; growth: number | null; rising: boolean; examplePostIds: string[] }
/** Sound usage velocity: distinct posts using a sound that were published in the last W hours vs the W hours before (published_at based). */
export function soundTrends(posts: CollectedPost[], o: { now: Date; windowHours?: number; minPosts?: number; minAuthors?: number } = { now: new Date() }): SoundTrend[] {
  const W = o.windowHours ?? 24; const t = o.now.getTime(); const by = new Map<string, CollectedPost[]>();
  for (const p of posts) if (p.attrs.soundId && p.publishedAt) (by.get(p.attrs.soundId) ?? by.set(p.attrs.soundId, []).get(p.attrs.soundId)!).push(p);
  const out: SoundTrend[] = [];
  for (const [soundId, ps] of by) {
    const rec = ps.filter(p => t - p.publishedAt!.getTime() >= 0 && t - p.publishedAt!.getTime() < W * HOUR), prev = ps.filter(p => { const a = t - p.publishedAt!.getTime(); return a >= W * HOUR && a < 2 * W * HOUR; });
    const authors = new Set(rec.map(p => p.attrs.author).filter(Boolean)).size;
    const growth = prev.length > 0 ? rec.length / prev.length : null;           // null = no previous usage (new sound), never divided by zero
    const rising = rec.length >= (o.minPosts ?? 3) && authors >= (o.minAuthors ?? 2) && (growth === null || growth >= 2);
    out.push({ soundId, title: ps.find(p => p.attrs.soundTitle)?.attrs.soundTitle ?? null, recent: rec.length, previous: prev.length, recentAuthors: authors, perHourRecent: rec.length / W, perHourPrevious: prev.length / W, growth, rising, examplePostIds: rec.slice(0, 5).map(p => p.externalId) });
  }
  return out.sort((a, b) => Number(b.rising) - Number(a.rising) || b.recent - a.recent);
}

export type GeoSplit = { ok: true; totalViews: number; known: number; byBucket: Record<string, number>; markets: Array<{ market: string; lo: number; hi: number; own: number }>; providedShare: number } | { ok: false; reason: 'country_not_provided' | 'no_views' };
/** Views by creator-location country where the data provides it; unknown stays UNKNOWN (never counted for a market), bounds via shareBounds. */
export function geoSplit(posts: CollectedPost[], markets: string[]): GeoSplit {
  const counts: Record<string, number> = {}; let total = 0, provided = 0, withCountry = 0;
  for (const p of posts) { if (p.views === null) continue; total += p.views;
    const c = p.attrs.country; if (c) { withCountry++; provided += p.views; } const bucket = !c ? 'UNKNOWN' : isMarket(c) ? c : 'OTHER'; counts[bucket] = (counts[bucket] ?? 0) + p.views; }
  if (total < 1) return { ok: false, reason: 'no_views' };
  if (withCountry === 0) return { ok: false, reason: 'country_not_provided' };
  const out: Array<{ market: string; lo: number; hi: number; own: number }> = [];
  for (const m of markets) { if (!isMarket(m)) continue; const r = shareBounds({ metric: 'views', sourceMetric: 'views', total, counts, target: m }); if (r.ok) out.push({ market: m, lo: r.loNumber, hi: r.hiNumber, own: counts[m] ?? 0 }); }
  return { ok: true, totalViews: total, known: provided, byBucket: counts, markets: out, providedShare: provided / total };
}

export interface SignalInput { platform: string; kind: 'outlier' | 'underperformer' | 'velocity' | 'sound_velocity' | 'geo_split' | 'competitor_candidate'; subjectRef: string; metricDefinition: string; value: number | null; detail: Record<string, unknown>; observedAt: Date; ttlHours: number; actorRunId?: string | null }
/** Idempotent insert; returns ids (existing ones for conflicting rows). */
export async function persistSignals(pool: Pool, scope: Brand, sigs: SignalInput[]): Promise<Array<{ id: string; kind: string; subjectRef: string }>> {
  return withScope(pool, scope, async c => {
    const out: Array<{ id: string; kind: string; subjectRef: string }> = [];
    for (const s of sigs) {
      const ins = await c.query(`INSERT INTO oge.trend_signals(tenant_id, brand_id, platform, kind, subject_ref, metric_definition, value, detail, observed_at, expires_at, actor_run_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
        ON CONFLICT (tenant_id, brand_id, kind, platform, subject_ref, metric_definition, observed_at) DO NOTHING RETURNING id`,
        [scope.tenantId, scope.brandId, s.platform, s.kind, s.subjectRef, s.metricDefinition, s.value, JSON.stringify(s.detail), s.observedAt, new Date(s.observedAt.getTime() + s.ttlHours * HOUR), s.actorRunId ?? null]);
      const id = ins.rows[0]?.id ?? (await c.query(`SELECT id FROM oge.trend_signals WHERE brand_id=$1 AND kind=$2 AND platform=$3 AND subject_ref=$4 AND metric_definition=$5 AND observed_at=$6`, [scope.brandId, s.kind, s.platform, s.subjectRef, s.metricDefinition, s.observedAt])).rows[0].id;
      out.push({ id, kind: s.kind, subjectRef: s.subjectRef });
    }
    return out;
  });
}
