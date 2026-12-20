/**
 * OGE five-brand end-to-end simulation (one tenant, five unrelated brands, different markets/time zones).
 * onboarding -> research -> insight -> evidence-backed brief + critic -> operator approval -> generation -> edit + QC -> signed approval ->
 * publish (IG + YouTube) -> reconcile -> analytics snapshots -> Shopify webhooks -> KPIs -> experiment -> lesson / insufficient data -> next-cycle plan.
 * Everything runs THROUGH the worker Runner (2 runners) against fakes; the oracle for outcomes is the planted ground truth (sim-stages.ts plantedViews / fake Apify truthFor).
 * NOT live, NOT provider capacity: see docs/acceptance/e2e-simulation-2026-11-28.md for what is simulated.
 * Run: OGE_DB=oge_test pnpm -s vitest run tests/e2e/five-brand-cycle.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { Runner, type Handler } from '../../apps/worker/runner.js';
import { ADAPTERS, GEN_ADAPTERS, GEN_GUARDIAN, builtinHandlers, publishHandler } from '../../apps/worker/handlers.js';
import { generationGuardian } from '../helpers/signers.js';
import { researchHandlers } from '../../apps/worker/research-handlers.js';
import { startOnboarding as startOnboardingAlias, confirmAssistedStep, type AdvanceResult } from '../../engines/account-lifecycle/onboarding.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { requestStop } from '../../guardian/emergency-stop/stop.js';
import { getAccount } from '../../guardian/budgets/ledger.js';
import { planGeneration, type GenerationAdapter } from '../../engines/production/generation.js';
import { JsonGenerationAdapter } from '../../integrations/generation/json-api-adapter.js';
import { startFakeGenProvider } from '../fixtures/fake-gen-provider.js';
import { FAKE_T0, startFakeApify, truthFor, type FakeApify } from '../fixtures/fake-apify.js';
import { adoptFreeActor } from '../fixtures/fake-apify-setup.js';
import { ApifyClient, createTransport } from '../../integrations/apify/client.js';
import { registerWebhookRoutes } from '../../apps/api/webhooks.js';
import { makeStore, orderBody, secretFor, signedHeaders, type TestStore } from '../helpers/commerce.js';
import { commerceReport, kpis } from '../../engines/sales-attribution/kpi.js';
import { activeLessons, evaluateExperiment } from '../../engines/learning/experiments.js';
import { createVersion, decideCanary, recordRun, startBenchmark } from '../../engines/creative-intelligence/prompt-lab.js';
import { similarity, critique } from '../../engines/creative-intelligence/creative-critic.js';
import { resolveLocal } from '../../engines/global-market/schedule.js';
import { activateAccount, closeWorld, createWorld, humanPerforms, routers, subjectOf, until, SIM_PLATFORMS, type BrandWorld, type SimPlatform, type World } from '../fixtures/sim-world.js';
import { NEXT, draftOf, flatText, referenceTexts, simHandlers, dnaOf, type Ctx } from '../fixtures/sim-stages.js';
import { PROFILES } from '../fixtures/sim-profiles.js';
import { CODE_DIR } from '../../infrastructure/database/config.js';

const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const EVIDENCE = path.join(CODE_DIR, 'evidence/runs/2026-11-28-e2e'); fs.mkdirSync(EVIDENCE, { recursive: true });
const KEY = crypto.randomBytes(32); process.env.SIM_SIGNING_KEY = KEY.toString('hex');
const WAVE_BRANDS = new Set([0, 1, 2]);                // brands with an experiment wave (10 IG units): planted effect better / worse / none
const KILL_BRAND = 1, AMBIG_BRAND = 2, STOP_BRAND = 3, BACKLOG_BRAND = 0, PROBE_BRAND = 4;
let pool: Pool; let w: World; let ctx: Ctx; const op = operatorPool(2);
let fakeGen: Awaited<ReturnType<typeof startFakeGenProvider>>; let fakeApify: FakeApify; let runners: Runner[] = []; let runs: Promise<void>[] = [];
let app: ReturnType<typeof Fastify>; const stores = new Map<string, TestStore>();
const timings: Record<string, number> = {}; const facts: Record<string, unknown> = {};
const T = () => w.tenant;
const cycle1Units = (b: BrandWorld): { platform: SimPlatform; n: number }[] => [{ platform: 'instagram', n: 0 }, { platform: 'youtube', n: 0 }, ...(WAVE_BRANDS.has(b.idx) ? Array.from({ length: 11 }, (_, i) => ({ platform: 'instagram' as const, n: i + 1 })) : [])];
const unitKey = (b: BrandWorld, u: { platform: SimPlatform; n: number }) => `${b.profile.slug}:c1:${u.platform}:${u.n}`;

async function timed<R>(name: string, fn: () => Promise<R>): Promise<R> { const t = Date.now(); try { return await fn(); } finally { timings[name] = Date.now() - t; console.log(`[e2e] stage ${name}: ${((Date.now() - t) / 1000).toFixed(1)} s`); } }
const jobRows = (ids: string[]) => withScope(pool, T(), c => c.query(`SELECT id, kind, brand_id, state, last_error, result, attempts, created_at, updated_at FROM oge.jobs WHERE id = ANY($1::uuid[])`, [ids])).then(r => r.rows);
async function waitJobs(ids: string[], ms = 180_000) {
  await until(async () => { const r = await jobRows(ids); const bad = r.find(x => ['FAILED_TERMINAL', 'DEAD_LETTER', 'QUARANTINED'].includes(x.state)); if (bad) throw new Error(`job ${bad.kind} ${bad.state}: ${bad.last_error}`); return r.length === ids.length && r.every(x => x.state === 'SUCCEEDED'); }, ms, async () => (await jobRows(ids)).filter(x => x.state !== 'SUCCEEDED').map(x => ({ k: x.kind, s: x.state, e: x.last_error, a: x.attempts })));
  return jobRows(ids);
}
const enq = (b: BrandWorld, kind: string, payload: unknown, logicalId: string, o: { priority?: number; autonomyClass?: 'A0' | 'A1' | 'A2' } = {}) =>
  enqueue(pool, b.scope, { kind, operation: kind, logicalId, revision: 1, payload, autonomyClass: o.autonomyClass ?? 'A1', ...(o.priority !== undefined && { priority: o.priority }), maxAttempts: 8 });
/** one job per brand, all in parallel, awaited */
async function stage(kind: string, per: (b: BrandWorld) => unknown, tag: string, brands = w.brands) { const ids = await Promise.all(brands.map(async b => (await enq(b, kind, per(b), `${kind}:${tag}:${b.brandId}`)).job.id)); return waitJobs(ids); }

