/**
 * O9 "approve tomorrow's queue": owner-delegated release approval as a recorded delegation (permission scope 'approve_release', operator-only 0041)
 * consumed by a PRINCIPAL (its own key + the oge_approver role) that signs only critic-passed, gate-clean, preflight-READY releases. oge_test only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, approverPool, operatorPool } from '../helpers/db.js';
import { humanTask } from '../../apps/worker/diagnosis.js';
import { runDelegatedApprover } from '../../apps/principals/delegated-approver.js';
import { grantReleaseDelegation, validateReleaseDelegation } from '../../apps/operator/release-delegation.js';
import { buildPublication, type Built } from '../fixtures/fake-instagram-publication.js';
import { APPROVER } from '../helpers/signers.js';
import { renderLabelFixture } from '../fixtures/label-render.js';
import type { RenderResult } from '../../engines/editing/render.js';

let pool: Pool; let ap: Pool; let op: Pool; let casRoot = ''; let renders = '';
beforeAll(async () => { pool = appPool(4); ap = approverPool(2); op = operatorPool(2); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-delegated-')); renders = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-delegated-render-')); });
afterAll(async () => { await pool.end(); await ap.end(); await op.end(); fs.rmSync(casRoot, { recursive: true, force: true }); fs.rmSync(renders, { recursive: true, force: true }); });

const PRINCIPAL = 'policy-service';   // registered test approver key (tests/helpers/signers.ts)
const build = (synthetic = false, bytes?: Buffer) => buildPublication(pool, casRoot, { platform: 'instagram', provider: 'meta_graph', subject: `1784140${crypto.randomInt(1e8, 1e9)}`, synthetic, ...(bytes && { bytes }) });
/** the worker's edit record for the released asset: what the renderer burned (label metadata) */
const editRecord = async (b: Built, label: unknown) => {
  const sha = b.manifest.assetSha256;
  await withScope(pool, b, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'worker','production.edit_assembled','creative_brief',gen_random_uuid()::text,$3::jsonb)`, [b.tenantId, b.brandId, JSON.stringify({ assetSha256: sha, label })]));
};
const request = async (b: Built) => (await humanTask(pool, b.tenantId, b.brandId, { kind: 'release_approval_request', type: 'release_approval', subject: b.manifestId, detail: { manifestId: b.manifestId, publicationId: b.publicationId, platform: 'instagram' } })).jobId!;
const state = async (b: Built, id: string) => (await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [id]))).rows[0].state as string;
const DEL = { principal: PRINCIPAL, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', markets: ['US'], providers: ['meta_graph'], validDays: 14 };
const draft = (o: object = {}) => ({ brandId: 'x', platform: 'instagram', objective: 'reach', hook: 'h', script: 'Same table, same mates.', caption: 'c', cta: 'Tell me who notices first',
  shots: [{ startS: 0, endS: 1, purpose: 'hook', description: 'friends at a table' }, { startS: 1, endS: 6, purpose: 'effect', description: 'month 6 at the same table', onScreenText: 'Month 6 · Dramatisation' }], disclosure: { aiGenerated: true }, ...o });
const critic = async (b: Built, d: object, pass = true) => {
  const brief = (await withScope(pool, b, c => c.query(`SELECT creative_brief_id FROM oge.publications WHERE id=$1`, [b.publicationId]))).rows[0].creative_brief_id as string;
  await withScope(pool, b, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'worker','creative.draft','creative_brief',$3,$4::jsonb)`, [b.tenantId, b.brandId, brief, JSON.stringify({ text: 't', draft: d, critique: { pass } })]));
};

