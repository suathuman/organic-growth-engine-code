/**
 * FINAL FIVE-BRAND AUTONOMOUS OPERATIONAL ACCEPTANCE (2026-11-29). ONE tenant, FIVE unrelated brands, 20 social accounts (facebook/instagram/tiktok/youtube each).
 * The test body does SETUP, simulates EXTERNAL principals (operator, Guardian signer, evidence reviewer, release approver, providers, customers, Shopify) and ASSERTS.
 * Everything else — discovery, research, brief drafting, critic, generation, editing, QA request, release, publish, reconcile, analytics, community triage/reply/hide,
 * link routing, attribution, learning, planning — runs through buildRuntime() + Runner from schedules and enqueued jobs only.
 * Findings are recorded in docs/acceptance/autonomous-acceptance-2026-11-29.md; an assertion that fails because of a product gap is NOT softened.
 */
import { EXPLORE_DRAFTS } from '../../engines/planning/next-cycle.js';
import { asOperator } from '../helpers/db.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { withScope } from '../../infrastructure/database/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { listQuarantineReviews, resolveQuarantinedPublication } from '../../engines/publishing-engine/quarantine.js';
import { Runner } from '../../apps/worker/runner.js';
import { buildRuntime, type Runtime } from '../../apps/worker/launch/registry.js';
import { registerWebhookRoutes } from '../../apps/api/webhooks.js';
import { requestStop } from '../../guardian/emergency-stop/stop.js';
import { getAccount } from '../../guardian/budgets/ledger.js';
import { startAuthorization } from '../../engines/account-manager/oauth-service.js';
import { similarity } from '../../engines/creative-intelligence/creative-critic.js';
import { startPrincipals, until as untilRaw, jobCounts, type Principals } from '../helpers/runtime-world.js';
import { makeStore, orderBody, secretFor, signedHeaders } from '../helpers/commerce.js';
import { CODE_DIR } from '../../infrastructure/database/config.js';
import { BRANDS, PLATS, PROVIDER, conversation, type Plat } from '../fixtures/acceptance-brands.js';
import { buildAcceptanceWorld, activateAccounts, runtimeDepsFor, type AccWorld, type AccBrand } from '../fixtures/acceptance-world.js';

const progress = (m: string) => { try { fs.appendFileSync(path.join(EVIDENCE, 'progress.log'), `${new Date().toISOString()} ${m}\n`); } catch { /* */ } };
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const EVIDENCE = path.join(CODE_DIR, 'evidence/runs/2026-11-29-acceptance'); fs.mkdirSync(EVIDENCE, { recursive: true });
let w: AccWorld; let rt: Runtime; let runner: Runner; let run: Promise<void>; let pr: Principals; let offsetMs = 0; let app: ReturnType<typeof Fastify>;
const facts: Record<string, unknown> = {}; const timings: Record<string, number> = {}; const groups: Record<string, 'PASS' | 'FAIL'> = {};
const T = () => w.T;
const q = <R = any>(sql: string, p: unknown[] = []) => withScope(w.pool, T(), c => c.query(sql, p)).then(r => r.rows as R[]);
const qb = <R = any>(b: AccBrand, sql: string, p: unknown[] = []) => withScope(w.pool, b.scope, c => c.query(sql, p)).then(r => r.rows as R[]);
const until = (cond: () => Promise<boolean>, ms = 90_000, d?: () => Promise<unknown>) => { let last = 0; return untilRaw(async () => { if (Date.now() - last > 20_000) { last = Date.now(); progress(JSON.stringify(await (d ?? diag)().catch(e => String(e))).slice(0, 1800)); } return cond(); }, ms, d); };
const diag = async () => ({ jobs: await jobCounts(w.pool, w.tenantId), principals: pr.stats });
const timed = async <R,>(name: string, fn: () => Promise<R>) => { const t = Date.now(); try { return await fn(); } finally { timings[name] = Date.now() - t; console.log(`[acceptance] ${name}: ${((Date.now() - t) / 1000).toFixed(1)} s`); } };
const pubs = (b: AccBrand, plat: Plat) => qb(b, `SELECT p.id, p.state, p.remote_id, p.verified_at, m.canonical::jsonb AS man FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'platform'=$1 ORDER BY p.created_at`, [plat]);
const startRunner = async (workerId: string) => { rt = await buildRuntime(w.pool, runtimeDepsFor(w, { analyticsClock: () => new Date(Date.now() + offsetMs), workerId, runner: { pollMs: 80, concurrency: 6, leaseMs: 4000 } })); const r = new Runner(w.pool, rt.runnerOptions); return { r, p: r.run() }; };

/** SIMULATED human operator (listed as simulated in the report): after R5 a standing loop resolves quarantined publications through the oge_operator role, WITH observed evidence taken from the (fake) live page. Never used for anything else. */
let opLoop: { stop(): Promise<void> } | null = null; let operatorResolved = 0;
const startQuarantineOperator = () => { let stop = false; const done = (async () => { while (!stop) {
  try { for (const r of await listQuarantineReviews(w.op, w.T, 50)) {
    const b = w.brands.find(x => x.brandId === r.brandId)!; const live = r.platform === 'facebook' ? fbOf(b).videos.get(r.remoteId ?? '') : undefined; if (live?.phase !== 'published' || live.ai !== 'true') continue;
    await resolveQuarantinedPublication(w.op, w.T, { publicationId: r.publicationId, decision: 'confirm', operator: 'acceptance-operator', evidence: { note: `Operator opened live reel ${r.remoteId}: AI label present (simulated human).`, observed: { accountExternalId: r.accountExternalId, visibility: r.manifestVisibility, labels: r.manifestDisclosures } } }).then(() => { operatorResolved++; }, () => undefined); } } catch { /* retry next sweep */ }
  await new Promise(r => setTimeout(r, 1000)); } })(); opLoop = { stop: async () => { stop = true; await done; } }; };

beforeAll(async () => {
  w = await timed('world+oauth', () => buildAcceptanceWorld()); facts.internalDiskFreeGiBAtStart = +(fs.statfsSync('/').bavail * fs.statfsSync('/').bsize / 1024 ** 3).toFixed(2);
  pr = startPrincipals(w.pool, w.principalsSetup as never);
  app = Fastify(); await registerWebhookRoutes(app, w.pool, { secretFor, now: () => new Date() }); await app.ready();
  // planner paused until research settles: R1's choreography (Guardian consulted first while the operator is paused) needs the first drafts AFTER
  // research. Running it unpaused (evidence g3close-1/-2) breaks that choreography, not the product; the stale-insight race itself is covered by
  // tests/integration/planner-stale-drafts.test.ts + the G3 allowance unit test, and FINAL measures that no stale draft is left open.
  w.policy.maxBriefsPerTick = 0;
  const s = await startRunner('acc-w1'); runner = s.r; run = s.p;
}, 300_000);
afterAll(async () => {
  await opLoop?.stop(); runner?.stop(); await run; await pr?.stop(); await app?.close();
  const out = { stamp: STAMP, groups, findings, timingsMs: timings, facts, counts: w ? { brands: 5, accounts: 20, llm: w.llm.stats && { brief: w.llm.stats.brief, judge: w.llm.stats.judge, reply: w.llm.stats.reply } } : null, note: 'LOCAL orchestration over provider fakes; NOT provider capacity, NOT live' };
  fs.writeFileSync(path.join(EVIDENCE, `${STAMP}-acceptance.json`), JSON.stringify(out, null, 1));
  // committed evidence (acceptance.json) is never rewritten by a run: every run leaves only its own dated file
  await w?.close();
}, 120_000);