const existingBrief = async (scope: { tenantId: string; brandId: string }) => (await withScope(pool, scope, c => c.query(`SELECT id FROM oge.creative_briefs WHERE brand_id=$1 AND status IN ('approved','produced') ORDER BY created_at LIMIT 1`, [scope.brandId]))).rows[0].id as string;   // H4/0037: reuse the brand's own approved brief (a new one would enter the production pipeline)
beforeAll(async () => {
  pool = appPool(24);
  w = await createWorld(pool, { label: 'e2e5', accountAgeDays: 45 /* not a warm-up suite: many posts per account in one cycle (ADR-029); established accounts */, genLimitMinor: (_p, i) => (i === PROBE_BRAND ? 40 : 600) });
  fakeGen = await startFakeGenProvider(); fakeApify = await startFakeApify();
  fakeApify.addActor({ id: 'clockworks/tiktok-scraper', pricingModel: 'FREE', behavior: { kind: 'tiktok_posts', pollsToFinish: 2, pricePerItemUsd: 0.001 } });
  fakeApify.addActor({ id: 'clockworks/tiktok-comments-scraper', pricingModel: 'FREE', behavior: { kind: 'tiktok_comments', pollsToFinish: 2, pricePerItemUsd: 0.0005 } });
  process.env.OGE_CAS_ROOT = w.casRoot;
  const raw = new JsonGenerationAdapter({ provider: 'fakegen', base: fakeGen.base, token: async () => 'test-token', allowHosts: [], allowLoopback: true, timeoutMs: 1500, minorPerCredit: 5, currency: 'USD' });
  const caps = await raw.capabilities();     // cached: planning issues no HTTP, so fault injection hits only the submit path
  const gen: GenerationAdapter = { provider: 'fakegen', capabilities: async () => caps, submit: (...a) => raw.submit(...a), status: id => raw.status(id), cancel: id => raw.cancel(id), findByClientRef: r => raw.findByClientRef(r), download: u => raw.download(u) };
  GEN_ADAPTERS.fakegen = gen; GEN_GUARDIAN.api = generationGuardian(gen);   // H4: success is recorded by the Guardian after its own provider readback
  const R = routers(w); Object.assign(ADAPTERS, { meta: R.meta, google: R.google });
  ctx = { pool, w, genAdapter: gen, evidenceDir: EVIDENCE, stamp: STAMP, clock: () => new Date(), state: new Map(), timings, critiques: {}, studio: { musicDir: fs.mkdtempSync(path.join(process.env.OGE_TMP ?? path.join(CODE_DIR, '../daten/tmp'), 'oge-sim-studio-')) /* SSD, never the nearly full internal disk */ } };
  await adoptActors();
  const clock = new Date(FAKE_T0 + 3_600_000);
  const client = () => new ApifyClient({ baseUrl: fakeApify.base, http: createTransport({ token: fakeApify.token, allowLoopback: true }), sleep: async () => undefined });
  const handlers: Record<string, Handler> = { ...builtinHandlers(), publish: publishHandler({ signingKey: () => KEY, adapters: { meta: R.meta, google: R.google }, casRoot: w.casRoot }),
    ...researchHandlers({ clientFor: client, now: () => clock, sleep: async () => undefined, usageRereadDelayMs: 0, pageSize: 7, planner: { refreshHours: { account: 4, hashtag: 4 } } }), ...simHandlers(ctx),
    sim_backlog: simHandlers(ctx).sim_backlog! };
  for (const k of ['sim_backlog']) handlers[k]!.brandOnly = true;
  const schedules = [{ name: 'gen-tick', everyMs: 1000, kind: 'generation_tick', operation: 'generation' }, { name: 'recon', everyMs: 1000, kind: 'reconcile_publications', operation: 'reconcile' }];
  runners = [0, 1].map(i => new Runner(pool, { tenantId: w.tenantId, workerId: `sim-runner-${i}`, handlers, schedules, concurrency: 4, perBrandInFlight: 2, leaseMs: 120_000, pollMs: 100 }));
  runs = runners.map(r => r.run());
  app = Fastify(); await registerWebhookRoutes(app, pool, { secretFor, now: () => new Date() }); await app.ready();
}, 120_000);
afterAll(async () => {
  runners.forEach(r => r.stop()); await Promise.allSettled(runs);
  for (const k of Object.keys(ADAPTERS)) delete ADAPTERS[k]; for (const k of Object.keys(GEN_ADAPTERS)) delete GEN_ADAPTERS[k]; GEN_GUARDIAN.api = undefined;
  fs.writeFileSync(path.join(EVIDENCE, `${STAMP}-e2e-summary.json`), JSON.stringify({ stamp: STAMP, timingsMs: timings, facts, note: 'LOCAL orchestration on fakes; not provider capacity' }, null, 1));
  if (app) await app.close(); if (w) await closeWorld(w); if (fakeGen) await fakeGen.close(); if (fakeApify) await fakeApify.close(); await op.end(); await pool.end();
});
async function adoptActors() { for (const a of ['clockworks/tiktok-scraper', 'clockworks/tiktok-comments-scraper']) await adoptFreeActor(pool, w.tenantId, a, fakeApify.actors.get(a)!.buildId); }

