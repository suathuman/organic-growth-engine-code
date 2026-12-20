/**
 * Generation orchestration against a fake async provider over real HTTP + real PG + real CAS (pre-live §6).
 * Oracles: routing picks a model that satisfies hard constraints and records why others were rejected; invalid requests never
 * reach the provider; budget is reserved before submit and settled with the PROVIDER-reported cost (released when nothing was
 * charged); 429 waits with Retry-After; expired auth is terminal (no hammering); an ambiguous submit (5xx/hang after creation)
 * is never resubmitted blind — reconciliation by client_ref finds the job, so exactly one remote job exists; cancellation;
 * outputs land in the CAS with sha256 and as synthetic media assets; emergency stop blocks submits.
 */
import { generationGuardian } from '../helpers/signers.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, asOperator } from '../helpers/db.js';
import { approvedBrief } from '../helpers/chain.js';
import { createAccount, getAccount } from '../../guardian/budgets/ledger.js';
import { cancelGeneration, planGeneration, pollGeneration, reconcileUnknown, submitGeneration, routeModel, type GenerationRequest } from '../../engines/production/generation.js';
import { JsonGenerationAdapter } from '../../integrations/generation/json-api-adapter.js';
import { startFakeGenProvider } from '../fixtures/fake-gen-provider.js';
import { readVerified } from '../../infrastructure/storage/cas.js';

let pool: Pool; let S: { tenantId: string; brandId: string }; let leaf = ''; let fake: Awaited<ReturnType<typeof startFakeGenProvider>>; let ad: JsonGenerationAdapter;
const cas = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-gen-cas-'));
let BRIEF = '';
beforeAll(async () => {
  pool = appPool(4); S = await freshBrand(pool, 'gen'); BRIEF = await approvedBrief(pool, S); const now = new Date(Date.now() - 60_000); const end = new Date(Date.now() + 86_400_000);
  const root = await createAccount(pool, { tenantId: S.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 10_000, periodStart: now, periodEnd: end });
  const prov = await createAccount(pool, { tenantId: S.tenantId }, { parentId: root, scopeKind: 'provider', scopeRef: 'fakegen', currency: 'USD', limitMinor: 5_000, periodStart: now, periodEnd: end });
  leaf = await createAccount(pool, S, { parentId: prov, scopeKind: 'brand', scopeRef: S.brandId, currency: 'USD', limitMinor: 300, periodStart: now, periodEnd: end });
  fake = await startFakeGenProvider();
  ad = new JsonGenerationAdapter({ provider: 'fakegen', base: fake.base, token: async () => 'test-token', allowHosts: [], allowLoopback: true, timeoutMs: 1500, minorPerCredit: 5, currency: 'USD' });
});
afterAll(async () => { await fake.close(); await pool.end(); });
const req = (p: Partial<GenerationRequest> = {}): GenerationRequest => ({ kind: 'image', prompt: `Studio product shot of a reactive jacket, macro texture ${Math.random()}`, aspectRatio: '9:16', seed: 7, ...p });
const B = () => ({ tenantId: S.tenantId, brandId: S.brandId });
const refs = () => Buffer.alloc(0);

