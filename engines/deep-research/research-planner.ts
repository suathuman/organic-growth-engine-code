/**
 * Research planner: decides WHAT to research next and WHY, per brand, within the brand's remaining Apify budget.
 * Inputs: research targets (seeds + discovered), collection staleness, coverage gaps (inventory still METADATA_ONLY), rising outliers /
 * velocity signals without comment coverage, brand markets, adopted Actors, in-flight jobs, recent failures, budget left.
 * Output: oge.research_jobs rows (state PLANNED) each with a written rationale + numeric factors. Deduplicated by canonical ids:
 * the same (actor, kind, platform, canonical refs) can have only one in-flight job (partial unique index) — re-planning is idempotent.
 */
import crypto from 'node:crypto';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { usdToMinor } from '../../integrations/apify/client.js';
import type { RunLimits } from '../../integrations/apify/actor-runs.js';
import { resolveBrandLeafAccount } from '../../integrations/apify/research-run.js';

type Brand = Scope & { brandId: string };
export type JobKind = 'profile_posts' | 'hashtag_posts' | 'post_comments' | 'sound_posts';
export const ACTOR_FOR: Record<string, Partial<Record<JobKind, string>>> = {
  tiktok: { profile_posts: 'clockworks/tiktok-scraper', hashtag_posts: 'clockworks/tiktok-scraper', post_comments: 'clockworks/tiktok-comments-scraper' },
  youtube: { profile_posts: 'streamers/youtube-scraper' }, instagram: { profile_posts: 'apify/instagram-reel-scraper' },
};
export const DEFAULT_LIMITS: RunLimits = { maxItems: 100, maxTotalChargeUsd: 0.5, timeoutSecs: 300, memoryMbytes: 512 };
export interface PlannerOptions { now: Date; refreshHours?: { account: number; hashtag: number }; limits?: Partial<RunLimits>; maxJobs?: number; commentPosts?: number; failureCooldownHours?: number }
export interface PlanResult {
  created: Array<{ id: string; kind: JobKind; platform: string; canonicalRef: string; priority: number; rationale: string }>;
  skipped: Array<{ ref: string; kind: string; reason: string }>; blocked: Array<{ ref: string; reason: string }>; marketGaps: string[];
  budget: { leafAccountId: string | null; availableMinor: number; plannedMinor: number };
}
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const HOUR = 3_600_000;

/** Smallest remaining headroom along the account chain (leaf -> overall): the hard budget ceiling for new reservations. */
export async function availableMinor(pool: Pool, scope: Brand, leaf: string): Promise<number> {
  return withScope(pool, scope, async c => Number((await c.query(`WITH RECURSIVE up AS (SELECT id, parent_id, limit_minor, reserved_minor, settled_minor FROM oge.budget_accounts WHERE id=$1
      UNION ALL SELECT p.id, p.parent_id, p.limit_minor, p.reserved_minor, p.settled_minor FROM oge.budget_accounts p JOIN up ON up.parent_id = p.id) SELECT min(limit_minor - reserved_minor - settled_minor)::text AS m FROM up`, [leaf])).rows[0]?.m ?? 0));
}

interface Cand { kind: JobKind; platform: string; targetId: string; refs: string[]; actorId: string; input: unknown; priority: number; why: string[]; factors: Record<string, unknown>; marketId: string | null }