describe('five brands, one tenant, one cycle + the next-cycle plan', () => {
  it('S0 setup: five unrelated brands, distinct markets/time zones, per-brand budgets, per-brand fakes', async () => {
    const rows = (await withScope(pool, T(), c => c.query(`SELECT slug, timezone, default_currency FROM oge.brands ORDER BY slug`))).rows;
    expect(rows).toHaveLength(5); expect(new Set(rows.map(r => r.timezone)).size).toBe(5); expect(new Set(PROFILES.map(p => p.category)).size).toBe(5);
    facts.brands = PROFILES.map(p => ({ slug: p.slug, category: p.category, market: p.market, brandTz: p.brandTz, marketTz: p.marketTz, currency: p.currency }));
    // DST differences matter: offsets of the brands' posting wall time on the plan day (2026-11-29) and across each brand's NEXT DST transition
    const off = (tz: string, y: number, m: number, d: number, hh: number, mm: number) => resolveLocal({ y, m, d, hh, mm }, tz, { gap: 'shift_forward', fold: 'earlier' });
    expect(PROFILES.map(p => (off(p.brandTz, 2026, 11, 29, 18, 30) as { offsetMinutes: number }).offsetMinutes)).toEqual([-300, 0, 60, -300, 660]);   // NY, London, Berlin, Toronto, Sydney in late November
    expect(off('America/New_York', 2027, 3, 14, 2, 30)).toMatchObject({ ok: true, resolution: 'shifted_forward', offsetMinutes: -240 });              // US spring-forward gap
    expect(off('Europe/London', 2027, 3, 28, 1, 30)).toMatchObject({ ok: true, resolution: 'shifted_forward', offsetMinutes: 60 });
    expect(off('Europe/Berlin', 2027, 3, 28, 2, 30)).toMatchObject({ ok: true, resolution: 'shifted_forward', offsetMinutes: 120 });
    expect(off('America/Toronto', 2027, 11, 7, 1, 30)).toMatchObject({ ok: true, resolution: 'fold_earlier', offsetMinutes: -240 });                  // autumn fold
    expect(off('Australia/Sydney', 2027, 4, 4, 2, 30)).toMatchObject({ ok: true, resolution: 'fold_earlier', offsetMinutes: 660 });                   // southern-hemisphere DST ends in April
    // AU is a registered market since 0026 (gap 1 fixed); an unknown country code is still refused by the closed registry
    await expect(withScope(pool, w.brands[4]!.scope, c => c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,'AU','en-AU','AUD',true,'PLANNED')`, [w.tenantId, w.brands[4]!.brandId]))).resolves.toBeDefined();
    await expect(withScope(pool, w.brands[4]!.scope, c => c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,'ZZ','en-AU','AUD',true,'PLANNED')`, [w.tenantId, w.brands[4]!.brandId]))).rejects.toThrow(/foreign key|violates/i);
  });

  it('S1 onboarding: assisted steps wait for the operator, readback verifies, accounts become ACTIVE (10 runs in parallel; one brand carries a 400-job backlog)', async () => {
    const backlogBrand = w.brands[BACKLOG_BRAND]!;
    for (let i = 0; i < 400; i++) await enq(backlogBrand, 'sim_backlog', { i }, `backlog:${i}`, { priority: 200, autonomyClass: 'A0' });
    const instructions: { brand: string; platform: string; step: string; instruction: string }[] = [];
    await timed('onboarding', async () => {
      await Promise.all(w.brands.flatMap(b => SIM_PLATFORMS.map(async pl => {
        const run = await startOnboardingAlias(pool, b.scope, pl);
        for (let k = 1; k <= 14; k++) {
          const e = await enq(b, 'sim_onboard', { runId: run, platform: pl }, `${run}:${k}`); const [j] = await waitJobs([e.job.id]); const r = j!.result as AdvanceResult;
          if (r.status === 'completed') break;
          if (r.status === 'failed') throw new Error(`onboarding failed ${b.profile.slug}/${pl}: ${r.step} ${r.error}`);
          if (r.status === 'wait_user') { instructions.push({ brand: b.profile.slug, platform: pl, step: r.step!, instruction: r.instruction ?? '' }); humanPerforms(b, pl, r.step!); await confirmAssistedStep(op, T(), run, r.step!, 'operator', { by: 'sim-human' }); }
        }
        const done = (await withScope(pool, b.scope, c => c.query(`SELECT status, (SELECT output->>'subjectId' FROM oge.onboarding_steps s WHERE s.run_id=r.id AND s.key='ownership_readback') AS subject FROM oge.onboarding_runs r WHERE id=$1`, [run]))).rows[0];
        expect(done.status).toBe('completed'); expect(done.subject).toBe(subjectOf(b.profile, pl));
        const acct = await activateAccount(pool, b, pl, done.subject); await withScope(pool, b.scope, c => c.query(`UPDATE oge.onboarding_runs SET account_id=$2 WHERE id=$1`, [run, acct.accountId]));
      })));
    });
    expect(instructions.length).toBeGreaterThanOrEqual(5 * (2 + 2 + 1));             // IG: account_created, oauth_consent, profile_ui; YT: account_created, oauth_consent, profile_ui
    for (const i of instructions.filter(x => x.step === 'account_created')) expect(i.instruction).toContain(`${w.tenantId}`);   // dedicated per-brand profile dir, never a personal profile
    for (const i of instructions.filter(x => x.step === 'account_created')) expect(i.instruction).toMatch(/dedicated OGE browser profile/);
    expect((await withScope(pool, T(), c => c.query(`SELECT count(*)::int n FROM oge.account_registry WHERE status='ACTIVE'`))).rows[0].n).toBe(10);
    facts.onboardingInstructions = instructions.length;
  }, 300_000);

  it('S2 research: Apify pipeline through the Runner yields an ACTIVE, evidence-linked insight per brand; spend settled inside each brand budget', async () => {
    await timed('research', async () => {
      for (const b of w.brands) await withScope(pool, T(), c => c.query(`INSERT INTO oge.research_targets(tenant_id, brand_id, platform, kind, canonical_ref, origin) VALUES ($1,$2,'tiktok','account',$3,'seed')`, [w.tenantId, b.brandId, b.profile.seedHandle]));
      await enqueue(pool, T(), { kind: 'research_plan', operation: 'research.plan', logicalId: 'e2e-round-1', revision: 1, payload: {}, autonomyClass: 'A1' });
      const open = async () => (await withScope(pool, T(), c => c.query(`SELECT count(*) FILTER (WHERE state IN ('PLANNED','RUNNING','FETCHED'))::int o, count(*)::int t FROM oge.research_jobs`))).rows[0];
      await until(async () => { const r = await open(); return r.t >= 5 && r.o === 0; }, 120_000, open);
    });
    for (const b of w.brands) {
      const ins = (await withScope(pool, b.scope, c => c.query(`SELECT category, evidence_refs FROM oge.research_insights WHERE brand_id=$1 AND status='active' AND expires_at > now()`, [b.brandId]))).rows;
      expect(ins.length, `${b.profile.slug} insights`).toBeGreaterThan(0);
      const inv = new Set((await withScope(pool, b.scope, c => c.query(`SELECT external_id FROM oge.research_inventory WHERE brand_id=$1`, [b.brandId]))).rows.map(r => r.external_id));
      for (const o of w.brands.filter(x => x !== b)) for (const k of [0, 1]) for (const p of truthFor(o.profile.seedHandle, k).posts) expect(inv.has(p.id), `${b.profile.slug} holds a post of ${o.profile.slug}`).toBe(false);
      const acct = (await getAccount(pool, b.scope, b.leafApify))!; expect(acct.reservedMinor).toBe(0); expect(acct.settledMinor).toBeGreaterThan(0); expect(acct.settledMinor).toBeLessThanOrEqual(acct.limitMinor);
    }
    expect(fakeApify.runStarts.length).toBeLessThan(40);
  }, 180_000);

  it('S3 evidence-backed brief per brand passes the critic; randomized arms recorded BEFORE production; operator approves', async () => {
    await timed('brief', async () => {
      const rows = await stage('sim_brief', b => ({ units: cycle1Units(b), minUnitsPerArm: 5 }), 'c1');
      for (const r of rows) expect(r.result.critic.every((k: { pass: boolean }) => k.pass)).toBe(true);
      for (const r of rows) await humanApproveBrief(op, T(), r.result.briefId, 'operator');
    });
    for (const b of w.brands) {
      const brief = (await withScope(pool, b.scope, c => c.query(`SELECT status, evidence_refs FROM oge.creative_briefs WHERE brand_id=$1`, [b.brandId]))).rows[0];
      expect(brief.status).toBe('approved'); expect(brief.evidence_refs.some((e: { kind: string }) => e.kind === 'research_insight')).toBe(true);
      const asg = (await withScope(pool, b.scope, c => c.query(`SELECT arm, count(*)::int n FROM oge.experiment_assignments GROUP BY arm`))).rows;
      expect(asg.reduce((s, r) => s + r.n, 0)).toBe(cycle1Units(b).length);
      if (WAVE_BRANDS.has(b.idx)) { expect(asg).toHaveLength(2); expect(Math.abs(asg[0]!.n - asg[1]!.n)).toBeLessThanOrEqual(1); }
    }
  }, 120_000);

  it('S4 generation through the Runner: 429 retry path, ambiguity-free exactly-once on the provider, budget settled from provider cost, prompt lab ignores unverified runs', async () => {
    fakeGen.faults.rateLimitNext = 3; fakeGen.faults.retryAfterS = 2;
    await timed('generation', async () => {
      const rows = await stage('sim_gen_plan', () => ({ cycle: 1 }), 'c1');
      for (const r of rows) expect(r.result.status).toBe('PLANNED');
      await until(async () => (await withScope(pool, T(), c => c.query(`SELECT count(*) FILTER (WHERE status='SUCCEEDED')::int ok, count(*)::int n FROM oge.generation_jobs`))).rows[0].ok === 5, 90_000,
        async () => (await withScope(pool, T(), c => c.query(`SELECT status, error, attempts FROM oge.generation_jobs`))).rows);
    });
    const posts = fakeGen.log.filter(l => l.startsWith('POST /v1/generations')).length;
    facts.generation = { remoteJobs: fakeGen.jobs.size, postRequests: posts, rateLimited: posts - fakeGen.jobs.size };
    expect(fakeGen.jobs.size).toBe(5); expect(posts).toBeGreaterThanOrEqual(5 + 3);         // three 429s were absorbed and retried
    const gj = (await withScope(pool, T(), c => c.query(`SELECT brand_id, remote_id, actual_minor::int a, outputs, prompt_version_id, creative_brief_id FROM oge.generation_jobs`))).rows;
    expect(new Set(gj.map(g => g.remote_id)).size).toBe(5);                                 // one remote job per generation job
    for (const g of gj) { expect(g.a).toBe(10); expect(g.creative_brief_id).toBeTruthy(); }
    // verified production runs (machine metric on a registered output) vs an inflated rule_synthetic run: the lab must not count the latter
    const b0 = w.brands[0]!; const g0 = gj.find(g => g.brand_id === b0.brandId)!; const sha = g0.outputs[0].sha256 as string;
    const v = await createVersion(pool, T(), { family: `${b0.profile.slug}-bench`, spec: b0.profile.scene, routeId: 'higgsfield-image', sourceKind: 'original', rightsNote: 'sim original' }); await startBenchmark(pool, T(), v.id);
    for (const i of [0, 1]) await recordRun(pool, T(), { promptVersionId: v.id, kind: 'benchmark', provider: 'fakegen', modelVersion: 'img-fast', success: true, outputSha256: sha, scores: { aesthetic: 0.6 + i * 0.01 }, scoreSource: 'machine_metric', brandId: b0.brandId });
    await recordRun(pool, T(), { promptVersionId: v.id, kind: 'benchmark', provider: 'fakegen', modelVersion: 'img-fast', success: true, outputSha256: sha, scores: { aesthetic: 0.99 }, scoreSource: 'rule_synthetic', brandId: b0.brandId });
    const d = await decideCanary(pool, T(), v.id, { metric: 'aesthetic', minRuns: 3, minImprovement: 0.01, maxCostIncrease: 0.2 });
    expect(d.candidate.runs).toBe(3); expect(d.candidate.verifiedRuns).toBe(2); expect(d.candidate.metric).toBeLessThan(0.7);    // the 0.99 synthetic score never enters the mean
    expect(d.promote).toBe(false); expect(d.reasons.join()).toMatch(/unverified ignored: 1/);
    for (const b of w.brands) { const gjb = gj.find(g => g.brand_id === b.brandId)!; await recordRun(pool, b.scope, { promptVersionId: gjb.prompt_version_id, kind: 'production', provider: 'fakegen', modelVersion: 'img-fast', success: true, outputSha256: gjb.outputs[0].sha256, scores: {}, scoreSource: 'machine_metric', costMinor: 10, currency: 'USD' }); }
  }, 180_000);

  it('S5 editing: ONE short real edit per brand on local corpus clips; measured QC passes', async () => {
    const rows = await timed('edit', async () => stage('sim_edit', () => ({}), 'c1'));
    facts.edits = rows.map(r => ({ brand: w.brands.find(b => b.brandId === r.brand_id)!.profile.slug, ...r.result }));
    for (const r of rows) { expect(r.result.qcPass).toBe(true); expect(r.result.durationS).toBeGreaterThan(5); }
  }, 600_000);

  it('S6 signed release + publish on IG and YouTube through the Runner, incl. injected failures; every publication reaches PUBLIC_VERIFIED', async () => {
    fakeGen.faults.rateLimitNext = 0;
    const ambig = w.brands[AMBIG_BRAND]!; ambig.ig.faults.publishMode = 'timeout_after_effect';
    let ambigFired = false; const stopFlip = setInterval(() => { if (ambig.ig.medias.size >= 1 && ambig.ig.faults.publishMode !== 'ok') { ambig.ig.faults.publishMode = 'ok'; ambigFired = true; } }, 20);
    try {
      await timed('release+publish', async () => {
        await stage('sim_release', b => ({ units: cycle1Units(b).map(u => unitKey(b, u)), ...(b.idx === KILL_BRAND && { crashUnit: unitKey(b, { platform: 'instagram', n: 11 }) }) }), 'c1');
        const total = () => withScope(pool, T(), c => c.query(`SELECT count(*)::int n, count(*) FILTER (WHERE state='PUBLIC_VERIFIED')::int ok FROM oge.publications`)).then(r => r.rows[0]);
        await until(async () => { const r = await total(); return r.n === 5 * 2 + 3 * 11 && r.ok === r.n - 1; }, 240_000, async () => ({ pubs: (await withScope(pool, T(), c => c.query(`SELECT state, count(*)::int n FROM oge.publications GROUP BY state`))).rows,
          jobs: (await withScope(pool, T(), c => c.query(`SELECT kind, state, last_error, count(*)::int n FROM oge.jobs WHERE kind IN ('publish','publish_crash') GROUP BY kind, state, last_error`))).rows }));
      });
    } finally { clearInterval(stopFlip); }
    facts.ambiguousPublishFired = ambigFired; expect(ambigFired).toBe(true);
    expect((await withScope(pool, T(), c => c.query(`SELECT count(*)::int n FROM oge.publications WHERE state='PUBLIC_VERIFIED'`))).rows[0].n).toBe(42);   // 43 publications; the one whose worker was SIGKILLed after the effect is held (see R1)
  }, 400_000);

  it('S7 analytics snapshots at fixed post age, Shopify orders through the webhook route (incl. refund + time-zone bucket), KPIs', async () => {
    await timed('snapshots', async () => {
      const ids: string[] = []; for (const b of w.brands) for (const u of cycle1Units(b).filter(x => !(b.idx === KILL_BRAND && x.platform === 'instagram' && x.n === 11))) ids.push((await enq(b, 'sim_snapshot', { unitKey: unitKey(b, u) }, `snap:${unitKey(b, u)}`)).job.id);
      await waitJobs(ids);
    });
    const brandOrders: Record<string, { gross: number; refunded: number; paid: number }> = {}; let seq = 910_000;
    await timed('orders', async () => {
      for (const b of w.brands) {
        const st = await makeStore(pool, b.scope, b.profile.shopCurrency, b.profile.slug.slice(0, 10)); stores.set(b.brandId, st);
        const pubs = (await withScope(pool, b.scope, c => c.query(`SELECT p.id, p.remote_id, p.verified_at, pm.canonical::jsonb->>'platform' AS platform, pm.canonical::jsonb->>'caption' AS caption FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id ORDER BY p.created_at`))).rows;
        const ig0 = pubs.find(p => p.platform === 'instagram' && / 0$/.test(p.caption))!, yt0 = pubs.find(p => p.platform === 'youtube')!;
        const price = b.profile.product.priceMinor / 100; const fmt = (x: number) => x.toFixed(2); const at = (p: { verified_at: Date }, h: number) => new Date(new Date(p.verified_at).getTime() + h * 3600_000).toISOString();
        const land = (p: { id: string }) => `/products/x?utm_source=social&utm_content=oge-${p.id}`;
        const send = async (topic: string, body: object, eventId?: string) => { const raw = Buffer.from(JSON.stringify(body)); return (await app.inject({ method: 'POST', url: '/v1/webhooks/shopify', headers: signedHeaders(st, topic, raw, { at: new Date(), ...(eventId && { eventId, webhookId: eventId }) }), payload: raw })).json() as { status: string }; };
        const o = (id: number, p: { verified_at: Date } | null, h: number, extra: object = {}) => orderBody({ id, createdAt: p ? at(p, h) : '2026-11-27T13:30:00Z', total: fmt(price), currency: b.profile.shopCurrency, lines: [{ variant: 111, qty: 1, price: fmt(price) }], ...extra });
        const ids = [seq + 1, seq + 2, seq + 3, seq + 4, seq + 5, seq + 6]; seq += 10;
        for (const [i, [pub, h]] of ([[ig0, 10], [ig0, 20], [ig0, 30], [yt0, 12], [null, 15]] as const).entries()) {
          const res = await send('orders/paid', o(ids[i]!, pub, h, pub ? { landing: land(pub) } : {}));
          expect(res.status, `${b.profile.slug} order ${i}`).toBe('accepted');
        }
        expect((await send('orders/paid', o(ids[5]!, null, 0))).status).toBe('accepted');                              // fixed instant 2026-11-27T13:30Z (time-zone bucket test)
        const refund = Math.round(price * 0.3 * 100) / 100;
        expect((await send('refunds/create', { order_id: ids[1], transactions: [{ kind: 'refund', status: 'success', amount: fmt(refund) }] })).status).toBe('accepted');
        const ev = crypto.randomUUID(); const dupBody = o(ids[4]! + 1000, ig0, 40, { landing: land(ig0) });
        expect((await send('orders/paid', dupBody, ev)).status).toBe('accepted'); expect((await send('orders/paid', dupBody, ev)).status).toBe('duplicate');   // redelivery is never re-applied
        ids.push(ids[4]! + 1000);
        brandOrders[b.brandId] = { paid: 7, gross: Math.round(price * 100) * 7, refunded: Math.round(refund * 100) };
      }
    });
    for (const b of w.brands) {
      const rows = (await withScope(pool, b.scope, c => c.query(`SELECT external_order_id, financial_status, total_minor::int t, refunded_minor::int r, attributed_publication_id FROM oge.orders ORDER BY external_order_id`))).rows;
      expect(rows).toHaveLength(7); expect(rows.filter(r => r.r > 0)).toHaveLength(1); expect(rows.filter(r => r.attributed_publication_id).length).toBe(5);
      const mine = new Set((await withScope(pool, b.scope, c => c.query(`SELECT id FROM oge.publications`))).rows.map(r => r.id));
      for (const r of rows.filter(x => x.attributed_publication_id)) expect(mine.has(r.attributed_publication_id)).toBe(true);
    }
    const maturity = new Date(Date.now() + 100 * 3600_000); const k: Record<string, unknown> = {};
    for (const b of w.brands) {
      const kp = await kpis(pool, b.scope, maturity); const win = kp.windows.find(x => x.window === '30d')!; const exp = brandOrders[b.brandId]!;
      expect(win.currency).toBe(b.profile.shopCurrency); expect(win.grossRevenueMinor).toBe(String(exp.gross)); expect(win.refundedMinor).toBe(String(exp.refunded)); expect(win.netRevenueMinor).toBe(String(exp.gross - exp.refunded));
      k[b.profile.slug] = { gross: win.grossRevenueMinor, net: win.netRevenueMinor, attributedNet: win.attributedNetRevenueMinor, paid: win.genuinePaidOrders, partiallyRefunded: win.partiallyRefundedOrders };
    }
    facts.kpis = k;
    const rep = await commerceReport(pool, T(), { granularity: 'day', fromDate: '2026-11-26', toDate: '2026-11-30' });
    facts.timezoneBuckets = Object.fromEntries(PROFILES.map(p => [p.slug, rep.brands.find(x => x.slug === p.slug)!.buckets.map(x => `${x.period}:${x.totals.paidOrders}`)]));
    // one instant (2026-11-27T13:30Z) lands on the previous local day everywhere except Sydney (AEDT +11 -> 2026-11-28 00:30)
    const bucketFor = (slug: string) => rep.brands.find(x => x.slug === slug)!.buckets.filter(x => x.period >= '2026-11-26' && x.period <= '2026-11-28').find(x => x.totals.paidOrders > 0 && x.period !== undefined)!.period;
    expect(bucketFor('emberfold-au')).toBe('2026-11-28'); for (const s of ['voltcoat-us', 'halden-gb', 'kuechenwerk-de', 'trailtail-ca']) expect(bucketFor(s)).toBe('2026-11-27');
  }, 300_000);

  it('S8 learning: experiments evaluated from DB-measured 48 h views; lesson (established / refuted / hypothesis) or recorded insufficient data; ground truth recovered', async () => {
    const rows = await timed('learn', async () => stage('sim_learn', () => ({}), 'c1'));
    const by = (i: number) => rows.find(r => r.brand_id === w.brands[i]!.brandId)!.result;
    expect(by(0)).toMatchObject({ decision: 'treatment_better', status: 'established' });         // planted lift 2.0
    expect(by(1)).toMatchObject({ decision: 'treatment_worse', status: 'refuted' });              // planted lift 0.55
    expect(by(2)).toMatchObject({ decision: 'no_detectable_difference', status: 'hypothesis' });  // planted lift 1.0
    expect(by(3)).toMatchObject({ decision: 'insufficient_data', status: 'hypothesis' });         // 2 units only
    expect(by(4)).toMatchObject({ decision: 'insufficient_data', status: 'hypothesis' });
    expect(by(0).analysis.relative).toBeGreaterThan(0.8); expect(by(0).analysis.relative).toBeLessThan(1.25);          // ≈ +100 % planted
    expect(by(1).analysis.relative).toBeLessThan(-0.3); expect(by(1).analysis.relative).toBeGreaterThan(-0.6);        // ≈ −45 % planted
    facts.lessons = rows.map(r => ({ brand: w.brands.find(b => b.brandId === r.brand_id)!.profile.slug, decision: r.result.decision, status: r.result.status, relative: r.result.analysis.relative, unitsPerArm: r.result.analysis.unitsPerArm }));
    // lessons cannot be fabricated: 'established' without a concluded experiment is refused by the DB; 'experiment' evidence refs are NOT validated (gap, recorded)
    const lb = w.brands[3]!;
    await expect(withScope(pool, lb.scope, c => c.query(`INSERT INTO oge.lessons(tenant_id, brand_id, statement, status, valid_until) VALUES ($1,$2,'Viral posts always open with a zoom','established', now()+interval '1 day')`, [w.tenantId, lb.brandId]))).rejects.toThrow();
  }, 120_000);

  // -------------------------------------------------------------------------------- end-of-cycle-1 assertion groups
  it('A1 brand isolation: no cross-brand rows in any touched table; remote effects stay in their brand', async () => {
    const tables = (await pool.query(`SELECT table_name FROM information_schema.columns WHERE table_schema='oge' AND column_name='brand_id' AND table_name NOT LIKE 'pg_%' ORDER BY 1`)).rows.map(r => r.table_name as string);
    const touched: Record<string, number[]> = {}; const leaks: string[] = [];
    for (const t of tables) {
      const counts: number[] = [];
      for (const b of w.brands) {
        const r = (await withScope(pool, b.scope, c => c.query(`SELECT count(*)::int n, count(*) FILTER (WHERE brand_id IS NOT NULL AND brand_id <> $1)::int other FROM oge.${t}`, [b.brandId]))).rows[0];
        counts.push(r.n); if (r.other > 0) leaks.push(`${t}: brand ${b.profile.slug} sees ${r.other} foreign rows`);
      }
      if (counts.some(n => n > 0)) touched[t] = counts;
    }
    expect(leaks).toEqual([]); expect(Object.keys(touched).length).toBeGreaterThan(20); facts.tablesTouched = touched;
    // tenant-level cross checks on relations
    const bad = (await withScope(pool, T(), c => c.query(`SELECT
      (SELECT count(*)::int FROM oge.orders o JOIN oge.publications p ON p.id=o.attributed_publication_id WHERE p.brand_id <> o.brand_id) AS order_pub,
      (SELECT count(*)::int FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.brand_id <> p.brand_id) AS pub_manifest,
      (SELECT count(*)::int FROM oge.experiment_assignments a JOIN oge.publications p ON p.id=a.publication_id WHERE p.brand_id <> a.brand_id) AS exp_pub,
      (SELECT count(*)::int FROM oge.generation_jobs g JOIN oge.creative_briefs b ON b.id=g.creative_brief_id WHERE b.brand_id <> g.brand_id) AS gen_brief,
      (SELECT count(*)::int FROM oge.account_registry a JOIN oge.onboarding_runs r ON r.account_id=a.id WHERE r.brand_id <> a.brand_id) AS onb_acct`))).rows[0];
    expect(bad).toEqual({ order_pub: 0, pub_manifest: 0, exp_pub: 0, gen_brief: 0, onb_acct: 0 });
    // snapshots (tenant-wide table: no brand_id): every external id maps to exactly ONE brand's publications
    const snap = (await withScope(pool, T(), c => c.query(`SELECT s.external_id, count(DISTINCT p.brand_id)::int brands FROM oge.post_snapshots s LEFT JOIN oge.publications p ON p.remote_id=s.external_id WHERE s.platform IN ('instagram','youtube') GROUP BY s.external_id`))).rows;
    expect(snap.length).toBe(42); expect(snap.every(r => r.brands === 1)).toBe(true);
    // research snapshots (tenant-wide table, linked by actor run): each brand's rows come from that brand's own runs only
    const rs = (await withScope(pool, T(), c => c.query(`SELECT r.brand_id, count(*)::int n FROM oge.post_snapshots s JOIN oge.actor_runs r ON r.id=s.actor_run_id GROUP BY r.brand_id`))).rows; expect(rs).toHaveLength(5); facts.researchSnapshotsByBrand = rs.length;
    // remote effects: every caption/prompt on a brand's fakes belongs to that brand
    for (const b of w.brands) {
      const marks = (s: string) => PROFILES.filter(p => s.includes(`#${p.slug.split('-')[0]}`)).map(p => p.slug);
      for (const m of b.ig.medias.values()) expect(marks(m.caption)).toEqual([b.profile.slug]);
      for (const v of b.yt.videos.values()) expect(marks(v.snippet.description)).toEqual([b.profile.slug]);
    }
    const gj = (await withScope(pool, T(), c => c.query(`SELECT brand_id, remote_id FROM oge.generation_jobs`))).rows;
    for (const g of gj) { const b = w.brands.find(x => x.brandId === g.brand_id)!; const prompt = fakeGen.jobs.get(g.remote_id)!.prompt; expect(prompt).toContain(b.profile.scene.scene!.location); for (const o of w.brands.filter(x => x !== b)) expect(prompt).not.toContain(o.profile.scene.scene!.location); }
  }, 180_000);

  it('A2 differentiation: briefs/prompts/hooks/plans differ across brands; max cross-brand similarity is below the critic threshold (0.25)', async () => {
    const THRESH = 0.25; const items: { brand: string; kind: string; text: string }[] = [];
    for (const b of w.brands) {
      for (const v of b.profile.variants) items.push({ brand: b.profile.slug, kind: 'creative', text: flatText(draftOf(b, v, 'instagram')) });
      items.push({ brand: b.profile.slug, kind: 'hook', text: b.profile.variants.map(v => v.hook).join(' | ') });
      const br = (await withScope(pool, b.scope, c => c.query(`SELECT hypothesis, target_audience, product_relevance, hook_strategy, retention_strategy, conversion_objective FROM oge.creative_briefs WHERE brand_id=$1 ORDER BY created_at LIMIT 1`, [b.brandId]))).rows[0];
      items.push({ brand: b.profile.slug, kind: 'brief', text: Object.values(br).join(' \n ') });
      const gj = (await withScope(pool, b.scope, c => c.query(`SELECT request->>'prompt' AS prompt FROM oge.generation_jobs`))).rows; for (const g of gj) items.push({ brand: b.profile.slug, kind: 'prompt', text: g.prompt });
    }
    let max = { s: 0, a: '', b: '', kind: '' };
    for (const x of items) for (const y of items) if (x.brand < y.brand && x.kind === y.kind) { const s = similarity(x.text, y.text); if (s > max.s) max = { s, a: x.brand, b: y.brand, kind: x.kind }; }
    facts.differentiation = { thresholdCritic: THRESH, maxCrossBrandSimilarity: max };
    expect(max.s).toBeLessThan(THRESH);
    for (const b of w.brands) for (const k of ctx.critiques[b.brandId] ?? []) { expect(k.pass).toBe(true); expect(k.metrics.max_cross_brand_similarity).toBeLessThan(THRESH); }
    // the same check on a deliberately undifferentiated draft must FAIL (the oracle is able to fail)
    const b0 = w.brands[0]!, b1 = w.brands[1]!; const clone = draftOf(b1, b0.profile.variants[0], 'instagram'); const bad = critique({ ...clone, cta: b0.profile.cta }, { dna: { ...dnaOf(b0), brandId: b1.brandId }, verifiedClaims: [], ownHistory: [], otherBrands: referenceTexts([b0]) });
    expect(bad.findings.map(f => f.code)).toContain('undifferentiated_across_brands');
    // honesty: the fake Apify plants the SAME linen/POV mechanism text for every handle, so research insights are NOT differentiated by construction (documented)
  }, 60_000);

  it('A3 budgets: per-brand allocations never exceeded (reserved + settled <= limit) on every account; over-budget plans are refused before any provider call', async () => {
    const probe = w.brands[PROBE_BRAND]!; const before = fakeGen.jobs.size; const statuses: string[] = [];
    const probeBrief = await existingBrief(probe.scope);
    for (let i = 0; i < 6; i++) { const r = await planGeneration(pool, probe.scope, { adapter: ctx.genAdapter, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: { kind: 'image', prompt: `budget probe ${i} ${crypto.randomUUID()}`, aspectRatio: '9:16', seed: i }, leafAccountId: probe.leafGen, briefId: probeBrief }); statuses.push(`${r.status}`); }
    expect(statuses.filter(s => s === 'PLANNED').length).toBe(3); expect(statuses.filter(s => s === 'WAIT_BUDGET').length).toBe(3);       // limit 40: 10 settled in cycle 1 + 3 x 10 reserved = 40; the 4th..6th are refused
    await until(async () => (await withScope(pool, T(), c => c.query(`SELECT count(*)::int n FROM oge.generation_jobs WHERE status NOT IN ('SUCCEEDED','WAIT_BUDGET')`))).rows[0].n === 0, 60_000);
    const wb = (await withScope(pool, T(), c => c.query(`SELECT remote_id FROM oge.generation_jobs WHERE status='WAIT_BUDGET'`))).rows; expect(wb).toHaveLength(3); expect(wb.every(r => r.remote_id === null)).toBe(true);
    expect(fakeGen.jobs.size).toBe(before + 3);                                  // only the three reserved probes reached the provider; the refused ones never did
    const accounts = (await withScope(pool, T(), c => c.query(`SELECT id, scope_kind, scope_ref, limit_minor::bigint AS lim FROM oge.budget_accounts`))).rows;
    const over: string[] = []; const table: unknown[] = [];
    for (const a of accounts) { const g = (await getAccount(pool, T(), a.id))!; table.push({ kind: a.scope_kind, ref: String(a.scope_ref).slice(0, 8), limit: g.limitMinor, reserved: g.reservedMinor, settled: g.settledMinor }); if (g.reservedMinor + g.settledMinor > g.limitMinor) over.push(`${a.scope_kind}/${a.scope_ref}`); }
    expect(over).toEqual([]); facts.budgets = table;
    for (const b of w.brands) { const g = (await getAccount(pool, b.scope, b.leafGen))!; expect(g.settledMinor).toBeLessThanOrEqual(b.genLimitMinor); }
    // brand budgets are independent: the probe brand's exhaustion did not touch any other leaf
    expect((await getAccount(pool, w.brands[0]!.scope, w.brands[0]!.leafGen))!.settledMinor).toBe(10);
  }, 120_000);

  it('A4 exactly-once external effects: remote post/job counts equal OGE publication/job counts on every fake', async () => {
    const pubs = (await withScope(pool, T(), c => c.query(`SELECT p.brand_id, pm.canonical::jsonb->>'platform' AS platform, count(*)::int n FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id WHERE p.state='PUBLIC_VERIFIED' GROUP BY 1,2`))).rows;
    const exp = (b: BrandWorld, pl: string) => pubs.find(r => r.brand_id === b.brandId && r.platform === pl)?.n ?? 0; const out: unknown[] = [];
    for (const b of w.brands) {
      const igPublishes = b.ig.log.filter(l => l.method === 'POST' && l.path.endsWith('/media_publish')).length; const ytFinal = b.yt.videos.size;
      out.push({ brand: b.profile.slug, ig: b.ig.medias.size, igPublishCalls: igPublishes, yt: ytFinal, expectedIg: exp(b, 'instagram'), expectedYt: exp(b, 'youtube') });
      const extra = b.idx === KILL_BRAND ? 1 : 0;   // the killed worker's post exists remotely exactly once but is not VERIFIED in OGE (R1)
      expect(b.ig.medias.size).toBe(exp(b, 'instagram') + extra); expect(igPublishes).toBe(exp(b, 'instagram') + extra); expect(ytFinal).toBe(exp(b, 'youtube')); expect(b.ig.containers.size).toBe(exp(b, 'instagram') + extra);
      const ob = (await withScope(pool, b.scope, c => c.query(`SELECT state, count(*)::int n FROM oge.outbox GROUP BY state`))).rows; expect(ob.filter(r => r.state === 'VERIFIED')).toEqual([{ state: 'VERIFIED', n: exp(b, 'instagram') + exp(b, 'youtube') }]); expect(ob.filter(r => r.state !== 'VERIFIED')).toEqual(extra ? [{ state: 'IN_FLIGHT', n: 1 }] : []);
    }
    facts.exactlyOnce = out; const withRemote = (await withScope(pool, T(), c => c.query(`SELECT count(remote_id)::int n, count(DISTINCT remote_id)::int d FROM oge.generation_jobs`))).rows[0]; expect(fakeGen.jobs.size).toBe(withRemote.n); expect(withRemote.d).toBe(withRemote.n);
    const gj = (await withScope(pool, T(), c => c.query(`SELECT status, count(*)::int n FROM oge.generation_jobs GROUP BY status ORDER BY 1`))).rows; expect(gj.filter(r => r.status === 'SUCCEEDED')).toEqual([{ status: 'SUCCEEDED', n: 8 }]); expect(gj.filter(r => r.status !== 'SUCCEEDED')).toEqual([{ status: 'WAIT_BUDGET', n: 3 }]);   // 5 cycle-1 + 3 budget-probe jobs that fit; 3 refused
    expect((await withScope(pool, T(), c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE state IN ('FAILED_TERMINAL','DEAD_LETTER','QUARANTINED') AND kind NOT LIKE 'sim_backlog'`))).rows[0].n).toBe(0);
    // each publish job exactly once successful
    const pj = (await withScope(pool, T(), c => c.query(`SELECT idempotency_key, count(*)::int n FROM oge.jobs WHERE kind IN ('publish','publish_crash') GROUP BY 1 HAVING count(*) > 1`))).rows; expect(pj).toEqual([]);
  }, 60_000);

  it('A5 fair progress: no brand starves while one brand has a 400-job backlog; per-brand job latency spread measured', async () => {
    const jobs = (await withScope(pool, T(), c => c.query(`SELECT brand_id, kind, created_at, updated_at, state FROM oge.jobs WHERE brand_id IS NOT NULL`))).rows;
    const backlog = jobs.filter(j => j.kind === 'sim_backlog'); expect(backlog).toHaveLength(400); expect(backlog.every(j => j.state === 'SUCCEEDED')).toBe(true);
    const lastBacklog = Math.max(...backlog.map(j => +j.updated_at)); const firstOnb = (b: BrandWorld) => Math.min(...jobs.filter(j => j.brand_id === b.brandId && j.kind === 'sim_onboard').map(j => +j.updated_at));
    const remainingWhenServed = w.brands.filter(b => b.idx !== BACKLOG_BRAND).map(b => backlog.filter(j => +j.updated_at > firstOnb(b)).length);
    facts.fairness = { backlog: 400, backlogRemainingWhenEachOtherBrandFirstServed: remainingWhenServed, backlogDrainMs: lastBacklog - Math.min(...backlog.map(j => +j.created_at)) };
    expect(remainingWhenServed.every(n => n > 200)).toBe(true);                         // the other brands were served while most of the backlog was still queued
    const lat = (b: BrandWorld) => jobs.filter(j => j.brand_id === b.brandId && j.kind.startsWith('sim_') && j.kind !== 'sim_backlog').map(j => +j.updated_at - +j.created_at).sort((a, b2) => a - b2);
    const p95 = w.brands.map(b => { const l = lat(b); return l[Math.floor(l.length * 0.95)] ?? 0; }); facts.fairnessP95ByBrandMs = p95;
    expect(Math.max(...p95)).toBeLessThan(120_000);
  });

  // -------------------------------------------------------------------------------- recovery (cycle 1 injections + the stop, cycle 2)
  it('R1 recovery: killed worker (SIGKILL after the effect), provider 429, ambiguous publish — each resolved with exactly one remote effect and no human re-post', async () => {
    const kb = w.brands[KILL_BRAND]!; const ambig = w.brands[AMBIG_BRAND]!;
    const crashed = (await withScope(pool, kb.scope, c => c.query(`SELECT j.state, j.attempts, j.last_error, p.state AS pub_state, p.remote_id FROM oge.jobs j JOIN oge.publications p ON p.id=(j.payload->>'publicationId')::uuid WHERE j.kind='publish_crash'`))).rows[0];
    // FINDING (documented): after SIGKILL between the IG media_publish effect and its ack, lease recovery correctly parks the job as UNKNOWN_REMOTE (no re-dispatch, no duplicate post),
    // but reconcile cannot resolve it: InstagramReelsAdapter.readbackByContainer returns found:false for a PUBLISHED container (integrations/instagram/reels.ts readback) -> operator reconciliation needed.
    expect(crashed.state).toBe('UNKNOWN_REMOTE'); expect(crashed.attempts).toBe(1); expect(crashed.pub_state).toBe('IN_FLIGHT'); expect(kb.ig.medias.size).toBe(
      (await withScope(pool, kb.scope, c => c.query(`SELECT count(*)::int n FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'platform'='instagram'`))).rows[0].n);   // one remote post per OGE publication, even for the killed one
    const att = (await withScope(pool, kb.scope, c => c.query(`SELECT outcome FROM oge.job_attempts a JOIN oge.jobs j ON j.id=a.job_id WHERE j.kind='publish_crash'`))).rows; expect(att.map(a => a.outcome)).toContain('LEASE_EXPIRED');
    facts.killedWorkerAfterEffect = { jobState: crashed.state, publicationState: crashed.pub_state, remotePosts: 1, autoResolved: false };
    const amb = (await withScope(pool, ambig.scope, c => c.query(`SELECT j.state, j.attempts FROM oge.jobs j WHERE j.kind='publish' AND j.state='SUCCEEDED' ORDER BY j.created_at`))).rows; expect(amb.every(a => a.attempts === 1)).toBe(true);
    const ambAttempts = (await withScope(pool, ambig.scope, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='publish' AND (last_error LIKE 'publish outcome unknown%' OR result::text LIKE '%UNKNOWN_REMOTE%')`))).rows[0].n; facts.ambiguousPublishes = ambAttempts;
    expect(facts.ambiguousPublishFired).toBe(true); void ambAttempts;   // lost response after the effect was injected; resolved inside publish() by container+caption lookup (no second post)
    expect(ambig.ig.log.filter(l => l.path.endsWith('/media_publish')).length).toBe(ambig.ig.medias.size);      // no second publish after the lost response
    expect(facts.generation).toMatchObject({ rateLimited: expect.any(Number) }); expect((facts.generation as { rateLimited: number }).rateLimited).toBeGreaterThanOrEqual(3);
  });

  it('R2 emergency stop of ONE brand halts only that brand: its next-cycle work, generation submit and publish stay put; the other four finish the next cycle', async () => {
    const sb = w.brands[STOP_BRAND]!; const others = w.brands.filter(b => b !== sb);
    const before = { ig: sb.ig.log.length, yt: sb.yt.log.length, gen: fakeGen.jobs.size, genPosts: fakeGen.log.filter(l => l.startsWith('POST /v1/generations')).length };
    await requestStop(pool, T(), 'brand', sb.brandId, 'e2e: simulated incident on one brand', 'operator');
    // a generation job already PLANNED for the stopped brand must not be submitted (generation_tick runs for every brand)
    const sbBrief = await existingBrief(sb.scope);
    const planned = await planGeneration(pool, sb.scope, { adapter: ctx.genAdapter, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: { kind: 'image', prompt: `stopped brand request ${crypto.randomUUID()}`, aspectRatio: '9:16', seed: 3 }, leafAccountId: sb.leafGen, briefId: sbBrief });
    expect(planned.status).toBe('PLANNED');
    // next-cycle plan jobs for ALL brands (incl. the stopped one); other brands also get their cycle-2 generation job
    const planIds: Record<string, string> = {};
    for (const b of w.brands) planIds[b.brandId] = (await enq(b, 'sim_plan', { cycle: 2, planDay: { y: 2026, m: 11, d: 29 } }, `plan:c2:${b.brandId}`)).job.id;
    const genIds = await Promise.all(others.map(async b => (await enq(b, 'sim_gen_plan', { cycle: 2 }, `gen:c2:${b.brandId}`)).job.id));
    await timed('next-cycle-plan', async () => { await waitJobs([...others.map(b => planIds[b.brandId]!), ...genIds], 120_000); });
    await new Promise(r => setTimeout(r, 4000));                                          // give the runners several cycles in which the stopped brand's job COULD have run
    const sj = (await jobRows([planIds[sb.brandId]!]))[0]!; expect(sj.state).toBe('QUEUED'); expect(sj.attempts).toBe(0);
    const g = (await withScope(pool, sb.scope, c => c.query(`SELECT status, error, remote_id FROM oge.generation_jobs WHERE id=$1`, [planned.jobId]))).rows[0]; expect(g.remote_id).toBeNull(); expect(['PLANNED']).toContain(g.status);
    expect({ ig: sb.ig.log.length, yt: sb.yt.log.length }).toEqual({ ig: before.ig, yt: before.yt });
    const probeJob = (await withScope(pool, w.brands[PROBE_BRAND]!.scope, c => c.query(`SELECT status FROM oge.generation_jobs ORDER BY created_at DESC LIMIT 1`))).rows[0]; expect(probeJob.status).toBe('WAIT_BUDGET');   // brand 5's budget is exhausted: refused, never sent
    const submitting = others.length - 1;
    expect(fakeGen.log.filter(l => l.startsWith('POST /v1/generations')).length - before.genPosts).toBe(submitting);   // exactly the three non-stopped, non-exhausted brands' cycle-2 submissions
    expect(fakeGen.jobs.size - before.gen).toBe(submitting);
    for (const b of others) { const r = (await jobRows([planIds[b.brandId]!]))[0]!; expect(r.state).toBe('SUCCEEDED'); }
    const stopped = (await withScope(pool, T(), c => c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action='stop.request' AND brand_id IS NULL OR action='stop.request'`))).rows[0].n; expect(stopped).toBeGreaterThanOrEqual(1);
    // a publish for the stopped brand is refused by the gate too (preflight stopped:brand) — the Runner never even claims it
    const rel = await enq(sb, 'publish', { publicationId: crypto.randomUUID(), manifestId: crypto.randomUUID(), approvalId: crypto.randomUUID() }, `stopped-publish:${sb.brandId}`, { autonomyClass: 'A2' });
    await new Promise(r => setTimeout(r, 1500)); expect((await jobRows([rel.job.id]))[0]!.state).toBe('QUEUED');
  }, 240_000);

  it('G next-cycle planning used MEASURED outcomes only (DB-derived), cites experiment + snapshot + insight evidence, and respects each brand local time (DST-aware)', async () => {
    const plans = (await withScope(pool, T(), c => c.query(`SELECT brand_id, detail FROM oge.audit_events WHERE action='plan.next_cycle'`))).rows;
    expect(plans).toHaveLength(4);
    for (const row of plans) {
      const b = w.brands.find(x => x.brandId === row.brand_id)!; const p = row.detail; const exp = (await withScope(pool, b.scope, c => c.query(`SELECT id, status, decision, result FROM oge.experiments WHERE brand_id=$1`, [b.brandId]))).rows[0];
      // the plan's numbers equal an independent re-measurement from the DB, and the job payload carried no measurement
      const [again] = await evaluateExperiment(pool, b.scope, exp.id); expect(p.decision).toBe(again!.decision); expect(p.relative).toBe(again!.relative); expect(p.unitsPerArm).toEqual(again!.unitsPerArm);
      const job = (await withScope(pool, b.scope, c => c.query(`SELECT payload FROM oge.jobs WHERE kind='sim_plan'`))).rows[0]; expect(Object.keys(job.payload).sort()).toEqual(['cycle', 'planDay']);
      const refs = (await withScope(pool, b.scope, c => c.query(`SELECT evidence_refs, hypothesis FROM oge.creative_briefs WHERE id=$1`, [p.briefId]))).rows[0];
      expect(refs.evidence_refs.map((e: { kind: string }) => e.kind).sort()).toEqual(['experiment', 'post_snapshot', 'research_insight']);
      const snapOk = (await withScope(pool, T(), c => c.query(`SELECT 1 FROM oge.post_snapshots WHERE id::text=$1`, [p.snapshotRef]))).rowCount; expect(snapOk).toBe(1);
      expect(refs.evidence_refs.find((e: { kind: string }) => e.kind === 'experiment').ref).toBe(exp.id); expect(refs.hypothesis).toContain(again!.decision);
      const lessons = await activeLessons(pool, b.scope); expect(p.lessonId).toBeTruthy(); if (b.idx !== 1) expect(lessons.map(l => l.id)).toContain(p.lessonId); expect(p.lessonStatus).toBe(b.idx === 0 ? 'established' : b.idx === 1 ? 'refuted' : 'hypothesis');
      // the chosen family follows the measured result: better -> treatment; worse -> control
      if (b.idx === 0) expect(p.family).toBe(b.profile.variants[1].family); if (b.idx === 1) expect(p.family).toBe(b.profile.variants[0].family);
      // DST-aware due time in the brand's own zone
      const wall = resolveLocal({ y: 2026, m: 11, d: 29, hh: b.profile.scheduleWall.hh, mm: b.profile.scheduleWall.mm }, b.profile.brandTz, { gap: 'shift_forward', fold: 'earlier' }); expect(wall.ok && wall.iso).toBe(p.dueUtc);
      expect(p.kpi30d.grossRevenueMinor).toBe(String(7 * b.profile.product.priceMinor));   // measured from the webhook-ingested orders, not supplied
      await humanApproveBrief(op, T(), p.briefId, 'operator');
    }
    // the plan builder cannot be fed numbers: tampering with the inputs it reads (a fabricated, unattested prompt run with inflated scores) changes nothing; fabricated lessons are refused
    expect(new Set(plans.map(r => r.detail.family)).size).toBeGreaterThanOrEqual(2);
    // KNOWN GAP probe (recorded, not asserted as desired): an `experiment` evidence ref is not resolved by brief_guard
    const probeBrand = w.brands[0]!; const fake = await withScope(pool, probeBrand.scope, c => c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
      VALUES ($1,$2,$3,'Gap probe: cites an experiment id that does not exist anywhere','[{"kind":"experiment","ref":"00000000-0000-4000-8000-000000000000"}]','probe audience','probe relevance',$4,'probe hook','probe retention','probe objective','{instagram}','sim-gap-probe') RETURNING id`, [w.tenantId, probeBrand.brandId, probeBrand.productId, [probeBrand.profile.market]]).then(r => r.rowCount, e => String(e.message)));
    facts.experimentRefUnvalidated = fake === 1;
  }, 120_000);
});

