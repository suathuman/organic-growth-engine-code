import { randomUUID } from 'node:crypto';
/**
 * Provider outage → circuit breaker opens / half-open probe / closes; resource contention (heavy-work cap, storage reserve gate, diagnosis storage pause);
 * all through the production Runner. Failures are injected into the FAKE providers / seeded as failed jobs (setup); the test body never calls an engine.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { Runner } from '../../apps/worker/runner.js';
import { buildRuntime } from '../../apps/worker/launch/registry.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { readHealth } from '../../apps/worker/launch/health.js';
import { setupWorld, startPrincipals, runtimeDeps, seedPublish, pubState, jobOf, until, jobCounts, type Setup } from '../helpers/runtime-world.js';

const pools: Pool[] = []; const closers: (() => Promise<void>)[] = [];
// each test stops ITS runners/fakes before the next one starts (shared afterAll let earlier runners keep working → cross-test interference)
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c().catch(() => undefined); });
afterAll(async () => { for (const p of pools) await p.end(); });
const quiet = { 'generation-1m': 3_600_000, 'production-tick': 3_600_000, 'analytics-15m': 3_600_000, 'commerce-30m': 3_600_000, 'storage-15m': 3_600_000, 'planner-30m': 3_600_000, 'diagnose-5m': 3_600_000 };
const still = { planner: { everyMs: 3_600_000, policy: { maxBriefsPerTick: 0 } } };

describe('provider outage: circuit breaker', () => {
  it('opens after repeated transient failures, stops hitting the provider, defers (no attempt burned), probes ONCE half-open, closes on success; every publication ends verified exactly once', async () => {
    const pool = appPool(8); pools.push(pool); const s = await setupWorld(pool, { brandCount: 1, label: 'rt-outage', accountAgeDays: 45 }); closers.push(() => s.close());
    const b = s.w.brands[0]!; const T = s.w.tenant;
    const rt = await buildRuntime(pool, runtimeDeps(s, { ...still, scheduleOverrides: { ...quiet, 'reconcile-15m': 800 }, breaker: { threshold: 3, cooldownMs: 2500, probeTimeoutMs: 8000 } }));
    const seeded = []; for (let i = 0; i < 5; i++) seeded.push(await seedPublish(pool, s, b, { tag: `o${i}`, enqueueJob: false }));
    b.ig.faults.errorNext = { n: 100_000, status: 503, error: { code: 2, message: 'temporarily unavailable', is_transient: true } };          // the provider is DOWN
    const jobs: string[] = []; for (const r of seeded) jobs.push((await enqueue(pool, b.scope, { kind: 'publish', operation: 'publish_short_video', logicalId: r.logicalEffectKey, revision: 1, payload: r.payload, autonomyClass: 'A2', maxAttempts: 8 })).job.id);
    const runner = new Runner(pool, rt.runnerOptions); const run = runner.run(); closers.push(async () => { runner.stop(); await run; });
    const ev = async () => (await withScope(pool, T, c => c.query(`SELECT action FROM oge.audit_events WHERE action LIKE 'circuit.%' AND object_id='meta' ORDER BY id`))).rows.map(r => String(r.action).slice(8));
    await until(async () => (await ev()).includes('open'), 40_000, async () => ({ ev: await ev(), jobs: await jobCounts(pool, T.tenantId) }));
    await new Promise(r => setTimeout(r, 300)); const hits = b.ig.log.length; await new Promise(r => setTimeout(r, 1000));
    expect(b.ig.log.length).toBe(hits);                                                      // open circuit: NOTHING reaches the provider
    expect(runner.stats.deferred).toBeGreaterThan(0);                                          // waiting is a deferral, not an attempt
    for (const id of jobs) { const j = await jobOf(pool, b, id); expect(['QUEUED', 'RETRYABLE', 'CLAIMED', 'RUNNING']).toContain(j.state); }
    b.ig.faults.errorNext = undefined;                                                          // provider recovers
    await until(async () => (await ev()).includes('close'), 60_000, async () => ({ ev: await ev(), jobs: await jobCounts(pool, T.tenantId) }));
    for (const r of seeded) await until(async () => (await pubState(pool, b, r.publicationId)) === 'PUBLIC_VERIFIED', 60_000, async () => ({ jobs: await jobCounts(pool, T.tenantId), ev: await ev() }));
    const e = await ev(); expect(e.indexOf('open')).toBeLessThan(e.indexOf('probe')); expect(e.lastIndexOf('probe')).toBeLessThan(e.lastIndexOf('close'));
    expect(b.ig.medias.size).toBe(5); expect(b.ig.log.filter(x => /media_publish/.test(x.path)).length).toBe(5);        // no duplicate remote effect
    expect((await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE state IN ('DEAD_LETTER','UNKNOWN_REMOTE')`))).rows[0].n).toBe(0);
    expect(await rt.breaker.state('meta')).toBe('closed');
  }, 150_000);
});

describe('resource contention', () => {
  it('storage reserve breached → heavy kinds are not claimed while light kinds keep flowing (gate visible in the health file); heavy cap = 1 concurrent edit; resumes when storage frees', async () => {
    const pool = appPool(10); pools.push(pool); const s = await setupWorld(pool, { brandCount: 3, label: 'rt-contend', accountAgeDays: 45 }); closers.push(() => s.close());
    const pr = startPrincipals(pool, s); closers.push(() => pr.stop()); const T = s.w.tenant; const healthFile = path.join(s.tmp, 'health.json');
    let storageFull = true; s.fakeEditor.delayMs = 400;
    const rt = await buildRuntime(pool, runtimeDeps(s, { healthFile, storageGuard: () => { if (storageFull) throw new Error('StorageError: reserve breached (test)'); } }));
    const runner = new Runner(pool, rt.runnerOptions); const run = runner.run(); closers.push(async () => { runner.stop(); await run; });
    await until(async () => (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.generation_jobs WHERE status='SUCCEEDED'`))).rows[0].n === 3, 60_000, async () => ({ jobs: await jobCounts(pool, T.tenantId) }));
    await until(async () => (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='edit_assemble' AND state='QUEUED'`))).rows[0].n === 3, 20_000);
    const light0 = (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='reconcile_publications' AND state='SUCCEEDED'`))).rows[0].n;
    await new Promise(r => setTimeout(r, 2500));
    expect(s.fakeEditor.calls).toBe(0);                                                       // heavy work paused
    expect((await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='reconcile_publications' AND state='SUCCEEDED'`))).rows[0].n).toBeGreaterThan(light0);   // light work still flows
    const h = readHealth(healthFile, 30_000); expect(h.ok).toBe(true); expect(h.gate).toMatch(/storage/);
    storageFull = false;
    await until(async () => (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.publications WHERE state='PUBLIC_VERIFIED'`))).rows[0].n === 3, 90_000, async () => ({ jobs: await jobCounts(pool, T.tenantId) }));
    expect(s.fakeEditor.maxInFlight).toBe(1);                                                 // heavy cap
    expect(JSON.parse(fs.readFileSync(healthFile, 'utf8')).gate).toBeNull();
  }, 150_000);
});

describe('error diagnosis + safe recovery (seeded failed jobs, acted on by the scheduled diagnose_failures handler)', () => {
  it('classifies and acts: outage → breaker + requeue; rate limit → backoff; auth → RECONNECT + task; ambiguous → human, never requeued; data → human; storage → pause heavy; no requeue loops', async () => {
    const pool = appPool(8); pools.push(pool); const s = await setupWorld(pool, { brandCount: 2, label: 'rt-diag', accountAgeDays: 45 }); closers.push(() => s.close());
    const [A, B] = s.w.brands as [typeof s.w.brands[0], typeof s.w.brands[0]]; const T = s.w.tenant; const healthFile = path.join(s.tmp, 'h2.json');
    const rt = await buildRuntime(pool, runtimeDeps(s, { ...still, healthFile, scheduleOverrides: { ...quiet, 'diagnose-5m': 700 }, breaker: { threshold: 3, cooldownMs: 60_000 } }));
    const seed = async (b: typeof A | null, kind: string, state: string, error: string, payload: Record<string, unknown> = {}) => {
      const e = await enqueue(pool, b ? b.scope : T, { kind, operation: `seed.${kind}`, logicalId: `seed-${Math.random()}`, revision: 1, payload, autonomyClass: 'A1', runAfter: new Date(Date.now() + 3_600_000) });
      await withScope(pool, T, c => c.query(`UPDATE oge.jobs SET state=$2, last_error=$3 WHERE id=$1`, [e.job.id, state, error])); return e.job.id;
    };
    const outage = []; for (let i = 0; i < 3; i++) outage.push(await seed(null, 'analytics_collect', 'FAILED_TERMINAL', 'insights transient 503 [provider=google]'));
    const rate = await seed(null, 'analytics_collect', 'FAILED_TERMINAL', 'rate_limit 429 [provider=tiktok]');
    const rel = await seedPublish(pool, s, A, { tag: 'diag-auth', enqueueJob: false });
    const auth = await seed(A, 'publish', 'FAILED_TERMINAL', 'not_sent: quota_check:auth:190 [provider=meta]', rel.payload);
    const relSafe = await seedPublish(pool, s, B, { tag: 'diag-safe', enqueueJob: false });
    const safePub = await seed(B, 'publish', 'FAILED_TERMINAL', 'not_sent: container:transient:2 [provider=meta]', relSafe.payload);
    // the ambiguous effect gets its OWN publication: with a shared one, diagnosing it first correctly blocks requeueing the
    // "safe" job too (order-dependent test, seen under full-suite load)
    const relAmb = await seedPublish(pool, s, B, { tag: 'diag-amb', enqueueJob: false });
    const amb = await seed(B, 'publish', 'UNKNOWN_REMOTE', 'publish outcome unknown (network/timeout)', relAmb.payload);
    const data = await seed(A, 'brief_draft', 'FAILED_TERMINAL', 'payload needs productId, platform, markets, insightIds');
    const storage = await seed(A, 'edit_assemble', 'FAILED_TERMINAL', 'ENOSPC: no space left on device');
    const loop = await seed(null, 'analytics_collect', 'FAILED_TERMINAL', 'insights transient 503 [provider=google]', { _diag: { from: 'x', n: 2 } });
    const runner = new Runner(pool, rt.runnerOptions); const run = runner.run(); closers.push(async () => { runner.stop(); await run; });
    const diagnosed = async () => (await withScope(pool, T, c => c.query(`SELECT object_id, detail FROM oge.audit_events WHERE action='diagnosis.job'`))).rows;
    await until(async () => (await diagnosed()).length >= 10, 40_000, async () => ({ n: (await diagnosed()).length, jobs: await jobCounts(pool, T.tenantId) }));
    const d = Object.fromEntries((await diagnosed()).map(r => [r.object_id, r.detail])); const q = <R = any>(sql: string, p: unknown[] = []) => withScope(pool, T, c => c.query(sql, p)).then(r => r.rows as R[]);
    expect(outage.every(id => d[id].class === 'provider_outage')).toBe(true); expect(await rt.breaker.state('google')).toBe('open');
    expect((await q(`SELECT count(*)::int n FROM oge.jobs WHERE kind='analytics_collect' AND payload->'_diag'->>'from' = ANY($1) AND run_after > now()`, [outage]))[0].n).toBeGreaterThanOrEqual(1);   // requeued as NEW jobs after the cooldown
    expect(d[rate].class).toBe('rate_limit'); expect((await q(`SELECT count(*)::int n FROM oge.audit_events WHERE action='circuit.backoff' AND object_id='tiktok'`))[0].n).toBe(1); expect((await rt.breaker.admit('tiktok')).allow).toBe(false);
    expect(d[auth].class).toBe('auth'); expect((await q(`SELECT status FROM oge.account_registry WHERE id=$1`, [A.accounts.instagram!.accountId]))[0].status).toBe('RECONNECT');
    expect((await q(`SELECT count(*)::int n FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='account_reconnect'`))[0].n).toBe(1);
    expect(d[safePub].class).toBe('provider_outage'); expect(d[safePub].actions.some((a: string) => a.startsWith('requeued'))).toBe(true);                                           // outbox proves nothing was sent → safe
    expect(d[amb].class).toBe('ambiguous'); expect(d[amb].actions).toEqual(['human_task']);                                                                                        // NEVER requeued
    expect((await q(`SELECT count(*)::int n FROM oge.jobs WHERE kind='publish' AND payload->'_diag'->>'from' = $1`, [amb]))[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int n FROM oge.jobs WHERE kind='publish' AND payload->'_diag'->>'from' = $1`, [auth]))[0].n).toBe(0);                                          // auth publish: re-release required, no requeue
    expect(d[data].class).toBe('data'); expect(d[data].actions).toEqual(['human_task']);
    expect(d[storage].class).toBe('storage'); expect(d[storage].actions).toContain('pause_heavy'); await until(async () => !!readHealth(healthFile, 30_000).gate, 10_000);
    expect(readHealth(healthFile, 30_000).gate).toMatch(/paused/);                                                                  // Runner gate honours the pause
    expect(d[loop].actions).toContain('human_task'); expect(d[loop].actions.some((a: string) => a.startsWith('requeue'))).toBe(false);                                                                                // requeue chain is bounded
  }, 90_000);
  it('a publication with an AMBIGUOUS effect is never requeued through a sibling failed job (diagnosed in either order)', async () => {
    const pool = appPool(6); pools.push(pool); const s = await setupWorld(pool, { brandCount: 1, label: 'rt-amb', accountAgeDays: 45 }); closers.push(() => s.close());
    const [A] = s.w.brands as [typeof s.w.brands[0]]; const T = s.w.tenant;
    const rt = await buildRuntime(pool, runtimeDeps(s, { ...still, healthFile: path.join(s.tmp, 'h3.json'), scheduleOverrides: { ...quiet, 'diagnose-5m': 700 }, breaker: { threshold: 3, cooldownMs: 60_000 } }));
    const rel = await seedPublish(pool, s, A, { tag: 'amb-shared', enqueueJob: false });
    const mk = async (state: string, error: string) => { const e = await enqueue(pool, A.scope, { kind: 'publish', operation: 'seed.publish', logicalId: `seed-${Math.random()}`, revision: 1, payload: rel.payload, autonomyClass: 'A2', runAfter: new Date(Date.now() + 3_600_000) });
      await withScope(pool, T, c => c.query(`UPDATE oge.jobs SET state=$2, last_error=$3 WHERE id=$1`, [e.job.id, state, error])); return e.job.id; };
    const amb = await mk('UNKNOWN_REMOTE', 'publish outcome unknown (network/timeout)');
    const sib = await mk('FAILED_TERMINAL', 'not_sent: container:transient:2 [provider=meta]');
    const runner = new Runner(pool, rt.runnerOptions); const run = runner.run(); closers.push(async () => { runner.stop(); await run; });
    const diag = async () => (await withScope(pool, T, c => c.query(`SELECT object_id FROM oge.audit_events WHERE action='diagnosis.job'`))).rows.map(r => r.object_id);
    await until(async () => { const d = await diag(); return d.includes(amb) && d.includes(sib); }, 40_000);
    const requeued = (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='publish' AND payload->'_diag'->>'from' = ANY($1)`, [[amb, sib]]))).rows[0].n;
    // NOTE: if the sibling is diagnosed before the ambiguous job, the outbox decides; either way at most the outbox-proven-safe path may requeue,
    // and the ambiguous job itself never is. The publication must never get a second remote effect:
    expect((await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='publish' AND payload->'_diag'->>'from' = $1`, [amb]))).rows[0].n).toBe(0);
    expect(requeued).toBeLessThanOrEqual(1);
    expect(A.ig.medias.size).toBe(0);                                                                       // nothing was posted
  }, 90_000);
  it('two overlapping diagnose runs act on a failed job exactly once (atomic claim)', async () => {
    const pool = appPool(8); pools.push(pool); const s = await setupWorld(pool, { brandCount: 1, label: 'rt-diag-race', accountAgeDays: 45 }); closers.push(() => s.close());
    const T = s.w.tenant;
    const rt = await buildRuntime(pool, runtimeDeps(s, { ...still, healthFile: path.join(s.tmp, 'h4.json'), scheduleOverrides: { ...quiet }, breaker: { threshold: 3, cooldownMs: 60_000 } }));
    const e = await enqueue(pool, T, { kind: 'analytics_collect', operation: 'seed.analytics', logicalId: `race-${Math.random()}`, revision: 1, payload: {}, autonomyClass: 'A1', runAfter: new Date(Date.now() + 3_600_000) });
    await withScope(pool, T, c => c.query(`UPDATE oge.jobs SET state='FAILED_TERMINAL', last_error='rate_limit 429 [provider=tiktok]' WHERE id=$1`, [e.job.id]));
    const lease = () => ({ jobId: randomUUID(), tenantId: T.tenantId, brandId: null, campaignId: null, token: '1', workerId: 't', attempt: 1, kind: 'diagnose_failures', payload: {} });
    const h = rt.handlers.diagnose_failures!;
    await Promise.all(Array.from({ length: 4 }, () => h({ pool, lease: lease(), scope: T, signal: new AbortController().signal })));
    const n = async (action: string) => (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action=$1 AND (object_id=$2 OR $1='circuit.backoff')`, [action, e.job.id]))).rows[0].n;
    expect(await n('diagnosis.job')).toBe(1); expect(await n('diagnosis.claim')).toBe(1); expect(await n('circuit.backoff')).toBe(1);
  }, 60_000);
});