describe('owner-delegated release approver', () => {
  it('no delegation → nothing signed; the worker role cannot create a delegation; the operator can (recorded with source + date)', async () => {
    const b = await build(true); const T = { tenantId: b.tenantId }; const job = await request(b); await critic(b, draft());
    { const r0 = (await runDelegatedApprover(ap, T, { principal: PRINCIPAL, privateKey: APPROVER.privateKey, casRoot }))[0]!; expect(r0.approved).toBe(false); expect(r0.reasons).toContain('no_owner_delegation'); }
    expect(await state(b, job)).toBe('QUEUED');
    expect(validateReleaseDelegation({ ...DEL, validDays: 90 })).toContain('validDays(1..30)');
    await expect(grantReleaseDelegation(pool, b, DEL, { dryRun: false })).rejects.toThrow(/row-level security|policy/);
    const g = await grantReleaseDelegation(op, b, DEL, { dryRun: false }); expect(g.row.approved_by).toContain('owner chat 2026-12-02');
    expect((await runDelegatedApprover(ap, T, { principal: PRINCIPAL, privateKey: APPROVER.privateKey, casRoot }))[0]!.reasons).toEqual(['effect_label_render_unverified', 'label:label_meta_missing']);   // result shot, no render record → owner
    await critic(b, draft({ shots: [{ startS: 0, endS: 1, purpose: 'hook', description: 'friends at a table' }, { startS: 1, endS: 6, purpose: 'context', description: 'the same table, laughing' }] }));
    const r = await runDelegatedApprover(ap, T, { principal: PRINCIPAL, privateKey: APPROVER.privateKey, casRoot });
    expect(r[0]).toMatchObject({ approved: true }); expect(await state(b, job)).toBe('SUCCEEDED');
    const a = (await withScope(pool, b, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='release.delegated_approval'`))).rows[0].detail;
    expect(a).toMatchObject({ jobId: job, delegationScopeId: g.scopeId });
  });
  it('AI result shot: signs only when the plate is IN the pixels of the exact CAS asset (decoded frames); an unlabelled render with the same record stays with the owner', async () => {
    const R: { labelled: RenderResult; plain: RenderResult } = await renderLabelFixture(renders);   // real ffmpeg renders (only this test needs them)
    const ok = await build(true, fs.readFileSync(R.labelled.out)); await request(ok); await critic(ok, draft()); await grantReleaseDelegation(op, ok, DEL, { dryRun: false }); await editRecord(ok, R.labelled.label);
    const r1 = (await runDelegatedApprover(ap, { tenantId: ok.tenantId }, { principal: PRINCIPAL, privateKey: APPROVER.privateKey, casRoot }))[0]!;
    expect(r1).toMatchObject({ approved: true, reasons: [] });
    const bad = await build(true, fs.readFileSync(R.plain.out)); await request(bad); await critic(bad, draft()); await grantReleaseDelegation(op, bad, DEL, { dryRun: false }); await editRecord(bad, R.labelled.label);
    const r2 = (await runDelegatedApprover(ap, { tenantId: bad.tenantId }, { principal: PRINCIPAL, privateKey: APPROVER.privateKey, casRoot }))[0]!;
    expect(r2.approved).toBe(false); expect(r2.reasons).toContain('effect_label_render_unverified'); expect(r2.reasons.some(x => x.startsWith('label:label_not_visible'))).toBe(true);
  }, 300_000);
  it('gate failures stay with the owner: unlabelled AI result shot, AI draft without synthetic disclosure in the manifest, critic not passed, market outside', async () => {
    const cases: Array<[boolean, object, boolean, string]> = [
      [true, draft({ shots: [{ startS: 0, endS: 1, purpose: 'hook', description: 'x' }, { startS: 1, endS: 6, purpose: 'effect', description: 'month 6', onScreenText: 'Month 6' }] }), true, 'gate:ai_result_without_dramatisation_label'],
      [false, draft(), true, 'ai_disclosure_missing_in_manifest'],
      [true, draft(), false, 'critic_not_passed'],
    ];
    for (const [synthetic, d, pass, reason] of cases) {
      const b = await build(synthetic); const job = await request(b); await critic(b, d, pass); await grantReleaseDelegation(op, b, DEL, { dryRun: false });
      const r = await runDelegatedApprover(ap, { tenantId: b.tenantId }, { principal: PRINCIPAL, privateKey: APPROVER.privateKey, casRoot });
      expect(r[0]!.approved).toBe(false); expect(r[0]!.reasons).toContain(reason); expect(await state(b, job)).toBe('QUEUED');
    }
    const b = await build(true); await request(b); await critic(b, draft()); await grantReleaseDelegation(op, b, { ...DEL, markets: ['GB'] }, { dryRun: false });
    expect((await runDelegatedApprover(ap, { tenantId: b.tenantId }, { principal: PRINCIPAL, privateKey: APPROVER.privateKey, casRoot }))[0]!.reasons).toContain('market_outside_delegation');
  });
});

describe('owner-delegated release approver: the owner\'s daily limit', () => {
  it('ratePerDay 1 with one delegated approval already today: a covered release stays open (delegation_daily_limit_reached)', async () => {
    const b = await build(true); const job = await request(b); await critic(b, draft({ shots: [{ startS: 0, endS: 1, purpose: 'hook', description: 'x' }, { startS: 1, endS: 6, purpose: 'context', description: 'y' }] }));
    const g = await grantReleaseDelegation(op, b, { ...DEL, ratePerDay: 1 }, { dryRun: false });
    await withScope(pool, b, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'approver:x','release.delegated_approval','publication_manifest',$3,$4::jsonb)`,
      [b.tenantId, b.brandId, b.manifestId, JSON.stringify({ delegationScopeId: g.scopeId })]));
    const r = await runDelegatedApprover(ap, { tenantId: b.tenantId }, { principal: PRINCIPAL, privateKey: APPROVER.privateKey, casRoot });
    expect(r[0]!.reasons).toContain('delegation_daily_limit_reached'); expect(await state(b, job)).toBe('QUEUED');
  });
});