describe('generation orchestration (fake provider over HTTP)', () => {
  it('routing: constraints, deprecated/cost rejection with rationale; unmeasured → cheapest; measured quality wins', async () => {
    const caps = await ad.capabilities();
    const r = routeModel(caps, { kind: 'video', aspectRatio: '9:16', durationS: 5, referenceImages: 1, maxCostMinor: 1000 }, req({ kind: 'video', durationS: 5 }));
    expect(r.model?.model).toBe('vid-std'); expect(r.rationale.rejected).toMatchObject({ 'fakegen/vid-old': 'deprecated', 'fakegen/img-fast': 'kind' });
    expect(routeModel(caps, { kind: 'video', aspectRatio: '9:16', durationS: 5, referenceImages: 1, maxCostMinor: 100 }, req()).model).toBeNull();     // budget cap
    expect(routeModel(caps, { kind: 'image', aspectRatio: '9:16', referenceImages: 1, maxCostMinor: 1000 }, req()).model?.model).toBe('img-fast');    // exploration: cheapest
    const measured = caps.map(c => ({ ...c, measuredQuality: c.model === 'img-pro' ? 0.9 : c.model === 'img-fast' ? 0.6 : null }));
    expect(routeModel(measured, { kind: 'image', aspectRatio: '9:16', referenceImages: 1, maxCostMinor: 1000, minQuality: 0.8 }, req()).model?.model).toBe('img-pro');
  });
  it('happy path: reserve → submit → poll → outputs in CAS + media_assets → settled with provider cost', async () => {
    const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    expect(p).toMatchObject({ status: 'PLANNED', model: 'img-fast', estimatedMinor: 10 });
    const again = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: (await withScope(pool, B(), c => c.query(`SELECT request FROM oge.generation_jobs WHERE id=$1`, [p.jobId]))).rows[0].request, leafAccountId: leaf, briefId: BRIEF });
    expect(again.jobId).toBe(p.jobId);                                                            // idempotent plan
    expect((await getAccount(pool, B(), leaf))!.reservedMinor).toBe(10);
    expect(await submitGeneration(pool, B(), p.jobId!, ad, refs)).toMatchObject({ status: 'SUBMITTED' });
    expect((await submitGeneration(pool, B(), p.jobId!, ad, refs)).status).toBe('NOT_SUBMITTABLE');   // no double submit
    expect((await pollGeneration(pool, B(), p.jobId!, ad, { casRoot: cas, guardian: generationGuardian(ad) })).status).toBe('RUNNING');
    const done = await pollGeneration(pool, B(), p.jobId!, ad, { casRoot: cas, guardian: generationGuardian(ad) });
    expect(done.status).toBe('SUCCEEDED');
    const out = (done as { outputs: { sha256: string }[] }).outputs[0]!;
    expect(readVerified(S.tenantId, S.brandId, out.sha256, cas).subarray(0, 4).toString('hex')).toBe('89504e47');
    const asset = (await withScope(pool, B(), c => c.query(`SELECT origin, synthetic FROM oge.media_assets WHERE sha256=$1`, [out.sha256]))).rows[0];
    expect(asset).toEqual({ origin: 'ai_generated', synthetic: true });
    const acct = (await getAccount(pool, B(), leaf))!; expect(acct.reservedMinor).toBe(0); expect(acct.settledMinor).toBe(10);
  });
  it('invalid request never reaches the provider; content-policy rejection releases the reservation', async () => {
    const n = fake.log.filter(l => l.startsWith('POST /v1/generations')).length;
    const bad = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req({ prompt: 'short' }), leafAccountId: leaf, briefId: BRIEF });
    expect(bad.status).toBe('INVALID');
    const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req({ prompt: 'a forbidden-content request for testing' }), leafAccountId: leaf, briefId: BRIEF });
    expect(await submitGeneration(pool, B(), p.jobId!, ad, refs)).toMatchObject({ status: 'REJECTED', code: 'content_policy' });
    expect(fake.log.filter(l => l.startsWith('POST /v1/generations')).length).toBe(n + 1);
    expect((await getAccount(pool, B(), leaf))!.reservedMinor).toBe(0);
  });
  it('429 → retry later honouring Retry-After; expired auth → terminal, no hammering', async () => {
    const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    fake.faults.rateLimitNext = 1; fake.faults.retryAfterS = 120;
    expect(await submitGeneration(pool, B(), p.jobId!, ad, refs)).toMatchObject({ status: 'RETRY_LATER', code: 'rate_limited' });
    expect((await submitGeneration(pool, B(), p.jobId!, ad, refs)).status).toBe('NOT_SUBMITTABLE');   // not_before in the future
    const nb = (await withScope(pool, B(), c => c.query(`SELECT not_before FROM oge.generation_jobs WHERE id=$1`, [p.jobId]))).rows[0].not_before;
    expect(+nb - Date.now()).toBeGreaterThan(100_000);
    const q = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    fake.faults.authExpired = true;
    expect(await submitGeneration(pool, B(), q.jobId!, ad, refs)).toMatchObject({ status: 'FAILED', code: 'auth' });
    fake.faults.authExpired = false;
  });
  it('ambiguous submit (5xx after creation, or hang): UNKNOWN_REMOTE, never resubmitted; reconcile finds the single remote job', async () => {
    for (const fault of ['failAfterCreate', 'hangAfterCreate'] as const) {
      const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
      fake.faults[fault] = 1;
      expect((await submitGeneration(pool, B(), p.jobId!, ad, refs)).status).toBe('UNKNOWN_REMOTE');
      expect((await submitGeneration(pool, B(), p.jobId!, ad, refs)).status).toBe('NOT_SUBMITTABLE');
      expect(await reconcileUnknown(pool, B(), p.jobId!, ad)).toBe('FOUND');
      const key = (await withScope(pool, B(), c => c.query(`SELECT idempotency_key FROM oge.generation_jobs WHERE id=$1`, [p.jobId]))).rows[0].idempotency_key;
      expect([...fake.jobs.values()].filter(j => j.clientRef === key)).toHaveLength(1);           // exactly one remote job
      await pollGeneration(pool, B(), p.jobId!, ad, { casRoot: cas, guardian: generationGuardian(ad) }); expect((await pollGeneration(pool, B(), p.jobId!, ad, { casRoot: cas, guardian: generationGuardian(ad) })).status).toBe('SUCCEEDED');
    }
  });
  it('cancellation: in time → CANCELLED + released; failed job with 0 cost → released; emergency stop blocks submit', async () => {
    const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    await submitGeneration(pool, B(), p.jobId!, ad, refs);
    expect(await cancelGeneration(pool, B(), p.jobId!, ad)).toBe('REQUESTED');
    expect((await pollGeneration(pool, B(), p.jobId!, ad, { casRoot: cas, guardian: generationGuardian(ad) })).status).toBe('CANCELLED');
    fake.faults.failJobs = true;
    const f = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    await submitGeneration(pool, B(), f.jobId!, ad, refs); await pollGeneration(pool, B(), f.jobId!, ad, { casRoot: cas, guardian: generationGuardian(ad) });
    expect((await pollGeneration(pool, B(), f.jobId!, ad, { casRoot: cas, guardian: generationGuardian(ad) })).status).toBe('FAILED');
    fake.faults.failJobs = false;
    // only still-pending work holds budget (the rate-limited job waiting for Retry-After); every finished job is settled/released
    const pending = (await withScope(pool, B(), c => c.query(`SELECT coalesce(sum(estimated_minor),0)::int s FROM oge.generation_jobs WHERE status IN ('PLANNED','SUBMITTED','RUNNING')`))).rows[0].s;
    expect(pending).toBe(10); expect((await getAccount(pool, B(), leaf))!.reservedMinor).toBe(pending);
    await withScope(pool, { tenantId: S.tenantId }, c => c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'brand',$2,'test','operator')`, [S.tenantId, S.brandId]));
    const s = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    expect((await submitGeneration(pool, B(), s.jobId!, ad, refs)).status).toBe('NOT_SUBMITTABLE');
    await asOperator({ tenantId: S.tenantId }, c => c.query(`UPDATE oge.stops SET active=false WHERE tenant_id=$1`, [S.tenantId]));   // lifting a stop is an operator act (0035)
  });
  it('budget exhaustion → WAIT_BUDGET, nothing submitted', async () => {
    const caps = { kind: 'video' as const, aspectRatio: '9:16', durationS: 5, referenceImages: 0, maxCostMinor: 1000 };
    const r: string[] = [];
    for (let i = 0; i < 2; i++) r.push((await planGeneration(pool, B(), { adapter: ad, requirement: caps, request: req({ kind: 'video', durationS: 5, seed: undefined }), leafAccountId: leaf, briefId: BRIEF })).status);
    expect(r).toEqual(['PLANNED', 'WAIT_BUDGET']);                                                 // 200 + 200 > 300 limit
  });
});

describe('autonomous operation: the worker runtime drives generation jobs to completion without supervision', () => {
  it('runner + generation_tick schedule: planned jobs of two brands are submitted, polled, stored and settled', async () => {
    const { Runner } = await import('../../apps/worker/runner.js');
    const { builtinHandlers, GEN_ADAPTERS, GEN_GUARDIAN } = await import('../../apps/worker/handlers.js');
    const t = await freshBrand(pool, 'gen-run'); const now = new Date(Date.now() - 60_000); const end = new Date(Date.now() + 86_400_000);
    const root = await createAccount(pool, { tenantId: t.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 10_000, periodStart: now, periodEnd: end });
    const b2 = (await withScope(pool, { tenantId: t.tenantId }, c => c.query(`INSERT INTO oge.brands(tenant_id, slug, name, default_currency, timezone) VALUES ($1,'second-brand','Second','EUR','Europe/Berlin') RETURNING id`, [t.tenantId]))).rows[0].id as string;
    const ids: string[] = [];
    for (const brandId of [t.brandId, b2]) {
      const leafB = await createAccount(pool, { tenantId: t.tenantId, brandId }, { parentId: root, scopeKind: 'brand', scopeRef: brandId, currency: 'USD', limitMinor: 500, periodStart: now, periodEnd: end });
      const bb = await approvedBrief(pool, { tenantId: t.tenantId, brandId });
      for (let i = 0; i < 2; i++) ids.push((await planGeneration(pool, { tenantId: t.tenantId, brandId }, { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leafB, briefId: bb })).jobId!);
    }
    GEN_ADAPTERS.fakegen = ad; GEN_GUARDIAN.api = generationGuardian(ad); process.env.OGE_CAS_ROOT = cas;   // test outputs never enter the real media store
    try {
      const r = new Runner(pool, { tenantId: t.tenantId, handlers: builtinHandlers(), schedules: [{ name: 'gen', everyMs: 400, kind: 'generation_tick', operation: 'generation' }], pollMs: 100 });
      const p = r.run();
      const t0 = Date.now();
      while (Date.now() - t0 < 30_000) {
        const n = (await withScope(pool, { tenantId: t.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.generation_jobs WHERE status='SUCCEEDED'`))).rows[0].n;
        if (n === 4) break; await new Promise(x => setTimeout(x, 200));
      }
      r.stop(); await p;
    } finally { delete GEN_ADAPTERS.fakegen; GEN_GUARDIAN.api = undefined; delete process.env.OGE_CAS_ROOT; }
    const st = (await withScope(pool, { tenantId: t.tenantId }, c => c.query(`SELECT brand_id, status, actual_minor FROM oge.generation_jobs ORDER BY brand_id`))).rows;
    expect(st.map(x => x.status)).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED']);
    const assets = (await withScope(pool, { tenantId: t.tenantId }, c => c.query(`SELECT brand_id, count(*)::int n FROM oge.media_assets GROUP BY brand_id ORDER BY brand_id`))).rows;
    expect(assets.map(a => a.n)).toEqual([2, 2]);                                                    // each brand's outputs stay with that brand
  }, 60_000);
});