export async function planResearch(pool: Pool, scope: Brand, o: PlannerOptions): Promise<PlanResult> {
  const limits: RunLimits = { ...DEFAULT_LIMITS, ...o.limits }; const refresh = o.refreshHours ?? { account: 24, hashtag: 12 }; const now = o.now.getTime();
  const res: PlanResult = { created: [], skipped: [], blocked: [], marketGaps: [], budget: { leafAccountId: null, availableMinor: 0, plannedMinor: 0 } };
  const data = await withScope(pool, scope, async c => ({
    targets: (await c.query(`SELECT id, platform, kind, canonical_ref, origin, status, score::float8 AS score, last_researched_at, market_id FROM oge.research_targets WHERE brand_id=$1 AND status IN ('ACTIVE','CANDIDATE')`, [scope.brandId])).rows,
    actors: (await c.query(`SELECT DISTINCT ON (actor_id) actor_id, id FROM oge.actor_registry WHERE status='ADOPTED' ORDER BY actor_id, created_at DESC`)).rows,
    markets: (await c.query(`SELECT market_id, status FROM oge.brand_markets WHERE brand_id=$1`, [scope.brandId])).rows,
    gaps: (await c.query(`SELECT platform, count(*) FILTER (WHERE coverage_status IN ('DISCOVERED','METADATA_ONLY'))::int AS shallow, count(*)::int AS total FROM oge.research_inventory WHERE brand_id=$1 GROUP BY platform`, [scope.brandId])).rows,
    signals: (await c.query(`SELECT s.id, s.platform, s.kind, s.subject_ref, s.value::float8 AS value, s.detail FROM oge.trend_signals s WHERE s.brand_id=$1 AND s.expires_at > $2 AND s.kind IN ('velocity','outlier') ORDER BY s.value DESC NULLS LAST LIMIT 50`, [scope.brandId, o.now])).rows,
    commented: new Set((await c.query(`SELECT DISTINCT post_external_id FROM oge.research_comments WHERE brand_id=$1 AND post_external_id IS NOT NULL`, [scope.brandId])).rows.map(r => r.post_external_id as string)),
    inflight: (await c.query(`SELECT dedup_key, state FROM oge.research_jobs WHERE brand_id=$1 AND state IN ('PLANNED','RUNNING','FETCHED')`, [scope.brandId])).rows as Array<{ dedup_key: string; state: string }>,
    failed: (await c.query(`SELECT dedup_key FROM oge.research_jobs WHERE brand_id=$1 AND state='FAILED' AND updated_at > $2`, [scope.brandId, new Date(now - (o.failureCooldownHours ?? 6) * HOUR)])).rows.map(r => r.dedup_key as string),
    urls: (await c.query(`SELECT DISTINCT ON (external_id) external_id, source_url FROM oge.research_inventory WHERE brand_id=$1 AND source_url IS NOT NULL ORDER BY external_id, cutoff_at DESC`, [scope.brandId])).rows,
  }));
  const actorReg = new Map<string, string>(data.actors.map(a => [a.actor_id as string, a.id as string]));
  const gapBy = new Map(data.gaps.map(g => [g.platform as string, g]));
  const validated = new Set(data.markets.filter(m => m.status === 'VALIDATED').map(m => m.market_id as string));
  for (const m of data.markets) if (!data.targets.some(t => t.market_id === m.market_id)) res.marketGaps.push(m.market_id as string);

  const cands: Cand[] = [];
  const inputFor = (platform: string, kind: JobKind, refs: string[]): unknown => platform === 'tiktok' ? (kind === 'profile_posts' ? { profiles: refs, resultsPerPage: 30 } : kind === 'hashtag_posts' ? { hashtags: refs, resultsPerPage: 30 } : { postURLs: refs, commentsPerPost: 12 })
    : platform === 'youtube' ? { channels: refs } : { username: refs };
  for (const t of data.targets) {
    const kind: JobKind | null = t.kind === 'account' ? 'profile_posts' : t.kind === 'hashtag' ? 'hashtag_posts' : null; if (!kind) { res.skipped.push({ ref: t.canonical_ref, kind: t.kind, reason: 'target kind has no collection Actor yet' }); continue; }
    const actorId = ACTOR_FOR[t.platform]?.[kind]; if (!actorId || !actorReg.has(actorId)) { res.blocked.push({ ref: t.canonical_ref, reason: `no adopted Actor for ${t.platform}/${kind}${actorId ? ` (${actorId})` : ''}` }); continue; }
    const why: string[] = []; const factors: Record<string, unknown> = {}; let p: number;
    const interval = kind === 'profile_posts' ? refresh.account : refresh.hashtag; const base = t.status === 'CANDIDATE' ? 40 : 100; factors.status = t.status; factors.origin = t.origin;
    if (!t.last_researched_at) { p = base; why.push(`never collected (${t.origin === 'seed' ? 'seed' : `discovered, score ${t.score}`})`); factors.neverResearched = true; }
    else { const age = (now - new Date(t.last_researched_at).getTime()) / HOUR; const ratio = age / interval; factors.hoursSince = Number(age.toFixed(1)); factors.staleRatio = Number(ratio.toFixed(2));
      /* stale priority is 50%..95% of the base: a stale refresh never outranks a never-collected target */
      if (ratio < 1) { res.skipped.push({ ref: t.canonical_ref, kind, reason: `fresh: collected ${age.toFixed(1)} h ago (< ${interval} h)` }); continue; }
      p = base * (0.5 + 0.45 * Math.min(1, (ratio - 1) / 2)); why.push(`stale: last collected ${age.toFixed(1)} h ago, refresh every ${interval} h (${ratio.toFixed(1)}x due)`); }
    const g = gapBy.get(t.platform); if (g && g.total > 0 && g.shallow / g.total > 0.5) { p += 10 * (g.shallow / g.total); why.push(`coverage gap: ${g.shallow}/${g.total} inventory items are metadata-only`); factors.shallowShare = Number((g.shallow / g.total).toFixed(2)); }
    if (t.market_id && validated.has(t.market_id)) { p += 20; why.push(`serves validated market ${t.market_id}`); factors.market = t.market_id; }
    if (t.status === 'CANDIDATE') why.push('discovered candidate: lower priority until it proves relevant');
    cands.push({ kind, platform: t.platform, targetId: t.id, refs: [t.canonical_ref], actorId, input: inputFor(t.platform, kind, [t.canonical_ref]), priority: p, why, factors, marketId: t.market_id });
  }
  // rising outliers / velocity without comment coverage -> comment research (comment intelligence needs the audience's words)
  const commentActor = ACTOR_FOR.tiktok?.post_comments; const urlOf = new Map(data.urls.map(u => [u.external_id as string, u.source_url as string]));
  if (commentActor && actorReg.has(commentActor)) {
    const seen = new Set<string>();   // one post can carry several signals (outlier + velocity): keep its strongest
    const picks = data.signals.filter(s => s.platform === 'tiktok' && !data.commented.has(s.subject_ref) && urlOf.has(s.subject_ref) && !seen.has(s.subject_ref) && !!seen.add(s.subject_ref)).slice(0, o.commentPosts ?? 3);
    const anchor = data.targets.find(t => t.platform === 'tiktok');
    if (picks.length && anchor) cands.push({ kind: 'post_comments', platform: 'tiktok', targetId: anchor.id, refs: picks.map(s => s.subject_ref).sort(), actorId: commentActor, input: inputFor('tiktok', 'post_comments', picks.map(s => urlOf.get(s.subject_ref)!)),
      priority: 80 + Math.min(40, Math.max(...picks.map(s => s.value ?? 0)) / 2), why: [`${picks.length} rising/outlier post(s) (${picks.map(s => `${s.kind} ${s.subject_ref}`).join(', ')}) have no comment coverage: read the audience's words`], factors: { signals: picks.map(s => ({ id: s.id, kind: s.kind, value: s.value })) }, marketId: null });
  }
  // budget: highest priority first, each job reserves its hard cap
  const leaf = await resolveBrandLeafAccount(pool, scope); res.budget.leafAccountId = leaf;
  const avail = leaf ? await availableMinor(pool, scope, leaf) : 0; res.budget.availableMinor = avail; const per = usdToMinor(limits.maxTotalChargeUsd);
  const queued = data.inflight.filter(j => j.state === 'PLANNED').length;       // planned but not yet reserved: they will claim budget and queue slots too
  let planned = queued * per;
  cands.sort((a, b) => b.priority - a.priority || (a.kind === b.kind ? 0 : a.kind === 'profile_posts' ? -1 : b.kind === 'profile_posts' ? 1 : 0) || a.refs[0]!.localeCompare(b.refs[0]!));   // deterministic tie-break: accounts before hashtags, then by ref
  for (const k of cands) {
    const dedup = sha([scope.tenantId, scope.brandId, k.actorId, k.kind, k.platform, ...k.refs].join('|'));
    if (data.inflight.some(j => j.dedup_key === dedup)) { res.skipped.push({ ref: k.refs.join(','), kind: k.kind, reason: 'duplicate: an identical job is already in flight' }); continue; }
    if (queued + res.created.length >= (o.maxJobs ?? 10)) { res.skipped.push({ ref: k.refs.join(','), kind: k.kind, reason: `queue full: ${queued + res.created.length} planned jobs outstanding (max ${o.maxJobs ?? 10})` }); continue; }
    if (data.failed.includes(dedup)) { res.skipped.push({ ref: k.refs.join(','), kind: k.kind, reason: `recent failure: cooling down ${o.failureCooldownHours ?? 6} h` }); continue; }
    if (!leaf || planned + per > avail) { res.skipped.push({ ref: k.refs.join(','), kind: k.kind, reason: `budget: ${(avail - planned) / 100} USD left < ${limits.maxTotalChargeUsd} USD cap` }); continue; }
    planned += per; const rationale = `Research ${k.kind.replace('_', ' ')} for ${k.refs.join(', ')} on ${k.platform}: ${k.why.join('; ')}. Priority ${k.priority.toFixed(1)}; hard cap ${limits.maxTotalChargeUsd} USD, ${((avail - planned) / 100).toFixed(2)} USD of brand budget left after reserving.`;
    const ins = await withScope(pool, scope, async c => (await c.query(`INSERT INTO oge.research_jobs(tenant_id, brand_id, target_id, kind, platform, canonical_ref, actor_registry_id, dedup_key, priority, rationale, factors, input, limits, market_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14) ON CONFLICT (tenant_id, brand_id, dedup_key) WHERE state IN ('PLANNED','RUNNING','FETCHED') DO NOTHING RETURNING id`,
      [scope.tenantId, scope.brandId, k.targetId, k.kind, k.platform, k.refs.join(','), actorReg.get(k.actorId), dedup, k.priority.toFixed(4), rationale, JSON.stringify({ ...k.factors, budgetLeftMinor: avail - planned }), JSON.stringify(k.input), JSON.stringify(limits), k.marketId])).rows[0]);
    if (ins) res.created.push({ id: ins.id, kind: k.kind, platform: k.platform, canonicalRef: k.refs.join(','), priority: Number(k.priority.toFixed(4)), rationale }); else { planned -= per; res.skipped.push({ ref: k.refs.join(','), kind: k.kind, reason: 'duplicate (race)' }); }
  }
  res.budget.plannedMinor = planned - queued * per; return res;
}
