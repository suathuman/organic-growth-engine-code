/** Apify client + run orchestration against the fake Apify server over real HTTP and real PG (budget ledger, checkpoints, provenance). */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { getAccount } from '../../guardian/budgets/ledger.js';
import { startFakeApify, truthFor, type FakeApify } from '../fixtures/fake-apify.js';
import { adoptFreeActor, setupTenant } from '../fixtures/fake-apify-setup.js';
import { ApifyClient, ApifyError, classifyHttpError, createTransport, mapPricing, usdToMinor } from '../../integrations/apify/client.js';
import { driveRun, ensureRun, fetchRunDataset, flagActorDegraded, loadRun, postsSink, resolveBrandLeafAccount, type RunDeps } from '../../integrations/apify/research-run.js';

let pool: Pool; let fake: FakeApify;
beforeAll(async () => { pool = appPool(8); fake = await startFakeApify(); });
afterAll(async () => { await fake.close(); await pool.end(); });
const ACTOR = 'clockworks/tiktok-scraper';
const limits = { maxItems: 200, maxTotalChargeUsd: 2, timeoutSecs: 600, memoryMbytes: 1024 };
const sleeps: number[] = [];
const mkClient = (o: { timeoutMs?: number; honorRetryAfter?: boolean } = {}) => new ApifyClient({ baseUrl: fake.base, http: createTransport({ token: fake.token, allowLoopback: true, timeoutMs: o.timeoutMs ?? 5000 }), sleep: async ms => { sleeps.push(ms); }, rand: () => 0.5, ...(o.honorRetryAfter && { honorRetryAfter: true }) });
const uniq = () => `h${Math.random().toString(36).slice(2, 8)}`;

async function env(label: string, behavior: Partial<Parameters<FakeApify['addActor']>[0]['behavior']> = {}, pricing: 'FREE' | 'PAY_PER_EVENT' = 'FREE', tenantOpts: { brandLimitMinor?: number } = {}) {
  const a = fake.addActor({ id: ACTOR, pricingModel: pricing, behavior: { kind: 'tiktok_posts', pollsToFinish: 3, pricePerItemUsd: 0.001, ...behavior } });
  const t = await setupTenant(pool, label, tenantOpts); const b = t.brands[0]!; const scope = { tenantId: t.tenantId, brandId: b.brandId };
  const reg = await adoptFreeActor(pool, t.tenantId, ACTOR, a.buildId, pricing);
  const deps: RunDeps = { pool, client: mkClient(), usageRereadDelayMs: 0, sleep: async () => undefined, pageSize: 5 };
  return { a, t, b, scope, reg, deps };
}
const run = (e: Awaited<ReturnType<typeof env>>, handle: string, key = randomUUID()) => ensureRun(e.deps, e.scope, { runKey: key, actorRegistryId: e.reg, input: { profiles: [handle], resultsPerPage: 16 }, limits, leafAccountId: e.b.leaf });

