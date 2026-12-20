/**
 * Command Wall — phone view (ADR-023 addendum). Each account rendered as its own platform-style profile screen inside a phone
 * frame: profile header, content count, totals, and the latest posts with their metrics, a viral flag and live velocity.
 *
 * Honesty rules (spec §0 "never fabricate"):
 *  - Every figure comes from what OGE has OBSERVED: oge.post_snapshots (platform insight reads / research actors) for posts we
 *    published (publication.remote_id), oge.account_profiles.observed for profile fields. Nothing is estimated.
 *  - null ≠ 0: a metric the platform did not expose stays null and is shown as "—" with its reason.
 *  - Freshness is explicit: every post and every account carries the time of its latest observation ("as of"); "live" means
 *    "as fresh as the last insight read", never more.
 *  - Followers are not collected anywhere yet (no account-level insight reader): `followers` is null with that reason.
 *  - Only posts published through OGE are known; posts made outside OGE are not counted (the count says so).
 * Read-only, RLS-scoped, one transaction.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';

export const SHARED_STATES = ['PUBLIC_VERIFIED', 'PRIVATE_VERIFIED', 'ALREADY_PUBLIC'] as const;
/** Canonical metrics shown on a tile, with the platform metrics that stand in for them (first non-null wins). */
export const METRIC_ALIASES: Record<'views' | 'likes' | 'comments' | 'shares' | 'saves', string[]> = {
  views: ['views', 'plays', 'total_plays'],
  likes: ['likes', 'reactions'],
  comments: ['comments'],
  shares: ['shares'],
  saves: ['saves'],
};
export type MetricKey = keyof typeof METRIC_ALIASES;
export interface Metric { value: number | null; reason?: string; metric?: string }

export interface SnapshotRow { externalId: string; metric: string; definition: string; observedAt: Date; value: number | null; nullReason: string | null }

/** Latest observation per (post, platform metric), then resolved to canonical metrics through METRIC_ALIASES. PURE. */
export function resolveMetrics(rows: SnapshotRow[]): Map<string, { metrics: Record<MetricKey, Metric>; asOf: Date | null; viewsSeries: { at: Date; value: number; definition: string }[] }> {
  const latest = new Map<string, Map<string, SnapshotRow>>();
  const series = new Map<string, { at: Date; value: number; definition: string }[]>();
  for (const r of rows) {
    const m = latest.get(r.externalId) ?? new Map<string, SnapshotRow>();
    const cur = m.get(r.metric);
    if (!cur || r.observedAt > cur.observedAt) m.set(r.metric, r);
    latest.set(r.externalId, m);
    if (METRIC_ALIASES.views.includes(r.metric) && r.value !== null) (series.get(r.externalId) ?? series.set(r.externalId, []).get(r.externalId)!).push({ at: r.observedAt, value: r.value, definition: `${r.metric}|${r.definition.replace(/@age=\d+h$/, '')}` });
  }
  const out = new Map<string, { metrics: Record<MetricKey, Metric>; asOf: Date | null; viewsSeries: { at: Date; value: number; definition: string }[] }>();
  for (const [id, m] of latest) {
    const metrics = {} as Record<MetricKey, Metric>;
    let asOf: Date | null = null;
    for (const key of Object.keys(METRIC_ALIASES) as MetricKey[]) {
      const hits = METRIC_ALIASES[key].map(a => m.get(a)).filter((x): x is SnapshotRow => !!x);
      const val = hits.find(h => h.value !== null);
      if (val) metrics[key] = { value: val.value, metric: val.metric };
      else if (hits.length) metrics[key] = { value: null, reason: hits[0]!.nullReason ?? 'not_exposed', metric: hits[0]!.metric };
      else metrics[key] = { value: null, reason: 'not_collected' };
    }
    for (const r of m.values()) if (!asOf || r.observedAt > asOf) asOf = r.observedAt;
    out.set(id, { metrics, asOf, viewsSeries: (series.get(id) ?? []).sort((a, b) => a.at.getTime() - b.at.getTime()) });
  }
  return out;
}

