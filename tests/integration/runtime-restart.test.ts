/**
 * Restart mid-cycle: the Runner process is KILLED (Runner.kill(): no drain, heartbeats stop, no state write ever happens afterwards — what a SIGKILL does),
 * a NEW Runtime/Runner starts on the same database and continues. No duplicate effects:
 *  A. killed while an edit is running → lease expires, the job is recovered and re-run; every stage ledger entry / asset / generation job / remote post exists exactly once.
 *  B. killed AFTER the provider accepted the post but BEFORE the acknowledgement was recorded → the job becomes UNKNOWN_REMOTE (never retried), reconcile
 *     resolves it from the provider's authoritative readback; exactly one remote post, publication PUBLIC_VERIFIED.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { Runner } from '../../apps/worker/runner.js';
import { buildRuntime } from '../../apps/worker/launch/registry.js';
import type { PublishAdapter } from '../../engines/publishing-engine/delivery.js';
import { setupWorld, startPrincipals, runtimeDeps, seedPublish, pubState, jobOf, until, jobCounts } from '../helpers/runtime-world.js';

const pools: Pool[] = []; const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c().catch(() => undefined); });
afterAll(async () => { for (const p of pools) await p.end(); });
const lease = { leaseMs: 2000 };

describe('restart mid-cycle', () => {
  it('A: kill during edit_assemble → new runner recovers the lease and finishes; exactly-once ledger, assets, generation jobs and remote posts', async () => {
    const pool = appPool(10); pools.push(pool); const s = await setupWorld(pool, { brandCount: 2, label: 'rt-restartA' }); closers.push(() => s.close());
    const pr = startPrincipals(pool, s); closers.push(() => pr.stop()); const T = s.w.tenant; s.fakeEditor.delayMs = 700;
    const q = <R = any>(sql: string, p: unknown[] = []) => withScope(pool, T, c => c.query(sql, p)).then(r => r.rows as R[]);
    const a = new Runner(pool, (await buildRuntime(pool, runtimeDeps(s, { runner: { pollMs: 80, concurrency: 4, ...lease } }))).runnerOptions); const runA = a.run();
    await until(async () => s.fakeEditor.inFlight >= 1, 60_000, async () => ({ jobs: await jobCounts(pool, T.tenantId) }));
    s.fakeEditor.hang = true; a.kill(); await runA;                                          // the process is gone while an edit is running
    const killedAt = Date.now(); const stuck = await q(`SELECT id FROM oge.jobs WHERE kind='edit_assemble' AND state IN ('CLAIMED','RUNNING')`); expect(stuck.length).toBeGreaterThanOrEqual(1);   // lease still held by the dead worker
    s.fakeEditor.hang = false; s.fakeEditor.delayMs = 50;
    const b = new Runner(pool, (await buildRuntime(pool, runtimeDeps(s, { runner: { pollMs: 80, concurrency: 4, ...lease } }))).runnerOptions); const runB = b.run(); closers.push(async () => { b.stop(); await runB; });
    await until(async () => (await q(`SELECT count(*)::int n FROM oge.publications WHERE state='PUBLIC_VERIFIED'`))[0].n === 2, 90_000, async () => ({ jobs: await jobCounts(pool, T.tenantId) }));
    const recoveredMs = Date.now() - killedAt;
    expect((await q(`SELECT count(*)::int n FROM oge.job_attempts WHERE outcome='LEASE_EXPIRED'`))[0].n).toBeGreaterThanOrEqual(1);   // the dead worker's attempt was recovered, not lost
    for (const br of s.w.brands) {
      const led = await withScope(pool, br.scope, c => c.query(`SELECT action, count(*)::int n FROM oge.audit_events WHERE action LIKE 'production.%' GROUP BY 1`)).then(r => Object.fromEntries(r.rows.map(x => [x.action, x.n])));
      expect(led).toMatchObject({ 'production.prompt_compiled': 1, 'production.generation_planned': 1, 'production.edit_assembled': 1, 'production.qa_requested': 1, 'production.release_requested': 1, 'production.release_scheduled': 1 });
      expect((await withScope(pool, br.scope, c => c.query(`SELECT (SELECT count(*)::int FROM oge.generation_jobs) AS g, (SELECT count(*)::int FROM oge.publications) AS p, (SELECT count(*)::int FROM oge.media_assets WHERE origin='edited') AS e, (SELECT count(*)::int FROM oge.outbox) AS o`))).rows[0]).toEqual({ g: 1, p: 1, e: 1, o: 1 });
      expect(br.ig.medias.size).toBe(1);
    }
    expect((await q(`SELECT count(*)::int n FROM oge.jobs WHERE state='DEAD_LETTER'`))[0].n).toBe(0);
    console.log(`[runtime-restart A] recovered + completed in ${recoveredMs} ms after kill`);
  }, 150_000);

  it('B: kill after the provider accepted the post but before the ack was recorded → UNKNOWN_REMOTE, never re-posted; resolved by readback or surfaced to a human', async () => {
    const pool = appPool(8); pools.push(pool); const s = await setupWorld(pool, { brandCount: 1, label: 'rt-restartB' }); closers.push(() => s.close()); const T = s.w.tenant; const br = s.w.brands[0]!;
    const hook = { afterEffect: false, hang: true }; const inner = s.factories['meta/instagram']!;
    s.factories['meta/instagram'] = o => { const ad = inner(o); return { provider: ad.provider, readback: (...x: Parameters<PublishAdapter['readback']>) => ad.readback(...x),
      async publish(...x: Parameters<PublishAdapter['publish']>) { const r = await ad.publish(...x); hook.afterEffect = true; if (hook.hang) await new Promise<never>(() => undefined); return r; } }; };
    const rel = await seedPublish(pool, s, br, { tag: 'kill-after-effect' });
    const quiet = { planner: { everyMs: 3_600_000, policy: { maxBriefsPerTick: 0 } }, scheduleOverrides: { 'reconcile-15m': 1000, 'diagnose-5m': 1000, 'generation-1m': 3_600_000, 'production-tick': 3_600_000, 'analytics-15m': 3_600_000, 'commerce-30m': 3_600_000, 'planner-30m': 3_600_000 } };
    const a = new Runner(pool, (await buildRuntime(pool, runtimeDeps(s, { ...quiet, runner: { pollMs: 80, ...lease } }))).runnerOptions); const runA = a.run();
    await until(async () => hook.afterEffect, 40_000, async () => ({ job: await jobOf(pool, br, rel.jobId!) }));
    a.kill(); await runA; hook.hang = false; expect(br.ig.medias.size).toBe(1);                       // the effect HAPPENED; the ack is lost with the process
    const b = new Runner(pool, (await buildRuntime(pool, runtimeDeps(s, { ...quiet, runner: { pollMs: 80, ...lease } }))).runnerOptions); const runB = b.run(); closers.push(async () => { b.stop(); await runB; });
    const tasks = () => withScope(pool, br.scope, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='ambiguous_external_write'`)).then(r => r.rows[0].n as number);
    await until(async () => (await tasks()) === 1 || (await pubState(pool, br, rel.publicationId)) === 'PUBLIC_VERIFIED', 60_000, async () => ({ job: await jobOf(pool, br, rel.jobId!), pub: await pubState(pool, br, rel.publicationId) }));
    await new Promise(r => setTimeout(r, 3500));                                                  // several reconcile + diagnosis ticks later …
    const j = await jobOf(pool, br, rel.jobId!); const pub = await pubState(pool, br, rel.publicationId);
    expect(br.ig.medias.size).toBe(1); expect(br.ig.log.filter(x => /media_publish/.test(x.path)).length).toBe(1);                // NEVER re-posted, whatever the readback says
    expect(j.attempts).toBe(1);                                                                    // the ambiguous job was never retried
    if (pub === 'PUBLIC_VERIFIED') expect(j.state).toBe('SUCCEEDED');                                // resolved by authoritative readback
    else { expect(j.state).toBe('UNKNOWN_REMOTE'); expect(await tasks()).toBe(1); expect(['IN_FLIGHT', 'UNKNOWN_REMOTE', 'QUARANTINED']).toContain(pub); }   // ambiguity is surfaced to a human, not guessed
    console.log(`[runtime-restart B] lost-ack outcome: publication=${pub} job=${j.state}`);
  }, 120_000);
});
