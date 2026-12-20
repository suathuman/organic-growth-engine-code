/**
 * The whole research loop through the worker Runner WITHOUT supervision, for two brands of one tenant:
 *   research_plan (recurring, tenant-level) -> research_run -> research_fetch -> research_analyze -> insights (citable by briefs)
 * against the fake Apify server over HTTP and real PG. Oracle = the ground truth planted in the fake (tests/fixtures/fake-apify.ts
 * `truthFor`), not our own code. Ids are derived from each brand's seed handle, so any cross-brand leak is detectable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { Runner } from '../../apps/worker/runner.js';
import { researchHandlers, researchSchedules } from '../../apps/worker/research-handlers.js';
import { getAccount } from '../../guardian/budgets/ledger.js';
import { FAKE_T0, startFakeApify, truthFor, type FakeApify } from '../fixtures/fake-apify.js';
import { adoptFreeActor, setupTenant } from '../fixtures/fake-apify-setup.js';
import { ApifyClient, createTransport, usdToMinor } from '../../integrations/apify/client.js';
import { planResearch } from '../../engines/deep-research/research-planner.js';
import { expireInsights, insightEvidenceRef } from '../../engines/deep-research/insights.js';

let pool: Pool; let fake: FakeApify; let clock = new Date(FAKE_T0 + 3_600_000);
const H = ['aurelia_linen', 'borealis_denim'];                          // seed handles, one per brand
beforeAll(async () => {
  pool = appPool(16); fake = await startFakeApify();
  fake.addActor({ id: 'clockworks/tiktok-scraper', pricingModel: 'FREE', behavior: { kind: 'tiktok_posts', pollsToFinish: 2, pricePerItemUsd: 0.001 } });
  fake.addActor({ id: 'clockworks/tiktok-comments-scraper', pricingModel: 'FREE', behavior: { kind: 'tiktok_comments', pollsToFinish: 2, pricePerItemUsd: 0.0005 } });
});
afterAll(async () => { await fake.close(); await pool.end(); });
let diag: () => Promise<unknown> = async () => null;       // on timeout: dump the pipeline state instead of a bare "timeout"
const until = async (cond: () => Promise<boolean>, ms = 60_000) => { const t = Date.now(); while (!(await cond())) { if (Date.now() - t > ms) throw new Error(`timeout waiting for condition: ${JSON.stringify(await diag())}`); await new Promise(r => setTimeout(r, 100)); } };

describe('unsupervised research loop, two brands, one Runner', () => {
  it('plan -> run -> fetch -> analyze -> insight, evidence-linked, brand-isolated, budget-settled, deduplicated', async () => {
    const t = await setupTenant(pool, 'loop', { brands: 2 }); const T = { tenantId: t.tenantId }; const [A, B] = t.brands as [typeof t.brands[0], typeof t.brands[0]];
    for (const a of ['clockworks/tiktok-scraper', 'clockworks/tiktok-comments-scraper']) await adoptFreeActor(pool, t.tenantId, a, fake.actors.get(a)!.buildId);
    for (const [i, b] of [A, B].entries()) {
      await withScope(pool, T, c => c.query(`INSERT INTO oge.research_targets(tenant_id, brand_id, platform, kind, canonical_ref, origin) VALUES ($1,$2,'tiktok','account',$3,'seed')`, [t.tenantId, b.brandId, H[i]]));
      await withScope(pool, T, c => c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,$3,'en-US','USD',true,'VALIDATED')`, [t.tenantId, b.brandId, i === 0 ? 'DE' : 'US']));
    }
    const client = () => new ApifyClient({ baseUrl: fake.base, http: createTransport({ token: fake.token, allowLoopback: true }), sleep: async () => undefined });
    const runner = new Runner(pool, { tenantId: t.tenantId, workerId: 'loop-worker', concurrency: 6, perBrandInFlight: 3, pollMs: 50, leaseMs: 20_000,
      handlers: researchHandlers({ clientFor: client, now: () => clock, sleep: async () => undefined, usageRereadDelayMs: 0, pageSize: 7, planner: { refreshHours: { account: 4, hashtag: 4 } } }),
      schedules: researchSchedules({ planEveryMs: 24 * 3600_000 }) });
    diag = async () => ({ rj: (await withScope(pool, T, c => c.query(`SELECT kind, state, canonical_ref, error FROM oge.research_jobs ORDER BY planned_at`))).rows,
      q: (await withScope(pool, T, c => c.query(`SELECT kind, state, attempts, last_error FROM oge.jobs WHERE kind LIKE 'research_%' AND state <> 'SUCCEEDED'`))).rows });
    const running = runner.run();
    const open = async () => (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.research_jobs WHERE state IN ('PLANNED','RUNNING','FETCHED')`))).rows[0].n as number;
    const total = async () => (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.research_jobs`))).rows[0].n as number;

    // ---------- round 1 (recurring schedule fires by itself)
    await until(async () => (await total()) >= 2 && (await open()) === 0);
    const r1 = (await withScope(pool, T, c => c.query(`SELECT brand_id, kind, state, rationale, priority::float8 p FROM oge.research_jobs`))).rows;
    expect(r1.every(j => j.state === 'ANALYZED' && j.kind === 'profile_posts')).toBe(true);
    expect(r1.length).toBe(2); expect(r1.every(j => /never collected \(seed\)/.test(j.rationale) && /hard cap 0\.5 USD/.test(j.rationale))).toBe(true);

    // ---------- round 2: 7 h later, an operator-free second plan (cache TTL 6 h has expired; targets are stale; rising outliers want comments)
    clock = new Date(clock.getTime() + 7 * 3600_000);
    await enqueue(pool, T, { kind: 'research_plan', operation: 'research.plan', logicalId: 'round-2', revision: 1, payload: {}, autonomyClass: 'A1' });
    await until(async () => (await total()) > 2 && (await open()) === 0, 90_000);
    runner.stop(); await running;

    const jobs = (await withScope(pool, T, c => c.query(`SELECT brand_id, kind, state, canonical_ref, error FROM oge.research_jobs ORDER BY planned_at`))).rows;
    expect(jobs.filter(j => j.state !== 'ANALYZED')).toEqual([]);
    const queue = (await withScope(pool, T, c => c.query(`SELECT state, count(*)::int n FROM oge.jobs WHERE kind LIKE 'research_%' GROUP BY state`))).rows;
    expect(queue).toEqual([{ state: 'SUCCEEDED', n: expect.any(Number) }]);        // nothing failed, dead-lettered or stuck
    for (const [i, b] of [A, B].entries()) {
      const mine = jobs.filter(j => j.brand_id === b.brandId); expect(mine.filter(j => j.kind === 'profile_posts' && j.canonical_ref === H[i]).length).toBe(2);   // seed re-collected after staleness
      expect(mine.filter(j => j.kind === 'profile_posts' && j.canonical_ref !== H[i]).length).toBeGreaterThan(0);                                          // discovered rivals researched too (lower priority)
      expect(mine.some(j => j.kind === 'post_comments')).toBe(true);                                                                  // rising outliers triggered comment research
      expect(mine.some(j => j.kind === 'hashtag_posts')).toBe(true);                                                                  // discovered hashtag candidates were researched
    }

    for (const [i, b] of [A, B].entries()) {
      const S = { tenantId: t.tenantId, brandId: b.brandId }; const h = H[i]!; const other = truthFor(H[1 - i]!, 0).posts.map(p => p.id);
      const tr = truthFor(h, 1); const ids = (idx: number[]) => idx.map(k => tr.posts[k]!.id).sort();
      // ---- outliers / underperformers == planted truth (ad is never organic; hidden plays are not zero; a genuine zero IS an underperformer)
      const everySig = (await withScope(pool, S, c => c.query(`SELECT kind, subject_ref, value::float8 v, detail, observed_at FROM oge.trend_signals WHERE brand_id=$1`, [b.brandId]))).rows;
      const sig = everySig.filter(s => s.kind === 'geo_split' || s.kind === 'sound_velocity' || s.detail.author === h);        // discovered rivals have (planted) outliers of their own; judge the seed account here
      const uniq = (k: string) => [...new Set(sig.filter(s => s.kind === k).map(s => s.subject_ref as string))].sort();
      expect(uniq('outlier')).toEqual(ids(tr.outlierIndexes));
      expect(uniq('underperformer')).toEqual(ids([...tr.underIndexes, tr.zeroIndex]));
      expect(new Set(sig.filter(s => s.kind === 'outlier').map(s => +new Date(s.observed_at))).size).toBe(2);                     // judged at both collections (signals are per observation)
      const all = new Set(everySig.filter(s => s.detail.author === h).map(s => s.subject_ref)); expect(all.has(tr.posts[tr.adIndex]!.id)).toBe(false); expect(all.has(tr.posts[tr.hiddenIndex]!.id)).toBe(false);
      for (const s of sig.filter(x => x.kind === 'outlier')) expect(s.v).toBeGreaterThan(3);
      // ---- velocity between the two collections flags the accelerating outliers only
      expect(uniq('velocity')).toEqual(ids(tr.outlierIndexes));
      // ---- rising sound from the hashtag feed (>= 3 posts by >= 2 accounts in 24 h, none before); the seed's own sounds are not "rising"
      const snd = sig.filter(s => s.kind === 'sound_velocity'); expect(snd.length).toBeGreaterThan(0); expect(snd.every(s => /^snd-tag-/.test(s.subject_ref))).toBe(true);
      // ---- geo split only where the data provides a country; unknown stays unknown
      const geo = sig.filter(s => s.kind === 'geo_split'); expect(new Set(geo.map(g => g.subject_ref)).size).toBe(1); expect(geo[0]!.subject_ref).toBe(i === 0 ? 'DE' : 'US'); expect(geo[0]!.v).toBeGreaterThan(0); expect(geo[0]!.detail.hi).toBeGreaterThan(geo[0]!.v);
      // ---- brand isolation: no collected row of this brand belongs to the other brand's seed
      const mine = (await withScope(pool, S, c => c.query(`SELECT external_id FROM oge.research_inventory WHERE brand_id=$1`, [b.brandId]))).rows.map(r => r.external_id);
      expect(mine.some(x => other.includes(x))).toBe(false); expect(ids(tr.outlierIndexes).every(x => mine.includes(x))).toBe(true);
      // ---- competitor discovery: rivals from the hashtag feed are CANDIDATES (never auto-ACTIVE), canonical + deduplicated
      const cands = (await withScope(pool, S, c => c.query(`SELECT kind, canonical_ref, status, origin FROM oge.research_targets WHERE brand_id=$1 AND status='CANDIDATE'`, [b.brandId]))).rows;
      expect(cands.filter(c => c.kind === 'account').length).toBeGreaterThan(0); expect(new Set(cands.map(c => `${c.kind}|${c.canonical_ref}`)).size).toBe(cands.length);
      expect(cands.every(c => c.canonical_ref === c.canonical_ref.toLowerCase() && !/^[@#]/.test(c.canonical_ref))).toBe(true);
      // ---- insights: mechanism, evidence-linked to THIS brand's rows, counter-examples carried, honest low-sample confidence
      const ins = (await withScope(pool, S, c => c.query(`SELECT id, category, pattern, evidence_refs, counter_examples, confidence::float8 conf, status, expires_at FROM oge.research_insights WHERE brand_id=$1 AND status='active'`, [b.brandId]))).rows;
      const pov = ins.find(x => /POV hook/.test(x.pattern) && x.category === 'outlier_mechanism')!; expect(pov).toBeTruthy();
      expect(pov.pattern).toMatch(/@/); expect(pov.pattern).toMatch(/100% of cases vs 0% of underperformers/); expect(pov.pattern).toMatch(/LOW SAMPLE/); expect(pov.conf).toBeLessThanOrEqual(0.6);
      const inv = (await withScope(pool, S, c => c.query(`SELECT id::text, external_id FROM oge.research_inventory WHERE brand_id=$1`, [b.brandId]))).rows; const invById = new Map(inv.map(r => [r.id, r.external_id]));
      const sigIds = new Set((await withScope(pool, S, c => c.query(`SELECT id::text FROM oge.trend_signals WHERE brand_id=$1`, [b.brandId]))).rows.map(r => r.id));
      for (const e of pov.evidence_refs as Array<{ kind: string; ref: string }>) { if (e.kind === 'research_inventory') expect(invById.has(e.ref)).toBe(true); else expect(sigIds.has(e.ref)).toBe(true); }
      const supportExt = (pov.evidence_refs as Array<{ kind: string; ref: string }>).filter(e => e.kind === 'research_inventory').map(e => invById.get(e.ref)); expect(ids(tr.outlierIndexes).every(x => supportExt.includes(x))).toBe(true);
      expect(supportExt.some(x => other.includes(x!))).toBe(false);
      expect(new Date(pov.expires_at).getTime()).toBeGreaterThan(clock.getTime());
      // ---- comment intelligence: classified, demand insight cites this brand's comments
      const cm = (await withScope(pool, S, c => c.query(`SELECT intents FROM oge.research_comments WHERE brand_id=$1`, [b.brandId]))).rows; expect(cm.length).toBe(24);   // 2 outlier posts x 12 comments (the rising posts of round 1)
      expect(cm.every(r => r.intents !== null)).toBe(true); expect(cm.some(r => r.intents.includes('purchase_intent'))).toBe(true); expect(cm.some(r => r.intents.includes('complaint'))).toBe(true);
      const dem = ins.find(x => x.category === 'comment_demand')!; expect(dem).toBeTruthy();
      const myComments = new Set((await withScope(pool, S, c => c.query(`SELECT id::text FROM oge.research_comments WHERE brand_id=$1`, [b.brandId]))).rows.map(r => r.id));
      expect((dem.evidence_refs as Array<{ kind: string; ref: string }>).every(e => e.kind === 'research_comment' && myComments.has(e.ref))).toBe(true);
      // ---- budget: every run settled from reported usage, nothing left reserved
      const acct = (await getAccount(pool, S, b.leaf))!; expect(acct.reservedMinor).toBe(0); expect(acct.settledMinor).toBeGreaterThan(0);
      const runs = (await withScope(pool, S, c => c.query(`SELECT usage_usd::float8 u, settle_state, status, build, remote_run_id, cache_key FROM oge.actor_runs WHERE brand_id=$1`, [b.brandId]))).rows;
      expect(runs.every(r => r.settle_state === 'SETTLED' && r.status === 'SUCCEEDED' && r.build && r.remote_run_id)).toBe(true);
      expect(acct.settledMinor).toBe(runs.reduce((s, r) => s + usdToMinor(r.u), 0));
      // ---- provenance on every raw record of every run
      const prov = (await withScope(pool, S, c => c.query(`SELECT count(*)::int n, count(build)::int b, count(dataset_item_index)::int i, count(fetched_at)::int f FROM oge.raw_records r WHERE actor_run_id IN (SELECT id FROM oge.actor_runs WHERE brand_id=$1)`, [b.brandId]))).rows[0];
      expect(prov.n).toBeGreaterThan(0); expect([prov.b, prov.i, prov.f]).toEqual([prov.n, prov.n, prov.n]);
    }
    { const q = async (b: typeof A) => (await withScope(pool, { tenantId: t.tenantId, brandId: b.brandId }, c => c.query(`SELECT count(*)::int n FROM oge.research_inventory WHERE brand_id=$1 AND external_id LIKE '74%'`, [b.brandId]))).rows[0].n;
      const snaps = async (b: typeof A) => (await withScope(pool, { tenantId: t.tenantId, brandId: b.brandId }, c => c.query(`SELECT count(DISTINCT external_id)::int n FROM oge.post_snapshots WHERE actor_run_id IN (SELECT id FROM oge.actor_runs WHERE brand_id=$1) AND external_id LIKE '74%'`, [b.brandId]))).rows[0].n;
      // both brands researched the SAME public hashtags (identical post ids) at the same injected clock: each brand must still hold ALL of its rows
      // (per-brand observation offset; without it the tenant-wide unique keys silently gave the second brand nothing — probe showed A=6 B=18)
      expect([await q(A), await q(B), await snaps(A), await snaps(B)]).toEqual([18, 18, 18, 18]); }
    const cls = (await withScope(pool, T, c => c.query(`SELECT kind, autonomy_class FROM oge.jobs WHERE kind LIKE 'research_%' GROUP BY kind, autonomy_class ORDER BY kind`))).rows;
    expect(cls).toEqual([{ kind: 'research_analyze', autonomy_class: 'A1' }, { kind: 'research_fetch', autonomy_class: 'A1' }, { kind: 'research_plan', autonomy_class: 'A1' }, { kind: 'research_run', autonomy_class: 'A2' }]);   // only the stage that spends is A2
    // ---------- dedup / idempotency of planning and of remote effects
    // (round 2's analysis discovered new rivals/hashtags, so a third plan legitimately has NEW work; planning the same state again must add nothing)
    const SC = { tenantId: t.tenantId, brandId: A.brandId }; const p1 = await planResearch(pool, SC, { now: clock, refreshHours: { account: 4, hashtag: 4 } });
    const before = await total(); const p2 = await planResearch(pool, SC, { now: clock, refreshHours: { account: 4, hashtag: 4 } });
    expect(p2.created.length).toBe(0); expect(await total()).toBe(before);
    if (p1.created.length) expect(p2.skipped.filter(x => /duplicate/.test(x.reason)).length).toBe(p1.created.length);
    expect(p1.created.every(j => /Priority \d/.test(j.rationale) && /\d+\.\d\d USD of brand budget left/.test(j.rationale))).toBe(true);
    expect(fake.runStarts.length).toBeLessThan(40);
    // ---------- research -> creative transfer: a brief cites an insight; foreign / invented / expired insights are refused by the DB
    const SA = { tenantId: t.tenantId, brandId: A.brandId }, SB = { tenantId: t.tenantId, brandId: B.brandId };
    const insA = (await withScope(pool, SA, c => c.query(`SELECT id FROM oge.research_insights WHERE brand_id=$1 AND status='active' AND category='outlier_mechanism' LIMIT 1`, [A.brandId]))).rows[0].id as string;
    const insB = (await withScope(pool, SB, c => c.query(`SELECT id FROM oge.research_insights WHERE brand_id=$1 AND status='active' LIMIT 1`, [B.brandId]))).rows[0].id as string;
    const prod = (await withScope(pool, SA, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'SKU-R','Linen shirt','apparel') RETURNING id`, [t.tenantId, A.brandId]))).rows[0].id as string;
    const brief = (refs: unknown[]) => withScope(pool, SA, c => c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
      VALUES ($1,$2,$3,'Open with a POV hook because outliers on the seed account do, to be tested against a plain opener',$4::jsonb,'women 25-40 who like linen','core product','{DE}','POV opener','story arc with reveal','first purchase','{tiktok}','research') RETURNING id`, [t.tenantId, A.brandId, prod, JSON.stringify(refs)]));
    expect((await brief([insightEvidenceRef(insA)])).rowCount).toBe(1);
    await expect(brief([insightEvidenceRef(insB)])).rejects.toThrow(/not found for this brand/);
    await expect(brief([insightEvidenceRef(randomUUID())])).rejects.toThrow(/not found for this brand/);
    await expireInsights(pool, SA, new Date(clock.getTime() + 60 * 86_400_000));
    await expect(brief([insightEvidenceRef(insA)])).rejects.toThrow(/not active\/unexpired/);
  }, 180_000);
});