/** Views per hour between the two latest view observations of the SAME metric definition; null with a reason otherwise. PURE. */
export function viewsPerHour(s: { at: Date; value: number; definition: string }[]): { perHour: number | null; reason?: string } {
  if (s.length < 2) return { perHour: null, reason: 'need_two_reads' };
  const last = s[s.length - 1]!;
  const prev = [...s].reverse().find(x => x.definition === last.definition && x.at < last.at);
  if (!prev) return { perHour: null, reason: 'need_two_reads_same_definition' };
  const h = (last.at.getTime() - prev.at.getTime()) / 3_600_000;
  return { perHour: Math.max(0, Math.round((last.value - prev.value) / h)) };
}

export const VIRAL_K = 3;
export const VIRAL_MIN_SAMPLE = 5;
/**
 * Viral = views ≥ VIRAL_K × the median views of the SAME account's other posts (needs ≥ VIRAL_MIN_SAMPLE comparable posts with
 * views). A ratio, not a guess: below the sample size no post is called viral. PURE.
 */
export function viralRatios(views: { id: string; views: number | null }[]): Map<string, { ratio: number | null; viral: boolean; reason?: string }> {
  const out = new Map<string, { ratio: number | null; viral: boolean; reason?: string }>();
  for (const p of views) {
    const peers = views.filter(o => o.id !== p.id && o.views !== null).map(o => o.views as number).sort((a, b) => a - b);
    if (p.views === null) { out.set(p.id, { ratio: null, viral: false, reason: 'no_views' }); continue; }
    if (peers.length < VIRAL_MIN_SAMPLE) { out.set(p.id, { ratio: null, viral: false, reason: 'low_sample' }); continue; }
    const mid = Math.floor(peers.length / 2);
    const med = peers.length % 2 ? peers[mid]! : (peers[mid - 1]! + peers[mid]!) / 2;
    if (med <= 0) { out.set(p.id, { ratio: null, viral: false, reason: 'zero_median' }); continue; }
    const raw = p.views / med;
    out.set(p.id, { ratio: Math.floor(raw * 10) / 10, viral: raw >= VIRAL_K });   // decide on the exact ratio; show it floored (never more than there is)
  }
  return out;
}

export interface PhonePost {
  id: string; remoteId: string; sharedAt: string | null; caption: string;
  metrics: Record<MetricKey, Metric>; asOf: string | null;
  viewsPerHour: number | null; viral: boolean; viralRatio: number | null;
}
export interface Phone {
  accountId: string; brandId: string; brandName: string; platform: string; handle: string | null; status: string;
  profile: { name: string | null; bio: string | null; website: string | null; observedAt: string | null };
  followers: Metric;
  contentCount: number;
  totals: Record<MetricKey, number | null>;
  viralCount: number;
  asOf: string | null;
  posts: PhonePost[];
}

const ALL_KEYS = Object.keys(METRIC_ALIASES) as MetricKey[];

