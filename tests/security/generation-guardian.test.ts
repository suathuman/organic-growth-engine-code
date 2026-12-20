/**
 * H4 (0036, DIRECTIVE-004 item 2): generation success is a Guardian act. A production process cannot declare a job SUCCEEDED with
 * fabricated outputs or cost; the Guardian records success only after its OWN provider readback and only for bytes the worker stored.
 * Real PG, real CAS, fake provider over HTTP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { approvedBrief } from '../helpers/chain.js';
import { createAccount } from '../../guardian/budgets/ledger.js';
import { planGeneration, pollGeneration, submitGeneration, type GenerationRequest } from '../../engines/production/generation.js';
import { JsonGenerationAdapter } from '../../integrations/generation/json-api-adapter.js';
import { startFakeGenProvider } from '../fixtures/fake-gen-provider.js';
import { generationGuardian } from '../helpers/signers.js';
import { GuardianRequest } from '../../guardian/signer/socket.js';

let pool: Pool; let S: { tenantId: string; brandId: string }; let leaf = ''; let fake: Awaited<ReturnType<typeof startFakeGenProvider>>; let ad: JsonGenerationAdapter;
const cas = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-h4-cas-'));
const B = () => ({ tenantId: S.tenantId, brandId: S.brandId });
const req = (): GenerationRequest => ({ kind: 'image', prompt: `H4 product still ${Math.random()}`, aspectRatio: '9:16', seed: 3 });
let BRIEF = '';
beforeAll(async () => {
  pool = appPool(4); S = await freshBrand(pool, 'h4'); BRIEF = await approvedBrief(pool, S); const now = new Date(Date.now() - 60_000), end = new Date(Date.now() + 86_400_000);
  const root = await createAccount(pool, { tenantId: S.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 10_000, periodStart: now, periodEnd: end });
  leaf = await createAccount(pool, B(), { parentId: root, scopeKind: 'brand', scopeRef: S.brandId, currency: 'USD', limitMinor: 1_000, periodStart: now, periodEnd: end });
  fake = await startFakeGenProvider();
  ad = new JsonGenerationAdapter({ provider: 'fakegen', base: fake.base, token: async () => 'test-token', allowHosts: [], allowLoopback: true, timeoutMs: 1500, minorPerCredit: 5, currency: 'USD' });
});
afterAll(async () => { await fake.close(); await pool.end(); });
const submitted = async () => {
  const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
  await submitGeneration(pool, B(), p.jobId!, ad, () => Buffer.alloc(0)); return p.jobId!;
};
const job = (id: string) => withScope(pool, B(), c => c.query(`SELECT status, remote_status, outputs, actual_minor, error FROM oge.generation_jobs WHERE id=$1`, [id])).then(r => r.rows[0]);

describe('H4: only the Guardian records generation success', () => {
  it('the app role cannot move a job to SUCCEEDED (no fabricated outputs / cost)', async () => {
    const id = await submitted();
    await expect(withScope(pool, B(), c => c.query(`UPDATE oge.generation_jobs SET status='SUCCEEDED', outputs='[{"sha256":"${'a'.repeat(64)}"}]', actual_minor=1 WHERE id=$1`, [id])))
      .rejects.toThrow(/recorded only by the Guardian/);
    expect((await job(id)).status).toBe('SUBMITTED');
  });
  it('without a Guardian the job waits (fail closed): bytes are stored, success is not recorded', async () => {
    const id = await submitted();
    await pollGeneration(pool, B(), id, ad, { casRoot: cas });                                        // provider: running
    const r = await pollGeneration(pool, B(), id, ad, { casRoot: cas });                              // provider: succeeded
    expect(r).toMatchObject({ status: 'AWAITING_GUARDIAN' });
    expect(await job(id)).toMatchObject({ status: 'RUNNING', remote_status: 'succeeded_awaiting_guardian', actual_minor: null });
    const g = await pollGeneration(pool, B(), id, ad, { casRoot: cas, guardian: generationGuardian(ad) });   // once the Guardian is back it completes
    expect(g.status).toBe('SUCCEEDED');
    expect(await job(id)).toMatchObject({ status: 'SUCCEEDED', remote_status: 'succeeded' });
  });
  it('a Guardian without a provider readback refuses', async () => {
    const id = await submitted();
    const none = generationGuardian(() => null);
    expect(await none.completeGeneration(B(), id)).toEqual({ ok: false, reason: 'guardian_unavailable: no generation readback for fakegen' });
  });
  it('a forged remote id is refused by the provider readback', async () => {
    const p = await planGeneration(pool, B(), { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: req(), leafAccountId: leaf, briefId: BRIEF });
    await withScope(pool, B(), async c => {                                                          // a compromised worker invents a "remote" job
      await c.query(`UPDATE oge.generation_jobs SET status='SUBMITTING' WHERE id=$1`, [p.jobId]);
      await c.query(`UPDATE oge.generation_jobs SET status='SUBMITTED', remote_id='forged-remote-id' WHERE id=$1`, [p.jobId]);
    });
    const r = await generationGuardian(ad).completeGeneration(B(), p.jobId!);
    expect(r.ok).toBe(false); expect((r as { reason: string }).reason).toMatch(/^provider_state:/);
    expect((await job(p.jobId!)).status).toBe('SUBMITTED');
  });
  it('outputs the worker did not store (or stored with other bytes) are refused', async () => {
    const id = await submitted();
    await pollGeneration(pool, B(), id, ad, { casRoot: cas });                                        // running
    const r = await generationGuardian(ad).completeGeneration(B(), id);                              // provider says succeeded, but nothing ingested
    expect(r).toEqual({ ok: false, reason: 'outputs_not_ingested: the worker has not stored these exact bytes yet' });
  });
  it('success is recorded with the PROVIDER cost, audited, and only once', async () => {
    const id = await submitted();
    await pollGeneration(pool, B(), id, ad, { casRoot: cas });
    const r = await pollGeneration(pool, B(), id, ad, { casRoot: cas, guardian: generationGuardian(ad) });
    expect(r.status).toBe('SUCCEEDED');
    const j = await job(id); expect(j.actual_minor).not.toBeNull();
    const audit = await withScope(pool, B(), c => c.query(`SELECT actor FROM oge.audit_events WHERE action='guardian.generation_completed' AND object_id=$1`, [id]));
    expect(audit.rows).toEqual([{ actor: 'guardian-signer' }]);
    expect(await generationGuardian(ad).completeGeneration(B(), id)).toEqual({ ok: false, reason: 'job is SUCCEEDED' });
  });
  it('the socket accepts identifiers only: outputs or costs in a completeGeneration request are refused', () => {
    const base = { op: 'completeGeneration', tenantId: S.tenantId, brandId: S.brandId, jobId: S.brandId };
    expect(GuardianRequest.safeParse(base).success).toBe(true);
    expect(GuardianRequest.safeParse({ ...base, outputs: [] }).success).toBe(false);
    expect(GuardianRequest.safeParse({ ...base, actualMinor: 0 }).success).toBe(false);
  });
});
