/**
 * Per-account adapter routing + auth recovery THROUGH the Runner (buildRuntime): a signed release for account X is only ever sent with account X's adapter
 * and X's Keychain token; wrong / foreign / inactive / unconfigured accounts are denied BEFORE dispatch (no outbox row, no provider call); an expired token
 * (provider says 190) or an unreadable secret ends in the RECONNECT path (account state + human task), and nothing is retried blindly.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { Runner } from '../../apps/worker/runner.js';
import { buildRuntime, type Runtime } from '../../apps/worker/launch/registry.js';
import { parseCanonical } from '../../engines/publishing-engine/manifest.js';
import { setupWorld, runtimeDeps, seedPublish, pubState, jobOf, until, type Setup } from '../helpers/runtime-world.js';

let pool: Pool; let s: Setup; let rt: Runtime; let runner: Runner; let run: Promise<void>; const reads: string[] = [];
const [A, B] = [0, 1] as const; const brand = (i: number) => s.w.brands[i]!;
const outbox = (b: ReturnType<typeof brand>) => withScope(pool, b.scope, c => c.query(`SELECT count(*)::int n FROM oge.outbox`)).then(r => r.rows[0].n as number);

beforeAll(async () => {
  pool = appPool(8); s = await setupWorld(pool, { brandCount: 3, label: 'rt-route', accountAgeDays: 45 });
  const orig = s.secrets.read.bind(s.secrets); s.secrets.read = (ref: string) => { reads.push(ref); return orig(ref); };
  // only routing + diagnosis matter here: no planner / production traffic
  rt = await buildRuntime(pool, runtimeDeps(s, { planner: { everyMs: 3_600_000, policy: { maxBriefsPerTick: 0 } }, scheduleOverrides: { 'reconcile-15m': 1000, 'diagnose-5m': 1000, 'generation-1m': 3_600_000, 'production-tick': 3_600_000, 'analytics-15m': 3_600_000, 'commerce-30m': 3_600_000, 'storage-15m': 3_600_000, 'planner-30m': 3_600_000 } }));
  runner = new Runner(pool, rt.runnerOptions); run = runner.run();
}, 60_000);
afterAll(async () => { runner?.stop(); await run; await s?.close(); await pool.end(); });

describe('per-account routing (Runner → publish)', () => {
  it('routes to THAT account: its adapter instance, its Keychain ref; the other brand is untouched; verified by readback', async () => {
    const r = await seedPublish(pool, s, brand(A), { tag: 'ok' });
    await until(async () => (await pubState(pool, brand(A), r.publicationId)) === 'PUBLIC_VERIFIED', 40_000, async () => ({ job: await jobOf(pool, brand(A), r.jobId!) }));
    expect(brand(A).ig.medias.size).toBe(1); expect(brand(B).ig.medias.size).toBe(0);
    expect(new Set(reads.filter(x => x.includes('/instagram')))).toEqual(new Set([`keychain:oge/sim/${brand(A).profile.slug}/instagram`]));
    expect((await rt.router.resolve(brand(A).scope, parseCanonical((await withScope(pool, brand(A).scope, c => c.query(`SELECT canonical FROM oge.publication_manifests WHERE id=$1`, [r.manifestId]))).rows[0].canonical).manifest)).ok).toBe(true);
  });

  it("wrong account (brand A's release naming brand B's account) is DENIED before dispatch: no outbox row, no provider call, terminal job", async () => {
    const callsB = brand(B).ig.log.length; const outA = await outbox(brand(A));
    const r = await seedPublish(pool, s, brand(A), { tag: 'wrong-account', account: brand(B).accounts.instagram! });
    await until(async () => ['FAILED_TERMINAL', 'DEAD_LETTER'].includes((await jobOf(pool, brand(A), r.jobId!)).state), 30_000);
    const j = await jobOf(pool, brand(A), r.jobId!); expect(j.state).toBe('FAILED_TERMINAL'); expect(j.last_error).toMatch(/routing_denied:account_not_found/);
    expect(await outbox(brand(A))).toBe(outA); expect(brand(B).ig.log.length).toBe(callsB); expect(await pubState(pool, brand(A), r.publicationId)).toBe('RELEASED');
  });

  it('an account that is not ACTIVE is denied; an unconfigured provider/platform route fails closed; meta/instagram and meta/facebook are distinct route keys', async () => {
    const m = parseCanonical((await withScope(pool, brand(A).scope, c => c.query(`SELECT canonical FROM oge.publication_manifests ORDER BY created_at LIMIT 1`))).rows[0].canonical).manifest;
    expect(await rt.router.resolve(brand(A).scope, { ...m, platform: 'facebook' })).toMatchObject({ ok: false, code: 'no_adapter_for_provider_platform', detail: 'meta/facebook' });
    expect(await rt.router.resolve(brand(A).scope, { ...m, provider: 'tiktok', platform: 'tiktok' })).toMatchObject({ ok: false, code: 'no_adapter_for_provider_platform' });
    expect(await rt.router.resolve(brand(B).scope, m)).toMatchObject({ ok: false, code: 'brand_scope_mismatch' });                 // B's lease can never route A's manifest
    expect(await rt.router.resolve(brand(A).scope, { ...m, accountExternalId: '17841499999999' })).toMatchObject({ ok: false, code: 'account_subject_mismatch' });
    expect(await rt.router.resolve(brand(A).scope, { ...m, permissionEpoch: 9 })).toMatchObject({ ok: false, code: 'account_epoch_stale' });
    await withScope(pool, brand(B).scope, c => c.query(`UPDATE oge.account_registry SET status='SUSPENDED' WHERE id=$1`, [brand(B).accounts.instagram!.accountId]));
    const rb = await seedPublish(pool, s, brand(B), { tag: 'inactive' });
    await until(async () => ['FAILED_TERMINAL', 'DEAD_LETTER'].includes((await jobOf(pool, brand(B), rb.jobId!)).state), 30_000);
    expect((await jobOf(pool, brand(B), rb.jobId!)).last_error).toMatch(/account_not_active|account_status:SUSPENDED|routing_denied|preflight/);
    expect(brand(B).ig.medias.size).toBe(0);
  });

  it('expired token (provider answers 190): not_sent, publication back to RELEASED, diagnosis → account RECONNECT + human task; later releases are denied; never retried', async () => {
    const S = brand(A); const r = await seedPublish(pool, s, S, { tag: 'expired' }); S.ig.faults.tokenExpired = true;
    const accountId = S.accounts.instagram!.accountId;
    await until(async () => (await withScope(pool, S.scope, c => c.query(`SELECT status FROM oge.account_registry WHERE id=$1`, [accountId]))).rows[0].status === 'RECONNECT', 40_000, async () => ({ job: await jobOf(pool, S, r.jobId!) }));
    const j = await jobOf(pool, S, r.jobId!); expect(j.state).toBe('FAILED_TERMINAL'); expect(j.last_error).toMatch(/not_sent: .*auth/); expect(j.attempts).toBe(1);
    expect(await pubState(pool, S, r.publicationId)).toBe('RELEASED'); expect(S.ig.medias.size).toBe(1);                                  // only the first, good publication exists remotely
    const tasks = await withScope(pool, S.scope, c => c.query(`SELECT state, payload FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='account_reconnect'`)); expect(tasks.rows).toHaveLength(1); expect(tasks.rows[0].payload.accountId).toBe(accountId);
    expect((await withScope(pool, S.scope, c => c.query(`SELECT permission_epoch FROM oge.account_registry WHERE id=$1`, [accountId]))).rows[0].permission_epoch).toBe(2);   // pending approvals for the account are void
    expect(rt.handlers.human_task).toBeUndefined();                                                                                        // a human consumes it, never the Runner
    S.ig.faults.tokenExpired = false;
    const r2 = await seedPublish(pool, s, S, { tag: 'after-reconnect-needed' });
    await until(async () => ['FAILED_TERMINAL', 'DEAD_LETTER'].includes((await jobOf(pool, S, r2.jobId!)).state), 30_000);
    expect((await jobOf(pool, S, r2.jobId!)).last_error).toMatch(/routing_denied:(account_not_active|account_epoch_stale)/);
    expect(S.ig.medias.size).toBe(1);
  }, 90_000);

  it('unreadable / missing secret (Keychain item gone) → denied before dispatch (token_unavailable) → RECONNECT path; the provider is never called', async () => {
    const S = brand(2);
    s.secrets.delete(`keychain:oge/sim/${S.profile.slug}/instagram`);
    const callsBefore = S.ig.log.length; const r = await seedPublish(pool, s, S, { tag: 'no-secret' });
    await until(async () => (await withScope(pool, S.scope, c => c.query(`SELECT status FROM oge.account_registry WHERE id=$1`, [S.accounts.instagram!.accountId]))).rows[0].status === 'RECONNECT', 40_000, async () => ({ job: await jobOf(pool, S, r.jobId!), diag: (await withScope(pool, S.scope, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='diagnosis.job' ORDER BY id DESC LIMIT 3`))).rows, dj: (await withScope(pool, s.w.tenant, c => c.query(`SELECT state,last_error FROM oge.jobs WHERE kind='diagnose_failures' ORDER BY created_at DESC LIMIT 2`))).rows }));
    expect((await jobOf(pool, S, r.jobId!)).last_error).toMatch(/routing_denied:token_unavailable/); expect(S.ig.log.length).toBe(callsBefore); expect(S.ig.medias.size).toBe(0);
  }, 60_000);
});