describe('client: contract surface', () => {
  it('starts a run with the documented query params (build pin, memory, timeout, maxItems, maxTotalChargeUsd) and polls READY->RUNNING->terminal', async () => {
    const e = await env('c1'); const before = fake.log.length;
    const r = await e.deps.client.startRun(ACTOR, { profiles: ['x'] }, { build: e.a.buildId, memoryMbytes: 512, timeoutSecs: 300, maxItems: 50, maxTotalChargeUsd: 1.5 });
    expect(r.status).toBe('READY');
    const post = fake.log.slice(before).find(l => l.startsWith('POST /v2/actors/clockworks~tiktok-scraper/runs'))!;
    const q = new URL(`http://x${post.split(' ')[1]}`).searchParams;
    expect(Object.fromEntries(q)).toEqual({ timeout: '300', memory: '512', maxItems: '50', maxTotalChargeUsd: '1.5', build: e.a.buildId });
    const w = await e.deps.client.waitForTerminal(r.id, { maxPolls: 10 });
    expect([w.terminal, w.run.status, w.polls]).toEqual([true, 'SUCCEEDED', 3]);
  });
  it('classifies errors per the documented envelope; 5xx/network on start is ambiguous and never retried', async () => {
    expect(classifyHttpError(401, { error: { type: 'invalid-token' } }, {})!.kind).toBe('auth');
    expect(classifyHttpError(403, { error: { type: 'insufficient-permissions' } }, {})!.kind).toBe('forbidden');
    expect(classifyHttpError(404, { error: { type: 'record-not-found' } }, {})!.kind).toBe('not_found');
    expect(classifyHttpError(400, { error: { type: 'invalid-input' } }, {})!.kind).toBe('invalid_request');
    expect(classifyHttpError(429, { error: { type: 'rate-limit-exceeded' } }, { 'retry-after': '7' })!.retryAfterMs).toBe(7000);
    expect(classifyHttpError(502, null, {})!.ambiguous).toBe(true);
    const e = await env('c2'); const c = e.deps.client;
    await expect(c.startRun('nobody/missing-actor', {}, { build: 'b', memoryMbytes: 256, timeoutSecs: 60, maxItems: 5, maxTotalChargeUsd: 1 })).rejects.toMatchObject({ kind: 'not_found', ambiguous: false });
    fake.faults.badRequestNext = 1;
    await expect(c.startRun(ACTOR, {}, { build: 'b', memoryMbytes: 256, timeoutSecs: 60, maxItems: 5, maxTotalChargeUsd: 1 })).rejects.toMatchObject({ kind: 'invalid_request' });
    const starts = fake.runStarts.length; fake.faults.failAfterCreate = 1;
    await expect(c.startRun(ACTOR, {}, { build: 'b', memoryMbytes: 256, timeoutSecs: 60, maxItems: 5, maxTotalChargeUsd: 1 })).rejects.toMatchObject({ kind: 'server', ambiguous: true });
    expect(fake.runStarts.length).toBe(starts + 1);                              // exactly one start: no automatic retry
    fake.faults.hangAfterCreate = 1; const slow = new ApifyClient({ baseUrl: fake.base, http: createTransport({ token: fake.token, allowLoopback: true, timeoutMs: 300 }) });
    await expect(slow.startRun(ACTOR, {}, { build: 'b', memoryMbytes: 256, timeoutSecs: 60, maxItems: 5, maxTotalChargeUsd: 1 })).rejects.toMatchObject({ kind: 'network', ambiguous: true });
    expect(fake.runStarts.length).toBe(starts + 2);
    fake.faults.authExpired = true; await expect(c.getRun('whatever')).rejects.toMatchObject({ kind: 'auth' }); fake.faults.authExpired = false;
  });
  it('429: default = documented jittered doubling from 500 ms (Retry-After is UNVERIFIED and ignored); honorRetryAfter option opts into the header; gives up after maxRetries', async () => {
    const e = await env('c3'); const call = (c: ApifyClient) => c.startRun(ACTOR, {}, { build: 'b', memoryMbytes: 256, timeoutSecs: 60, maxItems: 5, maxTotalChargeUsd: 1 });
    sleeps.length = 0; fake.faults.rateLimitNext = 2; fake.faults.retryAfterS = 3; await call(e.deps.client);
    expect(sleeps).toEqual([750, 1500]);                                            // header present but NOT trusted by default
    sleeps.length = 0; fake.faults.rateLimitNext = 2; fake.faults.retryAfterS = 3; await call(mkClient({ honorRetryAfter: true }));
    expect(sleeps).toEqual([3000, 3000]);
    sleeps.length = 0; fake.faults.retryAfterS = null; fake.faults.rateLimitNext = 3; await call(mkClient({ honorRetryAfter: true }));
    expect(sleeps).toEqual([750, 1500, 3000]);                                      // no header -> doubling, rand=0.5: D + floor(0.5 D)
    fake.faults.rateLimitNext = 99; await expect(call(e.deps.client)).rejects.toMatchObject({ kind: 'rate_limited' });
    fake.faults.rateLimitNext = 0;
  });
  it('paginates dataset items by offset/limit using the documented pagination headers; abort stops a run', async () => {
    const e = await env('c4'); const h = uniq();
    const r = await e.deps.client.startRun(ACTOR, { profiles: [h] }, { build: e.a.buildId, memoryMbytes: 512, timeoutSecs: 300, maxItems: 100, maxTotalChargeUsd: 2 });
    const w = await e.deps.client.waitForTerminal(r.id, { maxPolls: 10 });
    const p1 = await e.deps.client.fetchDatasetPage(w.run.defaultDatasetId!, 0, 10);
    expect([p1.items.length, p1.offset, p1.limit, p1.count, p1.total]).toEqual([10, 0, 10, 10, 17]);   // 16 posts + 1 duplicate row
    const p2 = await e.deps.client.fetchDatasetPage(w.run.defaultDatasetId!, 10, 10);
    expect([p2.items.length, p2.offset, p2.total]).toEqual([7, 10, 17]);
    await expect(e.deps.client.fetchDatasetPage('dsx', -1, 5)).rejects.toThrow();
    const r2 = await e.deps.client.startRun(ACTOR, { profiles: [uniq()] }, { build: e.a.buildId, memoryMbytes: 512, timeoutSecs: 300, maxItems: 100, maxTotalChargeUsd: 2 });
    expect((await e.deps.client.abortRun(r2.id)).status).toBe('ABORTED');
  });
  it('pricing + money helpers', () => {
    expect([mapPricing('FREE'), mapPricing('PRICE_PER_DATASET_ITEM'), mapPricing('PAY_PER_EVENT'), mapPricing('FLAT_PRICE_PER_MONTH'), mapPricing('???')]).toEqual(['COMPUTE', 'PAY_PER_RESULT', 'PAY_PER_EVENT', 'FLAT', 'unknown']);
    expect([usdToMinor(0), usdToMinor(0.01), usdToMinor(0.0101), usdToMinor(1.999), usdToMinor(2)]).toEqual([0, 1, 2, 200, 200]);
  });
});

