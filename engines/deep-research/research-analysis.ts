/**
 * Analysis stage of the research pipeline (`research_analyze`): turns collected rows of ONE brand into trend signals and insights.
 *   posts runs   -> outliers/underperformers, rising velocity, rising sounds, geo split, success-vs-failure comparison, competitor discovery
 *   comment runs -> classification + demand summary
 * Everything reads/writes through the brand scope; evidence ids are this brand's own rows (DB triggers re-check that).
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { detectOutliers, detectRisingVelocity, geoSplit, loadCollectedPosts, persistSignals, soundTrends, type SignalInput } from '../trend-intelligence/research-signals.js';
import { compareSuccessFailure } from './content-comparison.js';
import { discoverRelated, persistDiscovered } from './competitor-discovery.js';
import { classifyStoredComments, demandSummary, INTENTS } from './comment-intelligence.js';
import { expireInsights, upsertInsight, type EvidenceRef } from './insights.js';

type Brand = Scope & { brandId: string };
export interface AnalysisSummary { posts: number; outliers: number; underperformers: number; rising: number; sounds: number; geo: number; insights: number; discovered: { accounts: number; hashtags: number }; expired: number; insufficient: number }

export async function analyzeBrandPosts(pool: Pool, scope: Brand, o: { now: Date; platform?: string; runId?: string | null; minSample?: number }): Promise<AnalysisSummary> {
  const sum: AnalysisSummary = { posts: 0, outliers: 0, underperformers: 0, rising: 0, sounds: 0, geo: 0, insights: 0, discovered: { accounts: 0, hashtags: 0 }, expired: 0, insufficient: 0 };
  sum.expired = await expireInsights(pool, scope, o.now);
  const posts = await loadCollectedPosts(pool, scope, o.platform ? { platform: o.platform } : {}); sum.posts = posts.length; if (!posts.length) return sum;
  const platform = o.platform ?? posts[0]!.platform; const at = posts.reduce((m, p) => (p.observedAt && p.observedAt > m ? p.observedAt : m), new Date(0));
  const out = detectOutliers(posts, { minSample: o.minSample ?? 10 }); sum.insufficient = out.insufficient.length;
  const sigs: SignalInput[] = out.findings.map(f => ({ platform, kind: f.verdict === 'outlier_success' ? 'outlier' : 'underperformer', subjectRef: f.post.externalId, metricDefinition: f.post.metricDefinition!, value: f.ratio, observedAt: f.post.observedAt!, ttlHours: 14 * 24, actorRunId: f.post.actorRunId,
    detail: { peerMedian: f.peerMedian, sample: f.sample, baselineScope: f.baselineScope, author: f.post.attrs.author, inventoryId: f.post.inventoryId, views: f.post.views } }));
  sum.outliers = out.findings.filter(f => f.verdict === 'outlier_success').length; sum.underperformers = out.findings.length - sum.outliers;
  const vel = detectRisingVelocity(posts); sum.rising = vel.findings.length;
  for (const v of vel.findings) sigs.push({ platform, kind: 'velocity', subjectRef: v.post.externalId, metricDefinition: v.post.metricDefinition!, value: v.perHour, observedAt: new Date(v.to), ttlHours: 72, actorRunId: v.post.actorRunId, detail: { peerMedianPerHour: v.peerMedianPerHour, ratio: v.ratio, from: v.from, to: v.to, author: v.post.attrs.author, inventoryId: v.post.inventoryId } });
  const snd = soundTrends(posts, { now: o.now }).filter(s => s.rising); sum.sounds = snd.length;
  for (const s of snd) sigs.push({ platform, kind: 'sound_velocity', subjectRef: s.soundId, metricDefinition: 'distinct_posts_per_hour@published_at', value: s.perHourRecent, observedAt: at, ttlHours: 72, detail: { recent: s.recent, previous: s.previous, growth: s.growth, authors: s.recentAuthors, examples: s.examplePostIds, title: s.title } });
  const markets = (await withScope(pool, scope, c => c.query(`SELECT market_id FROM oge.brand_markets WHERE brand_id=$1`, [scope.brandId]))).rows.map(r => r.market_id as string);
  const geo = geoSplit(posts, markets);
  if (geo.ok) for (const m of geo.markets) { sigs.push({ platform, kind: 'geo_split', subjectRef: m.market, metricDefinition: 'views_by_creator_location', value: m.lo, observedAt: at, ttlHours: 7 * 24, detail: { hi: m.hi, own: m.own, totalViews: geo.totalViews, providedShare: geo.providedShare } }); sum.geo++; }
  const saved = await persistSignals(pool, scope, sigs); const sigId = (kind: string, ref: string) => saved.find(s => s.kind === kind && s.subjectRef === ref)?.id;

  // ---- insights: success-vs-failure mechanisms per account (matched by account + age window)
  for (const f of compareSuccessFailure(out.findings)) {
    const ev: EvidenceRef[] = [...f.supportInventoryIds, ...f.contrastInventoryIds].map(ref => ({ kind: 'research_inventory', ref }));
    for (const x of out.findings.filter(x => (x.post.attrs.author ?? '?') === f.account)) { const id = sigId(x.verdict === 'outlier_success' ? 'outlier' : 'underperformer', x.post.externalId); if (id) ev.push({ kind: 'trend_signal', ref: id }); }
    const pct = (n: number) => `${Math.round(n * 100)}%`;
    const pattern = f.direction === 'success'
      ? `On @${f.account}, outlier posts (>=3x the matched peer median) ${f.description} in ${pct(f.successRate)} of cases vs ${pct(f.failureRate)} of underperformers (n=${f.nSuccess}/${f.nFailure}${f.lowSample ? ', LOW SAMPLE' : ''}); a mechanism to test, not a causal claim.`
      : `On @${f.account}, underperformers (<=1/3 of matched peer median) more often ${f.description} (${pct(f.failureRate)}) than outliers (${pct(f.successRate)}) (n=${f.nFailure}/${f.nSuccess}${f.lowSample ? ', LOW SAMPLE' : ''}); a mechanism to avoid, not a causal claim.`;
    await upsertInsight(pool, scope, { patternKey: `cmp:${platform}:${f.account}:${f.feature}:${f.direction}`, category: f.direction === 'success' ? 'outlier_mechanism' : 'content_comparison', pattern, evidence: ev, counterExamples: f.counterExampleInventoryIds.map(ref => ({ kind: 'research_inventory' as const, ref })), confidence: f.confidence, ttlDays: 14, now: o.now, sourceRunId: o.runId ?? null }); sum.insights++;
  }
  for (const s of snd) {
    const ev: EvidenceRef[] = s.examplePostIds.map(id => posts.find(p => p.externalId === id)?.inventoryId).filter((x): x is string => !!x).map(ref => ({ kind: 'research_inventory', ref }));
    const sid = sigId('sound_velocity', s.soundId); if (sid) ev.push({ kind: 'trend_signal', ref: sid }); if (!ev.length) continue;
    await upsertInsight(pool, scope, { patternKey: `sound:${platform}:${s.soundId}`, category: 'sound_trend', pattern: `Sound "${s.title ?? s.soundId}" is gaining usage: ${s.recent} posts by ${s.recentAuthors} accounts in the last 24 h vs ${s.previous} in the 24 h before.`, evidence: ev, confidence: Math.min(0.7, 0.3 + 0.05 * s.recent), ttlDays: 3, now: o.now, sourceRunId: o.runId ?? null }); sum.insights++;
  }
  if (geo.ok && geo.providedShare > 0) for (const m of geo.markets) { const id = sigId('geo_split', m.market); if (!id) continue;
    await upsertInsight(pool, scope, { patternKey: `geo:${platform}:${m.market}`, category: 'geo', pattern: `Creator-location data places between ${Math.round(m.lo * 100)}% and ${Math.round(m.hi * 100)}% of collected views in ${m.market} (country provided for ${Math.round(geo.providedShare * 100)}% of views; the rest is unknown, not zero).`, evidence: [{ kind: 'trend_signal', ref: id }], confidence: Number(Math.min(0.6, 0.2 + geo.providedShare * 0.4).toFixed(3)), ttlDays: 7, now: o.now, sourceRunId: o.runId ?? null }); sum.insights++; }
  // ---- competitor discovery from the data we already hold
  const tg = (await withScope(pool, scope, c => c.query(`SELECT kind, canonical_ref, origin, status FROM oge.research_targets WHERE brand_id=$1 AND platform=$2`, [scope.brandId, platform]))).rows;
  const d = discoverRelated(posts, { seedAccounts: tg.filter(t => t.kind === 'account' && t.origin === 'seed').map(t => t.canonical_ref), knownAccounts: tg.filter(t => t.kind === 'account').map(t => t.canonical_ref), knownHashtags: tg.filter(t => t.kind === 'hashtag').map(t => t.canonical_ref), outliers: out.findings });
  sum.discovered = await persistDiscovered(pool, scope, platform, d);
  return sum;
}

export async function analyzeBrandComments(pool: Pool, scope: Brand, o: { now: Date; runId?: string | null; minComments?: number }): Promise<{ classified: number; insights: number; total: number }> {
  const cl = await classifyStoredComments(pool, scope, o.runId ? { actorRunId: o.runId } : {}); const ds = await demandSummary(pool, scope); let insights = 0;
  if (ds.total >= (o.minComments ?? 10)) {
    const ev: EvidenceRef[] = INTENTS.flatMap(i => ds.evidenceCommentIds[i].slice(0, 5).map(ref => ({ kind: 'research_comment' as const, ref })));
    if (ev.length) { const pct = (i: (typeof INTENTS)[number]) => `${Math.round(ds.share[i] * 100)}%`;
      await upsertInsight(pool, scope, { patternKey: 'comment_demand:tiktok', category: 'comment_demand', pattern: `Across ${ds.total} classified comments: purchase intent ${pct('purchase_intent')}, product questions ${pct('product_question')}, objections ${pct('objection')}, complaints ${pct('complaint')} (rule+lexicon classifier ${'rules-lexicon-v1'}; recall is limited, shares are lower bounds).`,
        evidence: ev, confidence: Math.min(0.7, 0.2 + ds.total / 400), ttlDays: 7, now: o.now, sourceRunId: o.runId ?? null }); insights++; } }
  return { classified: cl.classified, insights, total: ds.total };
}