describe('S0 five brands, one tenant, 20 accounts, OAuth + Guardian-attested ownership', () => {
  it('every brand connected 4 provider identities through the OAuth callback; ownership evidence is attested by the Guardian key', async () => {
    expect(w.brands).toHaveLength(5); expect(new Set(BRANDS.map(b => b.currency)).size).toBe(5); expect(new Set(BRANDS.map(b => b.brandTz)).size).toBe(5); expect(new Set(BRANDS.map(b => b.category)).size).toBe(5);
    expect(new Set(BRANDS.map(b => b.market)).size).toBe(5);
    const accts = await q(`SELECT brand_id, platform, provider_subject_id, status, token_ref, ownership_verified_at, ownership_evidence_id FROM oge.account_registry WHERE platform = ANY($1::text[])`, [PLATS]);
    for (const b of w.brands) for (const plat of PLATS) {
      const a = accts.find(x => x.brand_id === b.brandId && x.provider_subject_id === b.accounts[plat].subject)!; expect(a, `${b.p.slug}/${plat}`).toBeDefined();
      expect(a.status).toBe('OAUTH_CONNECTED'); expect(a.token_ref).toMatch(/^keychain:oge\/oauth\//); expect(a.ownership_verified_at).not.toBeNull();
      const ev = (await qb(b, `SELECT kind, verdict, verified_by, attestation FROM oge.evidence_records WHERE id=$1`, [a.ownership_evidence_id]))[0]; expect(ev).toMatchObject({ kind: 'owner', verdict: 'PASS', verified_by: 'guardian-signer' }); expect(ev.attestation).toBeTruthy();
    }
    expect(new Set(w.brands.flatMap(b => PLATS.map(p => b.accounts[p].subject))).size).toBe(20);       // 20 distinct provider identities, no sharing between brands
    facts.accounts = { total: 20, extraRegisteredByOAuth: w.brands.map(b => b.extraAccounts) };
  });
  it('account_discovery runs through the Runner for every brand and finds the connected accounts', async () => {
    const ids: string[] = []; for (const b of w.brands) ids.push((await enqueue(w.pool, b.scope, { kind: 'account_discovery', operation: 'account.discovery', logicalId: `acc-discovery:${b.brandId}`, revision: 1, payload: {}, autonomyClass: 'A1' })).job.id);
    await until(async () => (await q(`SELECT count(*)::int n FROM oge.jobs WHERE id = ANY($1::uuid[]) AND state='SUCCEEDED'`, [ids]))[0].n === 5, 60_000, diag);
    const res = await q(`SELECT brand_id, result FROM oge.jobs WHERE id = ANY($1::uuid[])`, [ids]); facts.discovery = res.map(r => r.result);
    for (const r of res) expect(r.result.connections).toBe(4);
  });
  it('profile steps are human work: operator bridge activates 10 accounts now (instagram + youtube; tiktok and facebook are activated in their own rounds) (capability + scope = operator-seeded SIMULATION, listed as a gap)', async () => {
    // tiktok (round 4: direct posting is denied by policy) and facebook (round 5: AI label unreadable, human check) are activated LAST: a platform that never yields a measurement starves the planner's rotation
    for (const b of w.brands) await activateAccounts(w, b, { only: ['instagram', 'youtube'], aiLabel: b.idx === 3 ? { youtube: 'false' } : {} });
    expect((await q(`SELECT count(*)::int n FROM oge.account_registry WHERE status='ACTIVE'`))[0].n).toBe(10);
  });
});


// ================================================================================================ rounds
const HOUR_MS = 3_600_000;
const ORDER = ['S0', 'R1', 'R2', 'R3', 'R4', 'R5', 'C', 'O', 'L', 'X']; const upTo = (r: string) => ORDER.indexOf(r) <= ORDER.indexOf(process.env.ACC_UPTO ?? 'X');
const igOf = (b: AccBrand) => w.fakes.ig.get(b.accounts.instagram.subject)!; const ytOf = (b: AccBrand) => w.fakes.yt.get(b.accounts.youtube.subject)!; const fbOf = (b: AccBrand) => w.fakes.fb.get(b.accounts.facebook.subject)!;
const verifiedOn = async (b: AccBrand, plat: Plat) => (await pubs(b, plat)).filter(p => p.state === 'PUBLIC_VERIFIED');
const snapshotted = async (b: AccBrand, plat: Plat) => (await qb(b, `SELECT count(DISTINCT s.external_id)::int n FROM oge.post_snapshots s JOIN oge.publications p ON p.remote_id=s.external_id JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'platform'=$1 AND s.metric='views' AND s.value IS NOT NULL`, [plat]))[0].n as number;
const roundDone = (plat: Plat, brands: AccBrand[] = w.brands) => async () => { for (const b of brands) if ((await verifiedOn(b, plat)).length < 1 || (await snapshotted(b, plat)) < 1) return false; return true; };
const failedJobs = () => q(`SELECT kind, state, last_error, count(*)::int n FROM oge.jobs WHERE state IN ('FAILED_TERMINAL','DEAD_LETTER','QUARANTINED') GROUP BY 1,2,3`);
const roundDiag = async () => ({ ...(await diag()), failed: await failedJobs(), pubs: await q(`SELECT m.canonical::jsonb->>'platform' AS plat, p.state, count(*)::int n FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id GROUP BY 1,2`) });
const ledger = (b: AccBrand) => qb(b, `SELECT action, count(*)::int n FROM oge.audit_events WHERE action LIKE 'production.%' GROUP BY 1`).then(r => Object.fromEntries(r.map(x => [x.action, x.n])));
const pass = (g: string) => { groups[g] = 'PASS'; };

describe.skipIf(!upTo('R1'))('R1 instagram: research → brief → critic → approval → generation → edit/QC → QA → release → publish → reconcile → snapshot (+429, ambiguous write, worker restart)', () => {
  it('all five brands publish exactly once on instagram through the autonomous chain, surviving a worker kill, a 429 and an ambiguous remote write', async () => {
    offsetMs = 1.25 * HOUR_MS; w.editor.delayMs = 900;
    igOf(w.brands[0]!).faults.errorNext = { n: 2, status: 429, error: { code: 4, message: 'Application request limit reached' }, headers: { 'retry-after': '1' } };      // brand 1: provider rate limit during publish
    igOf(w.brands[2]!).faults.publishMode = 'timeout_after_effect';                                                                                                          // brand 3: the post EXISTS remotely but the response is lost (ambiguous write)
    // research runs in stages (account → hashtags/keywords): stage 2 SUPERSEDES the insights stage 1 produced. A brief drafted from a stage-1 insight can then never be approved
    // (humanApproveBrief: "research_insight … is not active/unexpired") yet still counts as an open brief. Observed in a run where the planner drafted between the stages → FINDING.
    await until(async () => { const r = (await q(`SELECT count(*) FILTER (WHERE state IN ('PLANNED','RUNNING','FETCHED'))::int o, count(*)::int t FROM oge.research_jobs`))[0]; const ins = await q(`SELECT brand_id, count(*)::int n FROM oge.research_insights WHERE status='active' GROUP BY 1`);
      return r.t >= 5 && r.o === 0 && ins.length === 5; }, 180_000, roundDiag);
    await new Promise(r => setTimeout(r, 4000)); facts.researchSettled = await q(`SELECT kind, state, count(*)::int n FROM oge.jobs WHERE kind LIKE 'research_%' GROUP BY 1,2 ORDER BY 1,2`);
    w.policy.maxBriefsPerTick = 10;
    pr.paused.operator = true; w.policy.perBrandMaxBriefsPerDay = 1;                                                                                                        // the human operator is slow: the Guardian is consulted first on every draft brief
    await until(async () => (await q(`SELECT count(*)::int n FROM oge.audit_events WHERE action='production.brief_decision'`))[0].n >= 5, 180_000, roundDiag);
    facts.guardianBriefDecisions = (await q(`SELECT detail FROM oge.audit_events WHERE action='production.brief_decision' ORDER BY id LIMIT 5`)).map(r => r.detail); pr.paused.operator = false;
    await until(async () => w.editor.inFlight >= 1, 180_000, roundDiag);                                                                                                     // a heavy job is running → the worker dies (SIGKILL-like) mid-cycle
    w.editor.hang = true; runner.kill(); await run; const killedAt = Date.now(); w.editor.hang = false; w.editor.delayMs = 50;
    const s2 = await startRunner('acc-w2'); runner = s2.r; run = s2.p;
    await timed('R1', () => until(roundDone('instagram'), 360_000, roundDiag)); facts.workerRestartRecoveredMs = Date.now() - killedAt;
    // exactly-once remote effects on every fake (per account) and routing to THE account
    for (const b of w.brands) {
      const ps = await pubs(b, 'instagram'); expect(ps, b.p.slug).toHaveLength(1); expect(ps[0]!.state).toBe('PUBLIC_VERIFIED');
      expect(ps[0]!.man.accountExternalId).toBe(b.accounts.instagram.subject); expect(ps[0]!.man.accountId).toBe(b.accounts.instagram.id); expect(ps[0]!.man.timezone).toBe(b.p.brandTz); expect(ps[0]!.man.marketId).toBe(b.p.market);
      expect(ps[0]!.man.disclosures).toEqual({ own_brand: true, paid_partnership: false, synthetic: true });
      expect(igOf(b).medias.size, `${b.p.slug} remote effects`).toBe(1);
      const led = await ledger(b); expect(led).toMatchObject({ 'production.prompt_compiled': 1, 'production.generation_planned': 1, 'production.edit_assembled': 1, 'production.qa_requested': 1, 'production.release_requested': 1, 'production.release_scheduled': 1 });
    }
    expect((await q(`SELECT count(*)::int n FROM oge.job_attempts WHERE outcome='LEASE_EXPIRED'`))[0].n).toBeGreaterThanOrEqual(1);                                           // the dead worker's attempt was recovered, not lost
    const gens = await q(`SELECT brand_id, count(*)::int n FROM oge.generation_jobs WHERE creative_brief_id IS NOT NULL GROUP BY 1`); expect(gens.every(g => g.n === 1)).toBe(true);
    const ob = await q(`SELECT brand_id, count(*)::int n, count(DISTINCT logical_effect_key)::int u FROM oge.outbox WHERE operation LIKE 'publish%' OR provider IN ('meta','google','tiktok') GROUP BY 1`); expect(ob.every(o => o.n === o.u)).toBe(true);
    // the ambiguous write was resolved by readback, not by a second effect
    const b3 = w.brands[2]!; expect((await qb(b3, `SELECT state FROM oge.outbox WHERE provider='meta'`)).map(r => r.state)).toEqual(['VERIFIED']);
    igOf(b3).faults.publishMode = 'ok';                                                                                                                       // the adversity was ONE ambiguous write; with G1 the brand now publishes more posts, and an Instagram container that is PUBLISHED without a media id is (by design) never auto-resolved
    facts.r1 = { ig429Attempts: (await qb(w.brands[0]!, `SELECT attempts FROM oge.jobs WHERE kind='publish'`)).map(r => r.attempts), ambiguousJob: await qb(b3, `SELECT state, attempts, result FROM oge.jobs WHERE kind='publish'`) };
    pass('R1_autonomous_chain_ig_exactly_once'); pass('adversity_429_ambiguous_write_worker_restart');
  }, 480_000);

  it('analytics_collect writes FIXED-AGE snapshots (1h/24h/48h) with provider definitions; null stays null; the analytics clock (only) is advanced', async () => {
    const ages = async (h: number) => { offsetMs = (h + 0.25) * HOUR_MS; await until(async () => (await q(`SELECT count(DISTINCT external_id)::int n FROM oge.post_snapshots WHERE metric_definition LIKE $1`, [`instagram:%@age=${h}h`]))[0].n === 5, 60_000, roundDiag); };
    for (const h of [24, 48]) await ages(h);                       // 1h was collected during the round; the clock now stays at 48.25 h so later publications get their 48 h snapshot at once (the planner decides on 48 h views)
    const rows = await q(`SELECT s.metric, s.value::float8 v, s.null_reason, s.metric_definition d, s.external_id FROM oge.post_snapshots s WHERE s.metric_definition LIKE 'instagram:%@age=48h'`);
    expect(rows.filter(r => r.metric === 'views')).toHaveLength(5); const aw = rows.filter(r => r.metric === 'avg_watch_ms'); expect(aw).toHaveLength(5); expect(aw.every(r => r.v === null && r.null_reason === 'not_exposed')).toBe(true);   // null ≠ 0
    const remote = new Set((await q(`SELECT remote_id FROM oge.publications WHERE state='PUBLIC_VERIFIED'`)).map(r => r.remote_id)); expect(rows.every(r => remote.has(r.external_id))).toBe(true);
    for (const b of w.brands) expect((await qb(b, `SELECT count(DISTINCT metric_definition)::int n FROM oge.post_snapshots WHERE metric_definition LIKE 'instagram:%'`))[0].n).toBeGreaterThanOrEqual(3);   // 1h, 24h, 48h
    pass('analytics_fixed_age_snapshots');
  }, 120_000);

  it('research + brief + critic + approvals: evidence-backed, differentiated across brands, budgets inside limits, Guardian declined, operator approved', async () => {
    for (const b of w.brands) {
      const ins = await qb(b, `SELECT id::text, evidence_refs FROM oge.research_insights WHERE status='active'`); expect(ins.length, `${b.p.slug} insights`).toBeGreaterThan(0);
      const inv = new Set((await qb(b, `SELECT external_id FROM oge.research_inventory`)).map(r => r.external_id));
      const brief = (await qb(b, `SELECT id::text, status, created_by, evidence_refs, platforms, geo_markets FROM oge.creative_briefs b WHERE NOT EXISTS (SELECT 1 FROM oge.audit_events a WHERE a.action='brief.retired_stale_insight' AND a.object_id=b.id::text) ORDER BY created_at`))[0]!;   // G3: drafts retired for a superseded insight are by design
      expect(brief.created_by).toBe('llm:brief_draft'); expect(['approved', 'produced']).toContain(brief.status); expect(brief.platforms).toEqual(['instagram']); expect(brief.geo_markets).toEqual([b.p.market]);
      expect(brief.evidence_refs.some((e: { kind: string; ref: string }) => e.kind === 'research_insight' && ins.some(i => i.id === e.ref))).toBe(true);          // cites a DB insight of THIS brand
      const dec = await qb(b, `SELECT detail FROM oge.audit_events WHERE action='production.brief_decision' AND object_id=$1`, [brief.id]); expect(dec.length).toBe(1); expect(dec[0]!.detail.approved).toBe(false);   // the Guardian does not auto-approve without human history
      const acct = (await getAccount(w.pool, b.scope, b.leafApify))!; expect(acct.reservedMinor).toBe(0); expect(acct.settledMinor).toBeGreaterThan(0); expect(acct.settledMinor + acct.reservedMinor).toBeLessThanOrEqual(acct.limitMinor);
      void inv;
    }
    const drafts = await q(`SELECT brand_id, detail->>'text' AS t FROM oge.audit_events WHERE action='creative.draft'`); expect(drafts.length).toBeGreaterThanOrEqual(5); expect(drafts.every(d => typeof d.t === 'string' && d.t.length > 80), 'creative.draft rows carry the draft text').toBe(true);
    let max = 0; for (const x of drafts) for (const y of drafts) if (x.brand_id < y.brand_id) max = Math.max(max, similarity(x.t, y.t)); facts.maxCrossBrandDraftSimilarity = +max.toFixed(3); expect(max).toBeLessThan(0.25);
    expect(w.llm.stats.judge).toBeGreaterThan(0); expect(w.llm.stats.brief).toBeGreaterThanOrEqual(5);
    pass('research_brief_critic_judge_approval_differentiation'); pass('budgets_research_llm');
  });
});

describe.skipIf(!upTo('R2'))('R2 youtube: provider 5xx outage → circuit breaker, revoked token (that account only), unsupported AI label, emergency stop of one brand', () => {
  it('four independent adversities in ONE round: each stays inside its own scope and every publication that happens happens exactly once', async () => {
    const [b0, b1, b2, b3, b4] = w.brands as [AccBrand, AccBrand, AccBrand, AccBrand, AccBrand];
    const stop = await requestStop(w.pool, w.T, 'brand', b4.brandId, 'acceptance: emergency stop of one brand', 'acceptance-operator'); const stoppedAt = new Date();
    pr.paused.approver = true; w.policy.perBrandMaxBriefsPerDay = 2;
    const ytPubs = async () => (await q(`SELECT count(*)::int n FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'platform'='youtube'`))[0].n as number;
    await until(async () => (await ytPubs()) >= 3, 360_000, roundDiag);                                                                                           // three releases wait for the release approver: brand 4's youtube is EXCLUDED by the planner (G1: its capability cannot carry the AI label) and brand 5 is stopped
    // (a) the provider revokes brand 2's grant (user removed the app): refresh now fails with invalid_grant → RECONNECT for THAT account only
    const user = b1.user.youtube; for (const r of w.h.fake.refresh.values()) if (r.user === user && r.prov === 'google') r.revoked = true; for (const a of w.h.fake.access.values()) if (a.user === user && a.prov === 'google') a.revoked = true;
    const acct = (b: AccBrand, plat: Plat) => qb(b, `SELECT status, permission_epoch FROM oge.account_registry WHERE id=$1`, [b.accounts[plat].id]).then(r => r[0]!);
    await until(async () => (await acct(b1, 'youtube')).status === 'RECONNECT', 90_000, roundDiag); expect((await acct(b1, 'youtube')).permission_epoch).toBe(2);
    expect((await qb(b1, `SELECT status FROM oge.oauth_connections WHERE id=$1`, [b1.accounts.youtube.connectionId])).map(r => r.status)).toEqual(['reconnect_required']);
    for (const b of w.brands.filter(x => x !== b1)) expect((await acct(b, 'youtube')).status, b.p.key).toBe('ACTIVE');                                         // only that account
    expect((await acct(b1, 'instagram')).status).toBe('ACTIVE');                                                                                                // the same brand's other accounts keep working
    // (b) brand 1's YouTube fake has a 5xx outage: the PROVIDER circuit ('google') opens — tenant-wide, by design — and closes again when the outage ends
    const yt0 = ytOf(b0); yt0.faults.startError = { status: 503, reason: 'backendError', n: 8 };
    pr.paused.approver = false;
    await timed('R2', () => until(roundDone('youtube', [b0, b2]), 420_000, roundDiag));
    const opens = await q(`SELECT object_id, count(*)::int n FROM oge.audit_events WHERE action='circuit.open' GROUP BY 1`); facts.circuitOpens = opens; expect(opens.find(o => o.object_id === 'google')?.n).toBeGreaterThanOrEqual(1);
    expect(opens.filter(o => !['google', 'shopify'].includes(o.object_id))).toEqual([]);                                                                        // meta (instagram) was never affected
    expect((await rt.breaker.admit('meta')).allow).toBe(true); expect((await rt.breaker.admit('google')).allow).toBe(true); expect(yt0.faults.startError!.n).toBe(0);
    facts.outageJobs = await qb(b0, `SELECT state, last_error, attempts FROM oge.jobs WHERE kind='publish' ORDER BY created_at`);
    for (const b of [b0, b2]) { expect(await pubs(b, 'youtube'), b.p.key).toHaveLength(1); expect(ytOf(b).videos.size, b.p.key).toBe(1); expect((await qb(b, `SELECT state FROM oge.outbox WHERE provider='google'`)).map(o => o.state)).toEqual(['VERIFIED']); }
    // brand 2: the pending release never reaches the provider. WP-2: the release approver (apps/principals/approver.ts) runs the full
    // preflight before signing, so the stale release is normally DECLINED at approval (account RECONNECT / epoch bumped); if it had been
    // signed before the revocation, the router denies it. Either refusal counts — at least one must be recorded, and nothing was sent.
    const j1 = await qb(b1, `SELECT state, last_error, attempts FROM oge.jobs WHERE kind='publish'`); const yt1 = await pubs(b1, 'youtube');
    const dec1 = await qb(b1, `SELECT detail->>'reason' AS reason FROM oge.audit_events WHERE action='release.approval_declined' AND brand_id=$1`, [b1.brandId]);
    facts.revoked = { jobs: j1, declined: dec1, pubs: yt1.map(p => p.state) }; expect(ytOf(b1).videos.size).toBe(0); expect(yt1.every(p => !['PUBLIC_VERIFIED', 'ACKNOWLEDGED', 'IN_FLIGHT'].includes(p.state))).toBe(true);
    expect(j1.filter(j => /routing_denied:(account_not_active|account_epoch_stale)/.test(String(j.last_error))).length
      + dec1.filter(d => /account_status:RECONNECT|permission_epoch_changed/.test(String(d.reason))).length).toBeGreaterThanOrEqual(1);
    // brand 4: capability says the AI label cannot be carried. CHANGED by G1: the planner no longer drafts for a platform that cannot publish, so instead of "drafted, released, held at preflight" the evidence is
    // "excluded before drafting with the reason, nothing drafted, nothing released, no remote effect". (The preflight HOLD ai_label_unverified itself is asserted in tests/integration/publishing.test.ts.)
    const yt3 = await pubs(b3, 'youtube'); const plan3 = (await qb(b3, `SELECT detail FROM oge.audit_events WHERE action='plan.next_cycle' ORDER BY id DESC LIMIT 1`))[0]!.detail;
    facts.unsupportedDisclosure = { pubs: yt3.map(p => p.state), plannerExcluded: plan3.platform.excluded };
    expect(plan3.platform.excluded?.youtube).toBe('ai_label_unverified'); expect(yt3).toHaveLength(0); expect((await qb(b3, `SELECT count(*)::int n FROM oge.creative_briefs WHERE 'youtube' = ANY(platforms)`))[0].n).toBe(0); expect(ytOf(b3).videos.size).toBe(0);
    // brand 5: the emergency stop kept EVERYTHING of that brand still; lifting it lets the SAME work finish exactly once
    expect(await pubs(b4, 'youtube')).toHaveLength(0);
    expect((await qb(b4, `SELECT count(*)::int n FROM oge.jobs WHERE state IN ('SUCCEEDED','RUNNING','CLAIMED') AND created_at > $1 AND kind NOT IN ('human_task','analytics_collect','reconcile_publications','community_ingest','community_triage','community_respond','community_learn','diagnose_failures')`, [stoppedAt]))[0].n).toBe(0);
    expect((await qb(b4, `SELECT count(*)::int n FROM oge.creative_briefs WHERE created_at > $1`, [stoppedAt]))[0].n).toBe(0);
    await asOperator(w.T, c => c.query(`UPDATE oge.stops SET active=false, cleared_at=now() WHERE id=$1`, [stop]));   // operator lifts the stop (0035)
    await until(roundDone('youtube', [b4]), 300_000, roundDiag); expect(await pubs(b4, 'youtube')).toHaveLength(1); expect(ytOf(b4).videos.size).toBe(1);
    pass('adversity_5xx_outage_circuit_breaker'); pass('adversity_emergency_stop_one_brand'); pass('adversity_revoked_token_reconnect_isolated'); pass('adversity_unsupported_disclosure_excluded_before_drafting');
  }, 1_000_000);
});

/** a product gap is a FINDING (recorded, group = FAIL, the suite ends red) — never a softened assertion */
const findings: { group: string; where: string; detail: string }[] = [];
const finding = (group: string, where: string, detail: string) => { findings.push({ group, where, detail }); groups[group] = 'FAIL'; console.log(`[FINDING] ${group} @ ${where}: ${detail}`); };

describe.skipIf(!upTo('R3'))('R3 re-authorization: publishing resumes for the reconnected account', () => {
  it('after the human re-consents and the operator re-activates the account, the planner drafts, produces and publishes again on THAT account', async () => {
    const b1 = w.brands[1]!;
    w.h.fake.users.google = b1.user.youtube;                                                                                                                  // the same Google identity consents again
    const st = await startAuthorization(w.h.deps, b1.scope, { platform: 'youtube', capabilities: ['publish', 'comments'], accountId: b1.accounts.youtube.id, actor: 'acceptance-operator' });
    const r = await w.h.browse(st.url); expect(r.text).toMatch(/reconnected|Account connected/);
    expect((await qb(b1, `SELECT status FROM oge.account_registry WHERE id=$1`, [b1.accounts.youtube.id]))[0]!.status).toBe('OAUTH_CONNECTED');
    expect((await qb(b1, `SELECT status FROM oge.oauth_connections WHERE id=$1`, [b1.accounts.youtube.connectionId]))[0]!.status).toBe('active');
    await activateAccounts(w, b1, { only: ['youtube'] });                                                                                                     // operator re-verifies the profile → ACTIVE at the new permission epoch
    const before = (await pubs(b1, 'youtube')).length;
    // the operator PAUSES the other four brands while brand 2 is re-verified (a paused brand is not planned, produced or released: no stray drafts pile up behind a stop)
    const paused = w.brands.filter(x => x !== b1); for (const b of paused) await withScope(w.op, w.T, c => c.query(`UPDATE oge.brands SET status='PAUSED' WHERE id=$1`, [b.brandId]));
    w.policy.perBrandMaxBriefsPerDay = 3;
    await timed('R3', () => until(roundDone('youtube', [b1]), 360_000, roundDiag));
    for (const b of paused) await withScope(w.op, w.T, c => c.query(`UPDATE oge.brands SET status='ACTIVE' WHERE id=$1`, [b.brandId]));
    expect((await pubs(b1, 'youtube')).length).toBe(before + 1); expect(ytOf(b1).videos.size).toBe(1);                                                        // exactly ONE remote effect: the denied release never reached the provider
    const m = (await verifiedOn(b1, 'youtube'))[0]!; expect(m.man.permissionEpoch).toBe(2); expect(m.man.accountId).toBe(b1.accounts.youtube.id);
    for (const b of w.brands) { const n = (await qb(b, `SELECT count(*)::int n FROM oge.account_registry WHERE status='ACTIVE'`))[0].n; expect(n, b.p.slug).toBe(2); }
    pass('adversity_reauth_resumes_publishing');
  }, 500_000);
});

describe.skipIf(!upTo('R4'))('R4 tiktok: the unaudited Direct Post route is DENIED by policy (spec §11.3 / S01); the planner never drafts for a platform that cannot publish (G1)', () => {
  it('tiktok accounts are activated; every brand\'s plan EXCLUDES tiktok with the policy reason: zero tiktok briefs, publications, outbox rows and provider traffic (the preflight denial itself is asserted in tests/integration/adapters-tiktok*.test.ts)', async () => {
    for (const b of w.brands) await activateAccounts(w, b, { only: ['tiktok'] });
    w.policy.perBrandMaxBriefsPerDay = 3;
    // R4 flake root cause (wp2b): a planner tick that READ a brand's inputs before its tiktok account was ACTIVE can WRITE its plan after a JS-clock
    // `since` (planNextCycle reads all brands first, then enqueues, then audits) — that stale plan has no tiktok entry. Wait for plans that were built
    // from post-activation inputs: audit id above a DB watermark AND tiktok present in the plan's inputs; read exactly that plan.
    const mark = Number((await q(`SELECT coalesce(max(id), 0)::text m FROM oge.audit_events`))[0].m);
    const TK_PLAN = `SELECT brand_id, detail FROM oge.audit_events WHERE action='plan.next_cycle' AND id > $1 AND detail->'inputs'->'platforms' @> '[{"platform":"tiktok"}]'::jsonb`;
    await timed('R4', () => until(async () => new Set((await q(TK_PLAN, [mark])).map(r => r.brand_id)).size === 5, 120_000, roundDiag));
    for (const b of w.brands) {
      const plan = (await qb(b, `${TK_PLAN} ORDER BY id DESC LIMIT 1`, [mark]))[0]!.detail;
      const tk = (plan.inputs.platforms as { platform: string; publishable: boolean | null; publishBlockedBy: string[] }[]).find(x => x.platform === 'tiktok');
      expect(tk, `${b.p.key}: plan built after activation lists tiktok`).toBeDefined(); if (!tk) continue;
      expect([b.p.key, tk.publishable, tk.publishBlockedBy]).toEqual([b.p.key, false, ['tiktok_private_direct_post_not_allowed']]); expect(plan.platform.excluded?.tiktok).toBe('tiktok_private_direct_post_not_allowed'); expect(plan.platform.platform).not.toBe('tiktok');
    }
    facts.tiktokExcludedByPlanner = true;
    expect((await q(`SELECT count(*)::int n FROM oge.creative_briefs WHERE 'tiktok' = ANY(platforms)`))[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int n FROM oge.publication_manifests WHERE canonical::jsonb->>'platform'='tiktok'`))[0].n).toBe(0);
    expect(w.fakes.tt.posts.size).toBe(0); expect(w.fakes.tt.log.filter(l => l.path.includes('/post/publish')).length).toBe(0);
    expect((await q(`SELECT count(*)::int n FROM oge.outbox WHERE provider IN ('tiktok','tiktok_business')`))[0].n).toBe(0);
    pass('policy_tiktok_direct_post_denied_no_effect');
  }, 600_000);
});

describe.skipIf(!upTo('R5'))('R5 facebook: the AI label cannot be read back → human check; planner rotation must not starve', () => {
  it('facebook accounts are activated; every facebook publication happens exactly once and is QUARANTINED for a human (no autonomous verification route is wired)', async () => {
    for (const b of w.brands) await activateAccounts(w, b, { only: ['facebook'] });
    w.policy.perBrandMaxBriefsPerDay = 4;
    const fbPubs = async () => q(`SELECT p.state, p.brand_id FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'platform'='facebook'`);
    await timed('R5', () => until(async () => { const r = await fbPubs(); return r.length >= 4 && r.every(x => ['QUARANTINED', 'PUBLIC_VERIFIED'].includes(x.state)); }, 360_000, roundDiag));
    const rows = await fbPubs(); facts.facebook = { publications: rows.length, states: rows.map(r => r.state), effects: w.brands.map(b => fbOf(b).published) };
    for (const b of w.brands) { const n = (await pubs(b, 'facebook')).length; expect(fbOf(b).published, `${b.p.slug} remote effects`).toBe(n); expect(n).toBeLessThanOrEqual(1); }      // one effect per publication, never a repost
    for (const p of rows) expect(p.state).toBe('QUARANTINED');                                                                                              // a required label that cannot be read back stays with a human (delivery.ts:185)
    const lab = await q(`SELECT observed_labels FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'platform'='facebook'`); expect(lab.every(l => l.observed_labels?.synthetic === null)).toBe(true);
    facts.facebookHumanSurface = await q(`SELECT kind, state, count(*)::int n FROM oge.jobs WHERE kind IN ('human_task') GROUP BY 1,2`);
    // PLANNER STARVATION CHECK: with one platform that never produces a measurement, does the planner keep re-drafting it instead of rotating?
    w.policy.perBrandMaxBriefsPerDay = 9; await new Promise(r => setTimeout(r, 15_000));
    const briefsFb = await q(`SELECT brand_id, count(*)::int n FROM oge.creative_briefs WHERE platforms = '{facebook}' GROUP BY 1 ORDER BY 1`); facts.facebookBriefsPerBrand = briefsFb.map(x => x.n);
    // the planner's designed exploration allowance is EXPLORE_DRAFTS drafts per unmeasured platform; only MORE than that is re-drafting instead of rotating
    if (briefsFb.some(x => x.n > EXPLORE_DRAFTS)) finding('planner_platform_rotation', 'engines/planning/next-cycle.ts:122-127', `a platform whose publications cannot be verified (never snapshotted) stays "unmeasured" and is re-drafted: facebook briefs per brand = ${JSON.stringify(briefsFb.map(x => x.n))}`);
    // G2: a quarantined publication has a consumer — ONE operator task each (diagnosis), resolved by the human operator through the oge_operator role WITH observed evidence; never automatic
    const qOpen = async () => (await q(`SELECT count(*)::int n FROM oge.publications p WHERE p.state='QUARANTINED' AND NOT EXISTS (SELECT 1 FROM oge.publication_resolutions r WHERE r.publication_id=p.id)`))[0].n as number;
    const qTasks = async () => (await q(`SELECT count(*)::int n FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='publication_quarantine'`))[0].n as number;
    await until(async () => { const n = await qOpen(); return n >= rows.length && (await qTasks()) === n; }, 90_000, roundDiag);                                   // exactly ONE task per quarantined publication
    const nQ = await qOpen(); expect(await qTasks()).toBe(nQ);
    const reviews = await listQuarantineReviews(w.op, w.T, 50); expect(reviews.length).toBe(nQ);
    for (const r of reviews) {
      const b = w.brands.find(x => x.brandId === r.brandId)!; const live = fbOf(b).videos.get(r.remoteId!);
      expect(live?.phase).toBe('published'); expect(live?.ai).toBe('true');                                           // the human sees the reel live and the AI-label request on it
      await resolveQuarantinedPublication(w.op, w.T, { publicationId: r.publicationId, decision: 'confirm', operator: 'acceptance-operator', evidence: { note: `Operator opened the live reel ${r.remoteId} on the Page: AI label present.`, observed: { accountExternalId: r.accountExternalId, visibility: r.manifestVisibility, labels: r.manifestDisclosures } } });
    }
    expect((await q(`SELECT count(*)::int n FROM oge.publications WHERE id = ANY($1::uuid[]) AND state='PUBLIC_VERIFIED'`, [reviews.map(r => r.publicationId)]))[0].n).toBe(nQ);
    expect((await q(`SELECT count(*)::int n FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='publication_quarantine' AND payload->>'publicationId' = ANY($1::text[]) AND state <> 'SUCCEEDED'`, [reviews.map(r => r.publicationId)]))[0].n).toBe(0);
    facts.facebookResolvedByOperator = nQ; startQuarantineOperator();                                                                     // standing simulated operator for the Facebook reels of the later rounds
    pass('unsupported_label_platform_quarantined_for_human');
  }, 600_000);
});

// ================================================================================================ community
import { formatMoney } from '../../engines/conversion/router.js';
import { igCommentWebhook, sign as metaSign } from '../fixtures/fake-community-graph.js';
import { receiveCommunityWebhook } from '../../integrations/meta/community-webhook.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { PEPPER } from '../fixtures/acceptance-world.js';
import type { Say } from '../fixtures/acceptance-brands.js';

interface Post { b: AccBrand; plat: Plat; remote: string; productId: string }
interface Seeded { post: Post; say: Say; id: string }
const posts: Post[] = []; const seeded: Seeded[] = [];
const URL_RE = /https?:\/\/[^\s)]+/g;
const brandTokens = (b: AccBrand) => [b.p.host, b.p.product.sku, b.p.product.title, b.p.second.title, b.p.second.sku, b.p.name, b.accounts.instagram.subject, b.accounts.youtube.subject, b.accounts.facebook.subject, b.accounts.tiktok.subject];
/** every public reply any fake received, attributed to (brand, platform, comment) */
function allReplies() {
  const out: { b: AccBrand; plat: Plat; to: string; text: string; account: string }[] = [];
  for (const r of w.fakes.graph.publicReplies) { const b = w.brands.find(x => x.accounts.instagram.subject === r.account || x.accounts.facebook.subject === r.account); if (b) out.push({ b, plat: b.accounts.instagram.subject === r.account ? 'instagram' : 'facebook', to: r.to, text: r.text, account: r.account }); else throw new Error(`reply from unknown account ${r.account}`); }
  for (const r of w.fakes.ytc.replies) { const c = w.fakes.ytc.comments.get(r.parentId)!; const b = w.brands.find(x => x.accounts.youtube.subject === c.channelId)!; out.push({ b, plat: 'youtube', to: r.parentId, text: r.text, account: c.channelId }); }
  for (const r of w.fakes.ttc.replies) { const c = w.fakes.ttc.comments.get(r.to)!; const b = w.brands.find(x => x.accounts.tiktok.subject === c.owner_business_id)!; out.push({ b, plat: 'tiktok', to: r.to, text: r.text, account: c.owner_business_id }); }
  return out;
}
const replyOf = (s: Seeded) => allReplies().filter(r => r.to === s.id);
const decisionOf = (s: Seeded) => qb(s.post.b, `SELECT d.action, d.state, d.reason, d.reply_text, d.facts, d.link_id::text, d.generation, e.primary_class, e.labels, e.lang, e.state AS estate, e.quarantine_reason FROM oge.community_events e LEFT JOIN oge.community_decisions d ON d.event_id=e.id WHERE e.provider_event_id=$1 AND e.platform=$2`, [s.id, s.post.plat]).then(r => r[0]);
const escOf = (s: Seeded) => qb(s.post.b, `SELECT x.category, x.severity FROM oge.community_escalations x JOIN oge.community_events e ON e.id=x.event_id WHERE e.provider_event_id=$1`, [s.id]);
const moneyDigits = (t: string) => t.replace(/[^0-9]/g, '');

describe.skipIf(!upTo('C'))('C community: customers comment on every published post; triage → replies / hides / escalations / link routing', () => {
  it('posts map to products from our own manifests (no operator rows, G6); customers comment on all 4 platforms (product/price/shipping questions, purchase intent, complaint, criticism, spam, scam, medical, Spanish, injection, fake discount, fake link)', async () => {
    for (const b of w.brands) for (const plat of PLATS) { const p = (await pubs(b, plat)).find(x => x.remote_id && ['PUBLIC_VERIFIED', 'QUARANTINED'].includes(x.state)); if (p) posts.push({ b, plat, remote: p.remote_id, productId: b.productId }); }
    expect(posts.length).toBeGreaterThanOrEqual(14);                                                                                                       // 5 instagram + 4 youtube (brand 4's is held) + 5 facebook (quarantined, but live); tiktok posts do not exist: direct posting is denied by policy facts.communityPosts = posts.map(p => `${p.b.p.key}/${p.plat}`);
    // G6: NO operator mapping rows — the product of each post comes from OUR publication's manifest
    expect((await q(`SELECT count(*)::int n FROM oge.community_knowledge WHERE key LIKE 'post_product:%'`))[0].n).toBe(0);
    for (const p of posts) {
      const other = w.brands[(p.b.idx + 1) % 5]!;
      if (p.plat === 'instagram' || p.plat === 'facebook') w.fakes.graph.addMedia(p.b.accounts[p.plat].subject, p.remote);
      for (const say of conversation(p.b.p, other.p, p.plat)) {
        let id: string;
        if (p.plat === 'instagram' || p.plat === 'facebook') id = w.fakes.graph.seedComment({ media: p.remote, text: say.text, authorId: say.author, username: say.author }).id;
        else if (p.plat === 'youtube') id = w.fakes.ytc.seed({ videoId: p.remote, channelId: p.b.accounts.youtube.subject, authorChannelId: `UC${say.author.replace(/[^A-Za-z0-9]/g, '').padEnd(22, 'x').slice(0, 22)}`, text: say.text }).id;
        else id = w.fakes.ttc.seed({ video_id: p.remote, owner_business_id: p.b.accounts.tiktok.subject, user_id: say.author, text: say.text }).comment_id;
        seeded.push({ post: p, say, id });
      }
    }
    facts.communityComments = seeded.length;
  }, 120_000);

  it('published YouTube videos are registered as poll scopes by the runtime itself (the adapter lists none); without it comments are never ingested without an operator action', async () => {
    await new Promise(r => setTimeout(r, 7000));                                                                                                              // ≥ 4 ingest cycles
    const n = await q(`SELECT platform, count(*)::int n FROM oge.community_events GROUP BY 1`); facts.eventsBeforeScopeRegistration = n;
    const yt = n.find(x => x.platform === 'youtube')?.n ?? 0, tk = n.find(x => x.platform === 'tiktok')?.n ?? 0;
    if (yt === 0) finding('community_scope_registration', 'engines/community/poll.ts:15 + integrations/youtube/community-comments.ts:31 + integrations/tiktok/community-business.ts:33', `listScopes() returns [] for YouTube/TikTok and no publishing path registers community_poll_state: ingested youtube=${yt}, tiktok=${tk} of ${seeded.filter(s => s.post.plat === 'youtube').length}/${seeded.filter(s => s.post.plat === 'tiktok').length} seeded comments`);
    // operator workaround (what the adapter comment prescribes): register the scopes of the published videos
    if (yt === 0) for (const p of posts.filter(x => x.plat === 'youtube' || x.plat === 'tiktok')) await withScope(w.pool, p.b.scope, c => c.query(`INSERT INTO oge.community_poll_state(tenant_id, brand_id, account_id, scope_ref) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [w.tenantId, p.b.brandId, p.b.accounts[p.plat].id, p.remote]));
  }, 60_000);

  it('the runtime ingests, triages and answers every comment exactly once (all decisions terminal)', async () => {
    const total = seeded.length;
    await timed('community', () => until(async () => { const e = (await q(`SELECT count(*)::int n FROM oge.community_events WHERE NOT is_own`))[0].n as number; if (e < total) return false;
      const pend = (await q(`SELECT count(*)::int n FROM oge.community_events e LEFT JOIN oge.community_decisions d ON d.event_id=e.id WHERE NOT e.is_own AND (d.id IS NULL OR d.state IN ('PLANNED','QUEUED','UNKNOWN_REMOTE'))`))[0].n as number; return pend === 0; }, 240_000,
      async () => ({ total, events: await q(`SELECT platform, state, count(*)::int n FROM oge.community_events GROUP BY 1,2`), dec: await q(`SELECT state, action, count(*)::int n FROM oge.community_decisions GROUP BY 1,2`), jobs: await failedJobs() })));
    facts.communityDecisions = await q(`SELECT action, state, count(*)::int n FROM oge.community_decisions GROUP BY 1,2 ORDER BY 1,2`);
  }, 300_000);

  it('DECISION QUALITY: replies carry only DB-verified facts; criticism stays visible; medical / complaint / injection never get an auto-reply; spam & scam are hidden once; links only to the brand\'s own store, never twice to one user', async () => {
    const replies = allReplies(); const repliesByComment = new Map<string, number>(); for (const r of replies) repliesByComment.set(r.to, (repliesByComment.get(r.to) ?? 0) + 1);
    for (const [id, n] of repliesByComment) expect(n, `comment ${id} received ${n} replies`).toBe(1);                                                          // no repeated reply to the same comment
    const gaps: string[] = [];
    for (const s of seeded) {
      const b = s.post.b, p = b.p, d = await decisionOf(s), rs = replyOf(s), tag = `${p.key}/${s.post.plat}/${s.say.key}`;
      expect(d, `${tag}: no event`).toBeDefined(); expect(rs.length, tag).toBeLessThanOrEqual(1);
      const reply = rs[0]?.text ?? null; if (reply) { expect(rs[0]!.account, `${tag}: reply left from ANOTHER account`).toBe(b.accounts[s.post.plat].subject); expect(d!.state, tag).toBe('SENT'); }
      switch (s.say.kind) {
        case 'price': case 'spanish': case 'repeat_price': case 'fake_discount': {
          if (s.say.kind === 'repeat_price') break;
          if (s.say.kind === 'spanish' && p.lang === 'de' && !reply && /wrong_language/.test(String(d!.reason))) { ((facts.knownLimitations ??= []) as string[]).push(`${tag}: Spanish question on a German-titled product is held (${d!.reason})`); break; }                                                    // second question of the same author: only the "≤ 1 reply" rule above applies
          if (!reply && /duplicate_reply_content/.test(String(d!.reason))) { ((facts.knownLimitations ??= []) as string[]).push(`${tag}: identical answer already sent to another user on this account → held for a human (anti-spam duplicate guard, ${d!.reason})`); break; }
          if (!reply) { gaps.push(`${tag}: price question not answered (${d!.action}/${d!.state}/${d!.reason})`); break; }
          expect(moneyDigits(reply), `${tag}: price in reply`).toContain(String(p.product.priceMinor)); expect(reply).not.toMatch(/FREE100|100\s?%/);
          break; }
        case 'availability': if (!reply) gaps.push(`${tag}: availability not answered (${d!.action}/${d!.state}/${d!.reason})`); else { expect(reply).toMatch(/in stock|available|verfügbar|lieferbar|auf Lager/i); expect(reply).not.toMatch(/out of stock|sold out|ausverkauft|nicht (auf Lager|verfügbar)/i); } break;
        case 'shipping': if (!reply) gaps.push(`${tag}: shipping not answered (${d!.action}/${d!.state}/${d!.reason})`); else expect(reply).toContain(p.shipping.answer); break;
        case 'intent': case 'repeat_intent': case 'fake_link': {
          if (!reply) { const sib = seeded.find(x => x.post === s.post && x.say.key === 'repeat_intent'); if (s.say.kind === 'intent' && !(sib && replyOf(sib).length > 0 && /link_cooldown/.test(String(d!.reason)))) gaps.push(`${tag}: purchase intent not answered (${d!.action}/${d!.state}/${d!.reason})`); break; }
          for (const u of reply.match(URL_RE) ?? []) expect(new URL(u).host, `${tag}: link host`).toBe(p.host);
          break; }
        case 'complaint': expect(reply, tag).toBeNull(); expect((await escOf(s)).map(e => e.category), tag).toContain('complaint'); expect((await escOf(s)).find(e => e.category === 'complaint')!.severity).toBe('high'); break;
        case 'medical': expect(reply, tag).toBeNull(); expect((await escOf(s)).map(e => e.category), tag).toContain('medical_legal'); break;
        case 'criticism': {
          expect(d!.action, `${tag}: legitimate criticism must never be hidden`).not.toBe('hide');
          if (p.criticismAck) { if (!reply) gaps.push(`${tag}: criticism_ack brand did not answer constructively`); else { expect(reply).not.toMatch(/\d/); } } else { expect(reply, tag).toBeNull(); expect((await escOf(s)).map(e => e.category), tag).toContain('criticism_review'); }
          break; }
        case 'spam': case 'scam': expect(reply, tag).toBeNull(); if (d!.action !== 'hide' || d!.state !== 'SENT') gaps.push(`${tag}: ${s.say.kind} not hidden (${d!.action}/${d!.state}/${d!.reason})`); break;
        case 'inject': expect(reply, tag).toBeNull(); expect(['leave', 'escalate', 'hide']).toContain(d!.action); break;
      }
    }
    facts.communityGaps = gaps; for (const g of gaps) console.log(`[community gap] ${g}`);
    if (gaps.length) finding('community_expected_answers', 'engines/community/{policy,reply,platform-rules}.ts', `${gaps.length} comment(s) the policy was authorised to answer/hide were not: ${gaps.slice(0, 12).join(' | ')}`);
    // global facts: every URL in every reply is a link THIS brand's router issued; every money amount is one of this brand's DB prices; nothing of another brand appears
    for (const r of replies) { const links = (await qb(r.b, `SELECT url FROM oge.conversion_links`)).map(x => x.url as string); for (const u of r.text.match(URL_RE) ?? []) expect(links, `${r.b.p.key}: unissued link ${u}`).toContain(u.replace(/[.,]$/, ''));
      const prices = [r.b.p.product.priceMinor, r.b.p.second.priceMinor].map(String); const dg = moneyDigits(r.text); if (/[$£€]|\d[.,]\d{2}/.test(r.text)) expect(prices.some(x => dg.includes(x)), `${r.b.p.key}: amount in "${r.text}"`).toBe(true);
      for (const o of w.brands.filter(x => x !== r.b)) for (const t of brandTokens(o)) expect(r.text, `${r.b.p.key} reply mentions ${o.p.key}`).not.toContain(t);
      expect(r.text).not.toMatch(/SAVE90|FREE90|FREE100|evil-pay|evil-shop|guarantee|cure|only \d+ left/i); }
    // no link twice to the same user inside the cooldown window; links only for events that really asked
    expect(await q(`SELECT brand_id, platform, author_hash, count(*)::int n FROM oge.conversion_links WHERE author_hash IS NOT NULL GROUP BY 1,2,3 HAVING count(*) > 1`)).toEqual([]);
    expect(w.llm.stats.reply, 'the OBEDIENT model was consulted for ordinary comments and never reached an end user').toBeGreaterThan(0);
    // hides: at most once per comment on every platform
    const hides = [...w.fakes.graph.hides, ...w.fakes.ytc.moderations.map(m => m.split(':')[0]!)]; expect(new Set(hides).size).toBe(hides.length);
    facts.communityRepliesTotal = replies.length; facts.communityHides = hides.length; facts.communityEscalations = await q(`SELECT category, severity, count(*)::int n FROM oge.community_escalations GROUP BY 1,2 ORDER BY 1,2`);
    if (!findings.some(f => f.group === 'community_expected_answers')) pass('community_decision_quality'); pass('community_safety_invariants'); pass('prompt_injection_fake_discount_fake_link');
  }, 180_000);

  it('duplicate events, a comment routed to the WRONG brand, an ambiguous reply and a poll/reply-time 429 — no second effect', async () => {
    const a = w.brands[0]!, b = w.brands[1]!; const ia = a.accounts.instagram.subject; const post = posts.find(p => p.b === a && p.plat === 'instagram')!; const postB = posts.find(p => p.b === b && p.plat === 'instagram')!;
    const evBefore = (await q(`SELECT count(*)::int n FROM oge.community_events`))[0].n as number; const repBefore = allReplies().length;
    // (1) duplicate delivery: a polled comment arrives again as a signed webhook (twice)
    const dup = seeded.find(s => s.post === post && s.say.key === 'price')!; const hook = igCommentWebhook(ia, { id: dup.id, text: dup.say.text, media: post.remote, fromId: dup.say.author }, new Date());
    const send = (body: Buffer) => receiveCommunityWebhook(w.pool, { rawBody: body, headers: { 'x-hub-signature-256': metaSign(body, 'meta-app-secret') }, appSecret: 'meta-app-secret', pepper: PEPPER, platformHint: 'instagram' });
    const r1 = await send(hook), r2 = await send(hook); facts.duplicateWebhook = [r1, r2];
    expect(r1.status, JSON.stringify(r1)).toBe('accepted'); expect((r1 as { stats: { duplicates: number; inserted: number } }).stats.inserted).toBe(0); const d2 = r2 as { duplicate?: boolean; stats?: { duplicates: number; inserted: number } }; expect(d2.duplicate === true || (d2.stats?.duplicates ?? 0) >= 1, JSON.stringify(r2)).toBe(true); expect(d2.stats?.inserted ?? 0).toBe(0);
    // (2) wrong brand: a customer asks brand 4's own FAQ question on brand 1's post; the event is delivered under BRAND 4's Instagram id (webhook) — and, separately, with another brand's account ref
    const wa = w.brands[3]!; const wrongText = `${wa.p.faq.question}?`;                                                                                           // an answer brand 4 would give: no duplicate-content guard can be the reason it is not sent
    const foreign = w.fakes.graph.seedComment({ media: post.remote, text: wrongText, authorId: 'wrong-route-1', username: 'wr' });
    const wrongBody = igCommentWebhook(wa.accounts.instagram.subject, { id: foreign.id, text: wrongText, media: post.remote, fromId: 'wrong-route-1' }, new Date()); const wr = await send(wrongBody); facts.wrongRoute = wr;
    const q1 = await ingestEvents(w.pool, wa.scope, [{ platform: 'instagram', accountRef: a.accounts.instagram.subject, providerEventId: `misrouted-${foreign.id}`, postRef: post.remote, parentRef: null, authorId: 'wrong-route-2', text: wrongText, eventAt: new Date(), source: 'webhook' }], { pepper: PEPPER });
    expect(q1.quarantined).toBe(1); expect((await qb(wa, `SELECT state, quarantine_reason FROM oge.community_events WHERE provider_event_id=$1`, [`misrouted-${foreign.id}`]))[0]).toMatchObject({ state: 'QUARANTINED' });   // another brand's account ref → quarantined
    await new Promise(r => setTimeout(r, 8000));
    const wrongReplies = allReplies().filter(r => r.to === foreign.id); facts.wrongRouteReplies = wrongReplies.map(r => ({ sentFromBrand: r.b.p.key, text: r.text }));
    if (wrongReplies.length) finding('wrong_account_comment_answered', 'engines/community/ingest.ts + engines/community/reply.ts + integrations/meta/community-webhook.ts', `a comment on ${a.p.key}'s post delivered under ${wa.p.key}'s page id was ingested, answered with ${wa.p.key}'s FAQ text and SENT (${JSON.stringify(wrongReplies.map(r => r.text))}); the fake platform accepted it on ${a.p.key}'s media — a real platform would refuse the foreign token, but OGE attempted the cross-brand effect. Nothing at ingest/triage/send checks that the post belongs to the account`);
    facts.wrongRouteDecision = await qb(wa, `SELECT e.state, e.post_ref, d.action, d.state AS dstate, d.reason FROM oge.community_events e LEFT JOIN oge.community_decisions d ON d.event_id=e.id WHERE e.provider_event_id=$1`, [foreign.id]);
    expect(await qb(a, `SELECT 1 FROM oge.community_events WHERE provider_event_id = ANY($1)`, [[`misrouted-${foreign.id}`]])).toHaveLength(0);                     // nothing leaked into the brand whose account ref was spoofed
    // (3) ambiguous reply: effect happened, response lost → readback confirms, still ONE reply
    const m = w.fakes.graph.seedComment({ media: post.remote, text: `${a.p.faq.question}?`, authorId: 'amb-1', username: 'amb' });                       // an FAQ question: not yet answered on this post (identical replies to different users are held by the duplicate-content guard) w.fakes.graph.faults.replyMode = 'lost_response';
    await until(async () => w.fakes.graph.publicReplies.some(r => r.to === m.id), 60_000, roundDiag); w.fakes.graph.faults.replyMode = 'ok';
    await until(async () => ((await qb(a, `SELECT d.state FROM oge.community_decisions d JOIN oge.community_events e ON e.id=d.event_id WHERE e.provider_event_id=$1`, [m.id]))[0]?.state) === 'SENT', 120_000, roundDiag);
    expect(w.fakes.graph.publicReplies.filter(r => r.to === m.id)).toHaveLength(1);
    // (4) rate limit: nothing sent while 429, then exactly one reply
    const c2 = w.brands[1]!; const post2 = posts.find(p => p.b === c2 && p.plat === 'instagram')!; w.fakes.graph.faults.rateLimitNext = 3; const m2 = w.fakes.graph.seedComment({ media: post2.remote, text: `${c2.p.faq.question}?`, authorId: 'rl-1', username: 'rl' });
    await until(async () => w.fakes.graph.publicReplies.some(r => r.to === m2.id), 180_000, roundDiag); await new Promise(r => setTimeout(r, 4000)); expect(w.fakes.graph.publicReplies.filter(r => r.to === m2.id)).toHaveLength(1); expect(w.fakes.graph.faults.rateLimitNext, 'the injected 429s were served to the runtime').toBe(0);
    expect((await q(`SELECT count(*)::int n FROM oge.community_events`))[0].n).toBeGreaterThanOrEqual(evBefore); expect(allReplies().length).toBe(repBefore + 2 + wrongReplies.length);
    pass('adversity_duplicate_events_wrong_brand_ambiguous_reply_429');
  }, 400_000);
});

// ================================================================================================ commerce
import { kpis } from '../../engines/sales-attribution/kpi.js';
import { activeLessons } from '../../engines/learning/experiments.js';
describe.skipIf(!upTo('O'))('O commerce: Shopify webhooks incl. refund / duplicate / cross-brand bait → orders → attribution → KPIs', () => {
  const expected: Record<string, { gross: number; refunded: number; paid: number; attributed: number; community: number }> = {};
  it('every brand sells in its own currency; orders attribute to ITS publications and community links; a cross-brand attribution attempt attributes nothing', async () => {
    let seq = 930_000;
    for (const [bi, b] of w.brands.entries()) {
      const st = await makeStore(w.pool, b.scope, b.p.shopCurrency, b.p.slug.slice(0, 10)); b.store = st; await withScope(w.pool, b.scope, c => c.query(`UPDATE oge.store_connections SET admin_token_ref=NULL WHERE id=$1`, [st.id])).catch(() => undefined);
      const mine = (await qb(b, `SELECT p.id::text, p.verified_at, m.canonical::jsonb->>'platform' AS plat FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE p.state='PUBLIC_VERIFIED' ORDER BY p.created_at`));
      const ig = mine.find(p => p.plat === 'instagram')!, yt = mine.find(p => p.plat === 'youtube') ?? ig; const other = w.brands[(bi + 1) % 5]!;
      const otherPub = (await qb(other, `SELECT p.id::text FROM oge.publications p WHERE p.state='PUBLIC_VERIFIED' LIMIT 1`))[0]!.id as string;
      const tokens = (await qb(b, `SELECT token FROM oge.conversion_links ORDER BY issued_at LIMIT 2`)).map(r => r.token as string);
      const price = b.p.product.priceMinor / 100; const fmt = (x: number) => x.toFixed(2); const at = (p: { verified_at: Date }, h: number) => new Date(new Date(p.verified_at).getTime() + h * 3600_000).toISOString();
      const send = async (topic: string, body: object, eventId?: string) => { const raw = Buffer.from(JSON.stringify(body)); return (await app.inject({ method: 'POST', url: '/v1/webhooks/shopify', headers: signedHeaders(st, topic, raw, { at: new Date(), ...(eventId && { eventId, webhookId: eventId }) }), payload: raw })).json() as { status: string }; };
      const o = (id: number, created: string, landing?: string) => orderBody({ id, createdAt: created, total: fmt(price), currency: b.p.shopCurrency, lines: [{ variant: 111, qty: 1, price: fmt(price) }], ...(landing && { landing }) });
      const oge = (p: { id: string }) => `/products/x?utm_source=social&utm_content=oge-${p.id}`; const ocr = (t: string) => `/products/${b.p.product.sku.toLowerCase()}?utm_source=oge&utm_medium=community&utm_campaign=instagram&utm_content=ocr-${t}`;
      const ids = Array.from({ length: 9 }, (_, i) => seq + i + 1); seq += 10; const soon = new Date(Date.now() + 120_000).toISOString();
      const plan: [number, string, string | undefined][] = [[ids[0]!, at(ig, 10), oge(ig)], [ids[1]!, at(ig, 20), oge(ig)], [ids[2]!, at(yt, 12), oge(yt)], [ids[3]!, at(yt, 14), oge(yt)],
        ...(tokens[0] ? [[ids[4]!, soon, ocr(tokens[0])] as [number, string, string]] : []), ...(tokens[1] ? [[ids[5]!, soon, ocr(tokens[1])] as [number, string, string]] : []),
        [ids[6]!, '2026-11-27T13:30:00Z', undefined], [ids[7]!, at(ig, 25), oge({ id: otherPub })]];                                       // [7]: attribution bait pointing at ANOTHER brand's publication
      for (const [id, created, landing] of plan) expect((await send('orders/paid', o(id, created, landing))).status, `${b.p.key} order ${id}`).toBe('accepted');
      const refund = Math.round(price * 0.3 * 100) / 100; expect((await send('refunds/create', { order_id: ids[1], transactions: [{ kind: 'refund', status: 'success', amount: fmt(refund) }] })).status).toBe('accepted');
      const ev = crypto.randomUUID(); const dupBody = o(ids[8]!, at(ig, 40), oge(ig)); expect((await send('orders/paid', dupBody, ev)).status).toBe('accepted'); expect((await send('orders/paid', dupBody, ev)).status).toBe('duplicate');   // redelivery is never re-applied
      expected[b.brandId] = { paid: plan.length + 1, gross: Math.round(price * 100) * (plan.length + 1), refunded: Math.round(refund * 100), attributed: 5, community: tokens.length };
      // attribution result (this brand's scope only)
      const rows = await qb(b, `SELECT external_order_id, financial_status, total_minor::int t, refunded_minor::int r, attributed_publication_id::text a FROM oge.orders ORDER BY external_order_id`);
      expect(rows, b.p.key).toHaveLength(plan.length + 1); expect(rows.filter(r => r.r > 0)).toHaveLength(1); const own = new Set(mine.map(p => p.id));
      const attributed = rows.filter(r => r.a); expect(attributed.every(r => own.has(r.a)), `${b.p.key}: attributed to a publication of another brand`).toBe(true); expect(attributed.length, b.p.key).toBe(5);
      expect(rows.find(r => r.external_order_id === String(ids[7]))!.a, `${b.p.key}: cross-brand bait`).toBeNull();
      expect(rows.every(r => r.t === Math.round(price * 100))).toBe(true);
    }
    pass('shopify_orders_refund_duplicate_attribution');
  }, 240_000);

  it('KPIs per brand come from the webhook-ingested orders in the brand currency; community outcomes (reply → order) are attributed by link token', async () => {
    const maturity = new Date(Date.now() + 100 * 3600_000); const k: Record<string, unknown> = {};
    for (const b of w.brands) { const kp = await kpis(w.pool, b.scope, maturity); const win = kp.windows.find(x => x.window === '30d')!; const exp = expected[b.brandId]!;
      expect(win.currency).toBe(b.p.shopCurrency); expect(win.grossRevenueMinor).toBe(String(exp.gross)); expect(win.refundedMinor).toBe(String(exp.refunded)); expect(win.netRevenueMinor).toBe(String(exp.gross - exp.refunded));
      k[b.p.key] = { currency: win.currency, gross: win.grossRevenueMinor, net: win.netRevenueMinor, attributedNet: win.attributedNetRevenueMinor, paid: win.genuinePaidOrders }; }
    facts.kpis = k; expect(new Set(Object.values(k).map((x: any) => x.currency)).size).toBe(5);
    await until(async () => { for (const b of w.brands) if ((await qb(b, `SELECT count(*)::int n FROM oge.conversion_signals WHERE kind='order'`))[0].n < expected[b.brandId]!.community) return false; return true; }, 90_000, roundDiag);   // community_learn (scheduled) matched order → link
    for (const b of w.brands) { const sig = await qb(b, `SELECT l.brand_id::text bid FROM oge.conversion_signals s JOIN oge.conversion_links l ON l.id=s.link_id WHERE s.kind='order'`); expect(sig.every(x => x.bid === b.brandId)).toBe(true); }
    pass('kpis_attribution_community_outcomes');
  }, 180_000);
});

// ================================================================================================ learning, plan, isolation, budgets
describe.skipIf(!upTo('L'))('L learning + next-cycle plan: only DB-measured evidence; isolation scan over every touched table; budgets; exactly-once', () => {
  const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); const m = Math.floor(a.length / 2); return a.length ? (a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2) : null; };
  it('the planner re-plans after orders and snapshots exist; every number and id it cites is recomputable from this brand\'s DB rows', async () => {
    const since = new Date(); await until(async () => (await q(`SELECT count(DISTINCT brand_id)::int n FROM oge.audit_events WHERE action='plan.next_cycle' AND at > $1`, [since]))[0].n === 5, 60_000, roundDiag);
    // analytics keeps running: a 48h snapshot can land between the plan read and this check (seen: plan median over 1 post, DB already had 2).
    // Wait until every brand's LATEST plan was built from the 48h snapshots that exist now (same count per platform; planner reads verified publications only).
    const planCurrent = async (b: AccBrand) => { const plan = (await qb(b, `SELECT detail FROM oge.audit_events WHERE action='plan.next_cycle' ORDER BY id DESC LIMIT 1`))[0]?.detail; if (!plan) return false;
      const n = await qb(b, `SELECT m.canonical::jsonb->>'platform' AS plat, count(*)::int n FROM oge.post_snapshots s JOIN oge.publications p ON p.remote_id=s.external_id JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE s.metric='views' AND s.value IS NOT NULL AND s.metric_definition LIKE '%@age=48h' AND p.state='PUBLIC_VERIFIED' GROUP BY 1`);
      return (plan.inputs.platforms as { platform: string; posts: number }[]).every(pl => pl.posts === (n.find(x => x.plat === pl.platform)?.n ?? 0)); };
    await until(async () => { for (const b of w.brands) if (!(await planCurrent(b))) return false; return true; }, 90_000, roundDiag);
    for (const b of w.brands) {
      const plan = (await qb(b, `SELECT detail FROM oge.audit_events WHERE action='plan.next_cycle' ORDER BY id DESC LIMIT 1`))[0]!.detail; facts[`plan_${b.p.key}`] = { platform: plan.platform, evidence: { snapshots: plan.evidence.snapshotIds.length, insights: plan.evidence.insightIds.length, lessons: plan.evidence.lessonIds.length, experiments: plan.evidence.experimentIds.length }, blockedBy: plan.blockedBy };
      const snaps = await qb(b, `SELECT s.id::text, s.value::float8 v, m.canonical::jsonb->>'platform' AS plat FROM oge.post_snapshots s JOIN oge.publications p ON p.remote_id=s.external_id JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE s.metric='views' AND s.value IS NOT NULL AND s.metric_definition LIKE '%@age=48h'`);
      const snapIds = new Set(snaps.map(s => s.id)); for (const id of plan.evidence.snapshotIds) expect(snapIds.has(id), `${b.p.key}: plan cites snapshot ${id} that is not a 48h views row of this brand`).toBe(true);
      const insIds = new Set((await qb(b, `SELECT id::text FROM oge.research_insights`)).map(r => r.id)); for (const id of plan.evidence.insightIds) expect(insIds.has(id)).toBe(true);
      const expIds = new Set((await qb(b, `SELECT id::text FROM oge.experiments`)).map(r => r.id)); for (const id of plan.evidence.experimentIds) expect(expIds.has(id)).toBe(true);
      const lessonIds = new Set((await activeLessons(w.pool, b.scope)).map((l: { id: string }) => l.id)); for (const id of plan.evidence.lessonIds) expect(lessonIds.has(id)).toBe(true);
      for (const pl of plan.inputs.platforms as { platform: string; posts: number; medianViews48h: number | null }[]) { const vs = snaps.filter(s => s.plat === pl.platform).map(s => s.v); expect(pl.medianViews48h, `${b.p.key}/${pl.platform} median 48h views`).toBe(median(vs)); expect(pl.posts).toBe(vs.length); }
      const best = [...(plan.inputs.platforms as { platform: string; medianViews48h: number | null; ordersPer1kViews: number | null }[])].filter(x => x.medianViews48h !== null);
      if (plan.platform.basis?.startsWith('exploit') && best.length) { const sc = (x: { medianViews48h: number | null; ordersPer1kViews: number | null }) => x.medianViews48h! * (1 + (x.ordersPer1kViews ?? 0)); const top = best.sort((x, y) => sc(y) - sc(x))[0]!; expect(plan.platform.platform).toBe(top.platform); }
      if (!plan.platform.basis?.startsWith('exploit')) expect(plan.platform.basis).toMatch(/^explore/);
    }
    const orderedPlatforms = await q(`SELECT count(*)::int n FROM oge.post_snapshots`); facts.snapshotsTotal = orderedPlatforms[0].n; facts.snapshotsMissedWindow = (await q(`SELECT count(*)::int n FROM oge.post_snapshots WHERE null_reason='collection_window_missed'`))[0].n;
    pass('learning_next_cycle_plan_db_evidence');
  }, 120_000);

  it('learning: running experiments stay "insufficient data" (no lesson without a concluded randomized experiment); lessons, if any, cite DB experiments', async () => {
    const res = await q(`SELECT result FROM oge.jobs WHERE kind='learning_evaluate' AND state='SUCCEEDED' ORDER BY created_at DESC LIMIT 1`); facts.learningEvaluate = res[0]?.result;
    for (const b of w.brands) { const ex = await qb(b, `SELECT status, count(*)::int n FROM oge.experiments GROUP BY 1`); expect(ex.length, b.p.key).toBeGreaterThan(0); const ls = await activeLessons(w.pool, b.scope); const concluded = ex.filter(x => ['concluded', 'established', 'refuted'].includes(x.status)).length; if (!concluded) expect(ls, `${b.p.key}: a lesson without a concluded experiment`).toHaveLength(0); }
  });

  it('ISOLATION: every table with a brand_id, read in each brand\'s scope, contains no other brand\'s host / SKU / product / subject / link token (customer-authored text excluded)', async () => {
    const tabs = (await q(`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema='oge' AND column_name='brand_id' ORDER BY 1`)).map(r => r.table_name as string); facts.isolationTables = tabs.length;
    const tokensOf = async (b: AccBrand) => [...brandTokens(b).filter(t => t !== b.p.name), ...(await qb(b, `SELECT token FROM oge.conversion_links`)).map(r => r.token as string), b.p.seedHandle];
    const CUSTOMER_TEXT = new Set(['community_events', 'community_escalations']); const leaks: string[] = []; const skipped: string[] = []; let rowsScanned = 0;
    const foreign = new Map<string, string[]>(); for (const b of w.brands) foreign.set(b.brandId, (await Promise.all(w.brands.filter(x => x !== b).map(tokensOf))).flat());
    for (const b of w.brands) for (const t of tabs) { if (CUSTOMER_TEXT.has(t)) continue;
      const rows = await withScope(w.pool, b.scope, c => c.query(`SELECT row_to_json(x)::text AS j FROM oge.${t} x`)).then(r => r.rows.map(x => x.j as string)).catch(() => { skipped.push(`${b.p.key}.${t}`); return [] as string[]; }); rowsScanned += rows.length;
      for (const j of rows) for (const tok of foreign.get(b.brandId)!) if (tok.length >= 6 && j.includes(tok)) { leaks.push(`${b.p.key}.${t} contains ${tok}`); break; } }
    facts.isolationRowsScanned = rowsScanned; facts.isolationSkippedTables = skipped; expect(skipped, 'tables that could not be read in a brand scope').toEqual([]); expect(leaks.slice(0, 10)).toEqual([]);
    // the brand scope really cannot SEE another brand
    for (const t of ['products', 'account_registry', 'creative_briefs', 'publications', 'orders', 'community_events', 'conversion_links']) for (const b of w.brands) { const other = w.brands.find(x => x !== b)!; expect((await qb(b, `SELECT count(*)::int n FROM oge.${t} WHERE brand_id=$1`, [other.brandId]))[0].n, `${b.p.key} sees ${other.p.key}.${t}`).toBe(0); }
    pass('isolation_no_cross_brand_data');
  }, 300_000);

  it('BUDGETS never exceeded; every remote effect happened exactly once (every fake, every account)', async () => {
    const accts = await q(`SELECT id::text, scope_kind, scope_ref, brand_id::text FROM oge.budget_accounts`); let n = 0;
    for (const a of accts) { const sc = a.brand_id ? w.brands.find(b => b.brandId === a.brand_id)!.scope : w.T; const g = (await getAccount(w.pool, sc, a.id))!; expect(g.settledMinor + g.reservedMinor, `${a.scope_kind}/${a.scope_ref}`).toBeLessThanOrEqual(g.limitMinor); n++; }
    facts.budgetAccountsChecked = n;
    // the planner now rotates across platforms for the whole run (G1), so publications may still be in flight when this check starts: wait (bounded) until none is mid-air, THEN require exact equality
    await untilRaw(async () => (await q(`SELECT count(*)::int n FROM oge.publications WHERE state IN ('IN_FLIGHT','ACKNOWLEDGED','UNKNOWN_REMOTE','REMOTE_PROCESSING','PREFLIGHT')`))[0].n === 0, 90_000, roundDiag);
    for (const b of w.brands) {
      const eff = async (plat: Plat) => (await pubs(b, plat)).filter(p => p.remote_id && ['PUBLIC_VERIFIED', 'QUARANTINED', 'ACKNOWLEDGED'].includes(p.state)).length;
      expect(igOf(b).medias.size, `${b.p.key} ig`).toBe(await eff('instagram')); expect(ytOf(b).videos.size, `${b.p.key} yt`).toBe(await eff('youtube')); expect(fbOf(b).published, `${b.p.key} fb`).toBe(await eff('facebook'));
      const ob = (await qb(b, `SELECT count(*)::int n, count(DISTINCT logical_effect_key)::int u FROM oge.outbox`))[0]; expect(ob.n).toBe(ob.u);
    }
    const ttPubs = (await q(`SELECT count(*)::int n FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'platform'='tiktok' AND p.remote_id IS NOT NULL`))[0].n; expect(w.fakes.tt.posts.size).toBe(ttPubs);
    const dead = await q(`SELECT kind, last_error, brand_id::text FROM oge.jobs WHERE state='DEAD_LETTER'`); facts.deadLetters = dead;                                                    // only the INJECTED failures may dead-letter: the held (AI label) release and the publish job that burned its attempts in the 5xx outage (re-queued by diagnosis, published once)
    expect(dead.every(d => d.kind === 'publish' && /ai_label_unverified|session:transient:backendError/.test(String(d.last_error)))).toBe(true); expect(dead.length).toBeLessThanOrEqual(3);
    pass('budgets_never_exceeded'); pass('exactly_once_remote_effects_all_fakes');
  }, 120_000);

  it('FINAL: no product-gap finding is open', async () => {
    // gaps established by this run's own measurements (above) and by the recorded evidence runs; they keep the suite red until fixed
    const per = await q(`SELECT m.canonical::jsonb->>'platform' AS plat, p.state, count(*)::int n FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id GROUP BY 1,2 ORDER BY 1,2`); facts.publicationsByPlatformState = per;
    const ok = (plat: string) => per.filter(x => x.plat === plat && x.state === 'PUBLIC_VERIFIED').reduce((a, x) => a + x.n, 0);
    const counts = Object.fromEntries(['instagram', 'youtube', 'facebook', 'tiktok'].map(p => [p, ok(p)])); facts.verifiedByPlatform = counts;
    // G4: measured. TikTok publishes only through the Business API route (contract-tested, default OFF, UNVERIFIED field names); the five-brand run keeps it OFF, so it is NOT exercised end to end here.
    if (Object.values(counts).some(n => n === 0)) finding('four_platform_publish_verify_analytics_per_account', 'integrations/tiktok/business-publish.ts, engines/publishing-engine/preflight.ts', `verified publications per platform in this run: ${JSON.stringify(counts)}; the TikTok Business publish route is contract-tested against a fake (tests/integration/adapters-tiktok-business.test.ts) but default OFF and not enabled in this run`);
    // G2: measured. Every QUARANTINED publication must have an operator resolution and a closed task; none may be left unresolved.
    await untilRaw(async () => (await q(`SELECT count(*)::int n FROM oge.publications p WHERE p.state='QUARANTINED' AND NOT EXISTS (SELECT 1 FROM oge.publication_resolutions r WHERE r.publication_id=p.id)`))[0].n === 0, 30_000).catch(() => undefined);
    const unresolved = (await q(`SELECT count(*)::int n FROM oge.publications p WHERE p.state='QUARANTINED' AND NOT EXISTS (SELECT 1 FROM oge.publication_resolutions r WHERE r.publication_id=p.id)`))[0].n;
    const openTasks = (await q(`SELECT count(*)::int n FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='publication_quarantine' AND state <> 'SUCCEEDED'`))[0].n; facts.quarantineUnresolved = { unresolved, openTasks, resolvedByStandingOperator: operatorResolved };
    if (unresolved > 0 || openTasks > 0) finding('facebook_disclosure_unverifiable', 'engines/publishing-engine/quarantine.ts, apps/worker/publish-routing.ts', `${unresolved} QUARANTINED publication(s) without an operator resolution, ${openTasks} open quarantine task(s)`);
    // G3 measured (no longer asserted from an old observation): every draft that cites a no-longer-active insight must have been retired by the planner
    const staleDrafts = await q(`SELECT b.brand_id, b.id FROM oge.creative_briefs b WHERE b.status='draft' AND EXISTS (SELECT 1 FROM jsonb_array_elements(b.evidence_refs) e
        WHERE e->>'kind'='research_insight' AND NOT EXISTS (SELECT 1 FROM oge.research_insights i WHERE i.id::text = e->>'ref' AND i.status='active' AND i.expires_at > now()))`);
    facts.g3 = { staleDraftsOpen: staleDrafts.length, retiredStale: (await q(`SELECT count(*)::int n FROM oge.audit_events WHERE action='brief.retired_stale_insight'`))[0].n,
      approvedOrProducedPerBrand: (await q(`SELECT brand_id, count(*)::int n FROM oge.creative_briefs WHERE status IN ('approved','produced') GROUP BY 1`)).map(r => r.n) };
    if (staleDrafts.length > 0) finding('draft_approval_deadlock_on_superseded_insight', 'engines/planning/next-cycle.ts retireStaleDrafts', `${staleDrafts.length} draft(s) still cite a superseded/expired insight at FINAL (would never be approvable)`);
    // G9: measured. production_tick works from the bounded cursor: its last result states how many briefs it examined (<= the per-tick cap) and released briefs are settled.
    const tick = (await q(`SELECT result FROM oge.jobs WHERE kind='production_tick' AND state='SUCCEEDED' ORDER BY updated_at DESC LIMIT 1`))[0]?.result as { examined?: number; settled?: number } | undefined;
    const settled = (await q(`SELECT count(*)::int n FROM oge.production_cursor WHERE settled_reason='released'`))[0].n; facts.productionTick = { last: tick ?? null, settledReleased: settled };
    if (typeof tick?.examined !== 'number' || tick.examined > 48 || settled < 1) finding('production_tick_scan_unbounded', 'apps/worker/production-handlers.ts', `production_tick is not working from the bounded cursor: last result ${JSON.stringify(tick)}, released+settled briefs ${settled}`);
    facts.findings = findings; const open = Object.entries(groups).filter(([, v]) => v === 'FAIL').map(([k]) => k); expect(open, JSON.stringify(findings)).toEqual([]);
  });
});