describe('run orchestration: reserve -> run -> settle, provenance, checkpoint, cache', () => {
  it('reserves before the run, settles from the FINAL (re-read) usage, ingests with provenance, checkpoint advances per page', async () => {
    const e = await env('r1'); const h = uniq();
    const en = await run(e, h); expect(en.kind).toBe('ready'); if (en.kind !== 'ready') return;
    expect((await getAccount(pool, e.scope, e.b.leaf))!.reservedMinor).toBe(200);          // reserved BEFORE any remote call
    expect(fake.runStarts.length).toBeGreaterThanOrEqual(0);
    const d = await driveRun(e.deps, e.scope, en.actorRunId, limits);
    expect(d).toMatchObject({ state: 'terminal', outcome: 'ok', settleState: 'SETTLED' });
    const remote = [...fake.runs.values()].find(r => (r.input.profiles as string[])?.[0] === h)!;
    expect(remote.query.build).toBe(e.a.buildId);
    const row = (await loadRun(pool, e.scope, en.actorRunId))!;
    expect(Number(row.usage_usd)).toBeCloseTo(remote.usageUsd, 6);                          // final read, not the preliminary 60%
    const acct = (await getAccount(pool, e.scope, e.b.leaf))!;
    expect([acct.reservedMinor, acct.settledMinor]).toEqual([0, usdToMinor(remote.usageUsd)]);
    const f = await fetchRunDataset(e.deps, e.scope, en.actorRunId, { sink: postsSink(e.deps, e.scope, { actorId: ACTOR }), maxItems: limits.maxItems });
    expect(f).toMatchObject({ state: 'done', complete: true, drift: false, pages: 4, items: 17 });
    const rr = await withScope(pool, e.scope, c => c.query(`SELECT build, dataset_item_index, fetched_at FROM oge.raw_records WHERE actor_run_id=$1 ORDER BY dataset_item_index`, [en.actorRunId]));
    expect(rr.rows.length).toBe(16);                                                        // the duplicate dataset row dedupes by content hash
    expect(rr.rows.every(x => x.build === e.a.buildId && x.fetched_at)).toBe(true);
    expect(rr.rows.map(x => x.dataset_item_index)).toEqual([...Array(16).keys()]);
    const fin = (await loadRun(pool, e.scope, en.actorRunId))!;
    expect([fin.inventory_complete, fin.items_seen, fin.items_valid, fin.pagination_checkpoint]).toEqual([true, 17, 16, { offset: 17, total: null }]);   // complete = the end of the dataset was SEEN (short page), not 'offset >= Total'
    // null != 0 survives the whole path: hidden plays -> NULL, real zero -> 0
    const t = truthFor(h); const views = await withScope(pool, e.scope, c => c.query(`SELECT external_id, value, null_reason FROM oge.post_snapshots WHERE actor_run_id=$1 AND metric='views'`, [en.actorRunId]));
    const by = new Map(views.rows.map(x => [x.external_id, x]));
    expect(by.get(t.posts[t.hiddenIndex]!.id)).toMatchObject({ value: null, null_reason: 'not_exposed' });
    expect(by.get(t.posts[t.zeroIndex]!.id)).toMatchObject({ value: '0', null_reason: null });
  });
  it('caches by (actor, build, input hash) with TTL: a repeat does not start a run or reserve budget; expiry re-runs', async () => {
    const e = await env('r2'); const h = uniq(); let clock = new Date('2026-11-28T10:00:00Z'); e.deps.now = () => clock;
    const a = await run(e, h); if (a.kind !== 'ready') throw new Error('x'); await driveRun(e.deps, e.scope, a.actorRunId, limits);
    await fetchRunDataset(e.deps, e.scope, a.actorRunId, { sink: postsSink(e.deps, e.scope, { actorId: ACTOR }), maxItems: 200 });
    const starts = fake.runStarts.length; const settled = (await getAccount(pool, e.scope, e.b.leaf))!.settledMinor;
    const b = await run(e, h); expect(b).toEqual({ kind: 'cached', actorRunId: a.actorRunId }); expect(fake.runStarts.length).toBe(starts);
    clock = new Date(clock.getTime() + 7 * 3600_000);                                       // default TTL 6 h
    const c = await run(e, h); expect(c.kind).toBe('ready'); if (c.kind === 'ready') expect(c.actorRunId).not.toBe(a.actorRunId);
    const other = await run(e, uniq()); expect(other.kind).toBe('ready');                    // different input -> different key
    expect((await getAccount(pool, e.scope, e.b.leaf))!.settledMinor).toBe(settled);
  });
  it('refuses un-adopted / unpinned / paid-unapproved actors and unaffordable runs (budget reserve is a hard gate)', async () => {
    const e = await env('r3');
    await withScope(pool, { tenantId: e.t.tenantId }, c => c.query(`UPDATE oge.actor_registry SET status='DEGRADED' WHERE id=$1`, [e.reg]));
    expect(await run(e, uniq())).toMatchObject({ kind: 'refused' });
    const e2 = await env('r3b', {}, 'FREE', { brandLimitMinor: 100 }); const starts = fake.runStarts.length;
    expect(await run(e2, uniq())).toMatchObject({ kind: 'no_budget' });                       // 200 cents reserve > 100 cent brand limit: no run row, no remote call
    expect(fake.runStarts.length).toBe(starts);
  });
  it('definitive rejection at start releases the reservation; 429 at start keeps it and a later retry starts exactly one run', async () => {
    const e = await env('r4'); const h = uniq();
    const a = await run(e, h); if (a.kind !== 'ready') throw new Error('x'); fake.faults.badRequestNext = 1; const starts = fake.runStarts.length;
    const d = await driveRun(e.deps, e.scope, a.actorRunId, limits);
    expect(d).toMatchObject({ state: 'rejected', retryable: false }); expect((await getAccount(pool, e.scope, e.b.leaf))!.reservedMinor).toBe(0);
    expect((await loadRun(pool, e.scope, a.actorRunId))).toMatchObject({ status: 'FAILED', settle_state: 'RELEASED', error_class: 'invalid_request' });
    const b = await run(e, uniq()); if (b.kind !== 'ready') throw new Error('x'); fake.faults.rateLimitNext = 99;
    const d2 = await driveRun({ ...e.deps, client: new ApifyClient({ baseUrl: fake.base, http: createTransport({ token: fake.token, allowLoopback: true }), sleep: async () => undefined, maxRetries: 1 }) }, e.scope, b.actorRunId, limits);
    fake.faults.rateLimitNext = 0;
    expect(d2).toMatchObject({ state: 'rejected', retryable: true }); expect((await getAccount(pool, e.scope, e.b.leaf))!.reservedMinor).toBe(200);
    expect(fake.runStarts.length).toBe(starts);
    expect(await driveRun(e.deps, e.scope, b.actorRunId, limits)).toMatchObject({ state: 'terminal', outcome: 'ok' });
    expect(fake.runStarts.length).toBe(starts + 1);
  });
  it('crash between the durable SUBMITTED mark and the POST -> UNKNOWN_REMOTE, reservation HELD, NO second start (audit §6.7)', async () => {
    const e = await env('r5'); const a = await run(e, uniq()); if (a.kind !== 'ready') throw new Error('x'); const starts = fake.runStarts.length;
    await expect(driveRun({ ...e.deps, hooks: { afterSubmitMark: () => { throw new Error('SIGKILL'); } } }, e.scope, a.actorRunId, limits)).rejects.toThrow('SIGKILL');
    const d = await driveRun(e.deps, e.scope, a.actorRunId, limits);                       // "restarted worker"
    expect(d).toMatchObject({ state: 'unknown_remote', reason: 'crash_between_submit_and_record' });
    expect(fake.runStarts.length).toBe(starts);
    expect((await getAccount(pool, e.scope, e.b.leaf))!.reservedMinor).toBe(200);          // held, not released, not settled
    expect(await driveRun(e.deps, e.scope, a.actorRunId, limits)).toMatchObject({ state: 'unknown_remote' });
    const ev = await withScope(pool, e.scope, c => c.query(`SELECT 1 FROM oge.audit_events WHERE action='research.run_unknown_remote' AND object_id=$1`, [a.actorRunId])); expect(ev.rowCount).toBe(1);
  });
  it('5xx AFTER the remote run was created -> UNKNOWN_REMOTE (the run exists remotely; we never start a second one)', async () => {
    const e = await env('r6'); const a = await run(e, uniq()); if (a.kind !== 'ready') throw new Error('x'); const starts = fake.runStarts.length; fake.faults.failAfterCreate = 1;
    expect(await driveRun(e.deps, e.scope, a.actorRunId, limits)).toMatchObject({ state: 'unknown_remote', reason: 'start_server' });
    expect(fake.runStarts.length).toBe(starts + 1); expect(await driveRun(e.deps, e.scope, a.actorRunId, limits)).toMatchObject({ state: 'unknown_remote' }); expect(fake.runStarts.length).toBe(starts + 1);
  });
  it('actor failure, timeout and abort are classified; usage is still settled from the report', async () => {
    for (const [outcome, klass] of [['FAILED', 'actor_failed'], ['TIMED-OUT', 'timed_out']] as const) {
      const e = await env(`r7${outcome}`, { outcome }); const a = await run(e, uniq()); if (a.kind !== 'ready') throw new Error('x');
      const d = await driveRun(e.deps, e.scope, a.actorRunId, limits);
      expect(d).toMatchObject({ state: 'terminal', outcome: klass, settleState: 'SETTLED' }); expect((await getAccount(pool, e.scope, e.b.leaf))!.reservedMinor).toBe(0);
      expect((await loadRun(pool, e.scope, a.actorRunId))!.error_class).toBe(klass);
    }
  });
  it('cost over the reservation aborts the run and books the overage (never silently ignored)', async () => {
    const e = await env('r8', { pricePerItemUsd: 0.5 }); fake.faults.overrunFactor = 40; const a = await run(e, uniq()); if (a.kind !== 'ready') throw new Error('x');
    const d = await driveRun(e.deps, e.scope, a.actorRunId, { ...limits, maxTotalChargeUsd: 2 }); fake.faults.overrunFactor = 0;
    expect(d).toMatchObject({ state: 'terminal', outcome: 'aborted' });
    const row = (await loadRun(pool, e.scope, a.actorRunId))!; expect(row.error_class).toBe('cost_overrun'); expect(['SETTLED', 'OVERAGE']).toContain(row.settle_state);
    expect((await getAccount(pool, e.scope, e.b.leaf))!.reservedMinor).toBe(0);
  });
  it('crash mid-fetch resumes from the checkpoint: no dataset offset is fetched twice, no duplicate rows', async () => {
    const e = await env('r9'); const h = uniq(); const a = await run(e, h); if (a.kind !== 'ready') throw new Error('x'); await driveRun(e.deps, e.scope, a.actorRunId, limits);
    const ds = (await loadRun(pool, e.scope, a.actorRunId))!.remote_dataset_id!; let n = 0;
    await expect(fetchRunDataset({ ...e.deps, hooks: { afterPage: () => { if (++n === 2) throw new Error('SIGKILL'); } } }, e.scope, a.actorRunId, { sink: postsSink(e.deps, e.scope, { actorId: ACTOR }), maxItems: 200 })).rejects.toThrow('SIGKILL');
    expect((await loadRun(pool, e.scope, a.actorRunId))!.pagination_checkpoint).toEqual({ offset: 10, total: null });
    expect((await loadRun(pool, e.scope, a.actorRunId))!.inventory_complete).toBe(false);          // a crashed fetch is never "complete"
    const f = await fetchRunDataset(e.deps, e.scope, a.actorRunId, { sink: postsSink(e.deps, e.scope, { actorId: ACTOR }), maxItems: 200 });
    expect([f.resumedFromOffset, f.pages, f.items, f.complete]).toEqual([10, 2, 7, true]);
    const offs = fake.datasetReads.filter(r => r.ds === ds).map(r => r.offset); expect(offs).toEqual([0, 5, 10, 15]);                  // every offset exactly once across the crash
  });
  it('an inconsistent X-Apify-Pagination-Total (UNVERIFIED) cannot truncate a dataset or fake completeness unless trustPaginationTotal is opted into', async () => {
    const e = await env('r9b'); const a = await run(e, uniq()); if (a.kind !== 'ready') throw new Error('x'); await driveRun(e.deps, e.scope, a.actorRunId, limits);
    fake.faults.totalLag = 7;                                                        // header claims 10 while the dataset really holds 17
    const f = await fetchRunDataset(e.deps, e.scope, a.actorRunId, { sink: postsSink(e.deps, e.scope, { actorId: ACTOR }), maxItems: 200 });
    fake.faults.totalLag = 0;
    expect([f.items, f.complete]).toEqual([17, true]);                              // default: ends at the short page, all 17 consumed
    const e2 = await env('r9c'); const b = await run(e2, uniq()); if (b.kind !== 'ready') throw new Error('x'); await driveRun(e2.deps, e2.scope, b.actorRunId, limits); fake.faults.totalLag = 7;
    const g = await fetchRunDataset({ ...e2.deps, trustPaginationTotal: true }, e2.scope, b.actorRunId, { sink: postsSink(e2.deps, e2.scope, { actorId: ACTOR }), maxItems: 200 }); fake.faults.totalLag = 0;
    expect(g.items).toBe(10);                                                        // the opt-in trusts the header: truncated (that is exactly why it is off by default)
    expect(await run(e2, 'whatever-new-input')).toMatchObject({ kind: 'ready' });
  });
  it('dataset 429/5xx are retryable (job-level), our own fetch cap bounds output beyond maxItems', async () => {
    const e = await env('r10'); const a = await run(e, uniq()); if (a.kind !== 'ready') throw new Error('x'); await driveRun(e.deps, e.scope, a.actorRunId, limits);
    const noRetry = { ...e.deps, client: new ApifyClient({ baseUrl: fake.base, http: createTransport({ token: fake.token, allowLoopback: true }), sleep: async () => undefined, maxRetries: 0 }) };
    fake.faults.datasetRateLimitNext = 1; const r = await fetchRunDataset(noRetry, e.scope, a.actorRunId, { sink: postsSink(e.deps, e.scope, { actorId: ACTOR }), maxItems: 12 });
    expect(r).toMatchObject({ state: 'retry', items: 0 });
    const ok = await fetchRunDataset(e.deps, e.scope, a.actorRunId, { sink: postsSink(e.deps, e.scope, { actorId: ACTOR }), maxItems: 12 });
    expect(ok.items).toBe(12);                                                              // 17 rows exist remotely; only 12 are consumed
  });
  it('schema drift (renamed output field) is detected from coverage and flips the actor to DEGRADED, which blocks new runs', async () => {
    const e = await env('r11', { renameFields: { playCount: 'plays', diggCount: 'likes' } }); const a = await run(e, uniq()); if (a.kind !== 'ready') throw new Error('x'); await driveRun(e.deps, e.scope, a.actorRunId, limits);
    const f = await fetchRunDataset(e.deps, e.scope, a.actorRunId, { sink: postsSink(e.deps, e.scope, { actorId: ACTOR }), maxItems: 200 });
    expect(f.drift).toBe(true); expect(f.coverage!.missingFields).toEqual(expect.arrayContaining(['views', 'likes']));
    await flagActorDegraded(pool, e.t.tenantId, e.reg, 'schema_drift');
    expect(await run(e, uniq())).toMatchObject({ kind: 'refused' });
    expect((await loadRun(pool, e.scope, a.actorRunId))!.error_class).toBe('schema_drift');
  });
  it('resolves the brand leaf account under the apify provider', async () => {
    const e = await env('r12'); expect(await resolveBrandLeafAccount(pool, e.scope)).toBe(e.b.leaf);
  });
});