export async function loadPhones(pool: Pool, scope: Scope, now: Date, o: { postsPerAccount?: number } = {}): Promise<{ generatedAt: string; phones: Phone[] }> {
  const per = Math.min(30, Math.max(3, o.postsPerAccount ?? 12));
  return withScope(pool, scope, async c => {
    const accts = (await c.query(`
      SELECT a.id, a.brand_id, b.name AS brand_name, a.platform, a.display_handle, a.status, p.observed, p.last_synced_at
      FROM oge.account_registry a JOIN oge.brands b ON b.id = a.brand_id LEFT JOIN oge.account_profiles p ON p.account_id = a.id
      ORDER BY b.name, b.slug, a.platform, a.display_handle NULLS LAST, a.id`)).rows;
    const pubs = (await c.query(`
      SELECT p.id, p.remote_id, p.verified_at, p.updated_at, pm.canonical::jsonb->>'accountId' AS account_id, pm.canonical::jsonb->>'platform' AS platform,
             left(coalesce(pm.canonical::jsonb->>'caption', ''), 280) AS caption
      FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id = p.manifest_id
      WHERE p.state = ANY($1::text[]) AND p.remote_id IS NOT NULL
      ORDER BY coalesce(p.verified_at, p.updated_at) DESC`, [SHARED_STATES])).rows;
    const remoteIds = [...new Set(pubs.map(p => String(p.remote_id)))];
    const snaps: SnapshotRow[] = remoteIds.length ? (await c.query(`
      SELECT external_id, metric, metric_definition, observed_at, value, null_reason FROM oge.post_snapshots
      WHERE external_id = ANY($1::text[]) AND observed_at <= $2`, [remoteIds, now])).rows.map(r => ({
        externalId: r.external_id, metric: r.metric, definition: r.metric_definition, observedAt: r.observed_at,
        value: r.value === null ? null : Number(r.value), nullReason: r.null_reason })) : [];
    const resolved = resolveMetrics(snaps);

    const byAcct = new Map<string, typeof pubs>();
    for (const p of pubs) byAcct.set(p.account_id, [...(byAcct.get(p.account_id) ?? []), p]);

    const phones: Phone[] = accts.map(a => {
      const mine = byAcct.get(a.id) ?? [];
      const all = mine.map(p => {
        const r = resolved.get(String(p.remote_id));
        const metrics = r?.metrics ?? Object.fromEntries(ALL_KEYS.map(k => [k, { value: null, reason: 'not_collected' }])) as Record<MetricKey, Metric>;
        return { p, r, metrics };
      });
      const ratios = viralRatios(all.map(x => ({ id: x.p.id, views: x.metrics.views.value })));
      const totals = Object.fromEntries(ALL_KEYS.map(k => {
        const vals = all.map(x => x.metrics[k].value).filter((v): v is number => v !== null);
        return [k, vals.length ? vals.reduce((s, v) => s + v, 0) : null];
      })) as Record<MetricKey, number | null>;
      const posts: PhonePost[] = all.slice(0, per).map(({ p, r, metrics }) => {
        const v = ratios.get(p.id)!;
        return {
          id: p.id, remoteId: String(p.remote_id), sharedAt: (p.verified_at as Date | null)?.toISOString() ?? null, caption: p.caption,
          metrics, asOf: r?.asOf?.toISOString() ?? null,
          viewsPerHour: r ? viewsPerHour(r.viewsSeries).perHour : null, viral: v.viral, viralRatio: v.ratio,
        };
      });
      const asOfAll = all.map(x => x.r?.asOf).filter((d): d is Date => !!d).sort((x, y) => y.getTime() - x.getTime())[0] ?? null;
      const obs = (a.observed ?? {}) as Record<string, unknown>;
      const str = (...ks: string[]) => { for (const k of ks) if (typeof obs[k] === 'string' && (obs[k] as string).trim()) return (obs[k] as string).slice(0, 300); return null; };
      const fol = obs.followers;
      return {
        accountId: a.id, brandId: a.brand_id, brandName: a.brand_name, platform: a.platform, handle: a.display_handle, status: a.status,
        profile: { name: str('name', 'title'), bio: str('biography', 'about', 'description', 'bio'), website: str('website', 'link'), observedAt: (a.last_synced_at as Date | null)?.toISOString() ?? null },
        followers: typeof fol === 'string' && /^\d+$/.test(fol) ? { value: Number(fol), metric: 'followers' } : { value: null, reason: 'not_collected' },
        contentCount: mine.length,
        totals,
        viralCount: [...ratios.values()].filter(x => x.viral).length,
        asOf: asOfAll?.toISOString() ?? null,
        posts,
      };
    });
    return { generatedAt: now.toISOString(), phones };
  });
}