describe('security review follow-ups (generation)', () => {
  it('a brand-scoped process cannot forge results: no SUCCEEDED insert, no skipped states, no negative cost, no outputs before success', async () => {
    const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    const q = (sql: string, a: unknown[] = []) => withScope(pool, B(), c => c.query(sql, a));
    await expect(q(`INSERT INTO oge.generation_jobs(tenant_id, brand_id, provider, model, kind, request, request_sha256, idempotency_key, estimated_minor, currency, status, creative_brief_id) VALUES ($1,$2,'fakegen','img-fast','image','{}',$3,$4,1,'USD','SUCCEEDED',$5)`, [S.tenantId, S.brandId, 'a'.repeat(64), 'b'.repeat(64), BRIEF])).rejects.toThrow(/created PLANNED/);   // with a valid brief: the state guard itself refuses
    await expect(q(`UPDATE oge.generation_jobs SET status='SUCCEEDED' WHERE id=$1`, [p.jobId])).rejects.toThrow(/illegal generation transition/);
    await expect(q(`UPDATE oge.generation_jobs SET outputs='[{"sha256":"x"}]' WHERE id=$1`, [p.jobId])).rejects.toThrow(/outputs only on success/);
    await expect(q(`UPDATE oge.generation_jobs SET estimated_minor=0 WHERE id=$1`, [p.jobId])).rejects.toThrow(/immutable/);
    // generated bytes can never be re-registered as owned footage
    const done = (await withScope(pool, B(), c => c.query(`SELECT outputs FROM oge.generation_jobs WHERE status='SUCCEEDED' LIMIT 1`))).rows[0].outputs[0];
    await expect(q(`UPDATE oge.media_assets SET synthetic=false, origin='owned_footage' WHERE sha256=$1`, [done.sha256])).rejects.toThrow(/immutable/);
  });
  it('provider 404 → UNKNOWN_REMOTE (reservation kept, never re-planned); stale SUBMITTING → UNKNOWN_REMOTE', async () => {
    const { recoverStaleSubmits } = await import('../../engines/production/generation.js');
    const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    await submitGeneration(pool, B(), p.jobId!, ad, refs);
    const rid = (await withScope(pool, B(), c => c.query(`SELECT remote_id FROM oge.generation_jobs WHERE id=$1`, [p.jobId]))).rows[0].remote_id;
    fake.jobs.delete(rid);
    expect((await pollGeneration(pool, B(), p.jobId!, ad, { casRoot: cas, guardian: generationGuardian(ad) })).status).toBe('UNKNOWN_REMOTE');
    expect(await reconcileUnknown(pool, B(), p.jobId!, ad)).toBe('STILL_UNKNOWN');
    const q2 = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    await withScope(pool, B(), c => c.query(`UPDATE oge.generation_jobs SET status='SUBMITTING' WHERE id=$1`, [q2.jobId]));   // worker died here
    expect(await recoverStaleSubmits(pool, { tenantId: S.tenantId }, 0)).toBeGreaterThanOrEqual(1);
    expect((await withScope(pool, B(), c => c.query(`SELECT status FROM oge.generation_jobs WHERE id=$1`, [q2.jobId]))).rows[0].status).toBe('UNKNOWN_REMOTE');
  });
  it('H5: pass-through extras are closed by default — cost-bearing keys (quantity, quality) never reach the provider', async () => {
    const before = fake.jobs.size; const seen: unknown[] = [];
    const spy = new JsonGenerationAdapter({ ...(ad as unknown as { o: ConstructorParameters<typeof JsonGenerationAdapter>[0] }).o });
    const orig = (spy as unknown as { call: (m: string, p: string, b?: unknown) => Promise<unknown> }).call.bind(spy);
    (spy as unknown as { call: (m: string, p: string, b?: unknown) => Promise<unknown> }).call = (m, p, b) => { if (m === 'POST') seen.push(b); return orig(m, p, b); };
    const p = await planGeneration(pool, B(), { adapter: spy, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req({ extra: { quantity: 50, quality: 'ultra', num_outputs: 9 } }), leafAccountId: leaf, briefId: BRIEF });
    await submitGeneration(pool, B(), p.jobId!, spy, refs);
    expect(seen.length).toBe(1); expect(Object.keys(seen[0] as object).filter(k => ['quantity', 'quality', 'num_outputs'].includes(k))).toEqual([]);
    expect(fake.jobs.size).toBe(before + 1);
  });
  it('caller extras cannot override model / client_ref', async () => {
    const before = fake.jobs.size;
    const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req({ extra: { model: 'vid-std', client_ref: 'evil' } }), leafAccountId: leaf, briefId: BRIEF });
    await submitGeneration(pool, B(), p.jobId!, ad, refs);
    const j = [...fake.jobs.values()].slice(before)[0]!; expect(j.model).toBe('img-fast'); expect(j.clientRef).not.toBe('evil');
  });
});
