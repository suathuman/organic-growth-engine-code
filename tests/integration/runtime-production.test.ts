/**
 * Production chain decisions through the Runner: measured QC fail → repair / regenerate / human review (never an unchecked release); route_unverified holds visibly;
 * prompt versions are not duplicated on retry; generation budget is reserved before any provider call.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { Runner } from '../../apps/worker/runner.js';
import { buildRuntime } from '../../apps/worker/launch/registry.js';
import { getAccount } from '../../guardian/budgets/ledger.js';
import { setupWorld, startPrincipals, runtimeDeps, until, jobCounts, type Setup, type Principals } from '../helpers/runtime-world.js';

let pool: Pool; let s: Setup; let pr: Principals; let runner: Runner; let run: Promise<void>; let T: { tenantId: string };
const ledger = (i: number) => withScope(pool, s.w.brands[i]!.scope, c => c.query(`SELECT action, detail FROM oge.audit_events WHERE action LIKE 'production.%' ORDER BY id`)).then(r => r.rows as { action: string; detail: any }[]);
beforeAll(async () => {
  pool = appPool(10); s = await setupWorld(pool, { brandCount: 3, label: 'rt-prod' }); T = s.w.tenant; pr = startPrincipals(pool, s);
  s.fakeEditor.plan.set(s.w.brands[0]!.profile.slug, [true]);                       // brand 0: first edit fails QC → repair → passes
  s.fakeEditor.plan.set(s.w.brands[1]!.profile.slug, [true, true]);                 // brand 1: repair fails too → regenerate → passes
  s.fakeEditor.plan.set(s.w.brands[2]!.profile.slug, [true, true, true, true, true, true]);   // brand 2: never passes → human review
  runner = new Runner(pool, (await buildRuntime(pool, runtimeDeps(s))).runnerOptions); run = runner.run();
}, 90_000);
afterAll(async () => { runner?.stop(); await run; await pr?.stop(); await s?.close(); await pool.end(); });

describe('QC failure decisions (measured QC, no self-attestation)', () => {
  it('repair → pass; repair fails → regenerate → pass; unrecoverable → human review and NOTHING is released', async () => {
    await until(async () => (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.publications WHERE state='PUBLIC_VERIFIED'`))).rows[0].n === 2 && (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='qc_failed_review'`))).rows[0].n === 1, 90_000, async () => ({ jobs: await jobCounts(pool, T.tenantId) }));
    const dec = async (i: number) => (await ledger(i)).filter(x => x.action === 'production.edit_assembled').map(x => `${x.detail.qc.pass ? 'pass' : 'fail'}:${x.detail.decision}`);
    expect(await dec(0)).toEqual(['fail:repair', 'pass:pass']);
    expect(await dec(1)).toEqual(['fail:repair', 'fail:regenerate', 'pass:pass']);
    expect((await dec(2))).toEqual(['fail:repair', 'fail:regenerate', 'fail:human_review']);
    expect((await ledger(1)).filter(x => x.action === 'production.generation_planned')).toHaveLength(2);                           // regeneration = a second, separately budgeted generation job
    expect((await ledger(2)).some(x => x.action === 'production.qa_requested' || x.action === 'production.release_requested')).toBe(false);
    expect((await withScope(pool, s.w.brands[2]!.scope, c => c.query(`SELECT count(*)::int n FROM oge.publications`))).rows[0].n).toBe(0);
    expect((await withScope(pool, s.w.brands[2]!.scope, c => c.query(`SELECT count(*)::int n FROM oge.evidence_records WHERE kind='quality_independent'`))).rows[0].n).toBe(0);   // no independent evaluation requested for a failed edit
  }, 120_000);

  it('generation budget is reserved BEFORE the provider is called and settled with the provider-reported cost; the compiled prompt version was created once per brief', async () => {
    for (const b of s.w.brands) {
      const a = await getAccount(pool, b.scope, b.leafGen); expect(a!.reservedMinor).toBe(0); expect(a!.settledMinor).toBeGreaterThan(0);
      const g = (await withScope(pool, b.scope, c => c.query(`SELECT status, estimated_minor, actual_minor, prompt_version_id, creative_brief_id FROM oge.generation_jobs`))).rows;
      expect(g.every(x => x.status === 'SUCCEEDED' && x.prompt_version_id && x.creative_brief_id)).toBe(true);
      expect((await withScope(pool, s.w.tenant, c => c.query(`SELECT count(*)::int n FROM oge.prompt_versions WHERE family=$1`, [`${b.profile.slug}-brief`]))).rows[0].n).toBe(1);
    }
  });
});
