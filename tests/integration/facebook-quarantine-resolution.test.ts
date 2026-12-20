/**
 * Acceptance G2. (1) routedReconcileHandler wires the disclosure verifier exactly per its design: validated route → AI label confirmed (PUBLIC_VERIFIED, evidence kept);
 * not configured / unvalidated / suspended → QUARANTINED. (2) QUARANTINED publications have a consumer: ONE operator task per publication (diagnosis) and an operator
 * action (oge_operator role, enforced by the database) that confirms WITH observed evidence or withdraws — never automatic, nothing deleted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { dispatch } from '../../engines/publishing-engine/delivery.js';
import { FacebookReelsAdapter } from '../../integrations/meta/facebook-reels.js';
import { pilotCheck, type VerifierConfig } from '../../integrations/meta/disclosure-verifier.js';
import { FakeGraph } from '../fakes/fake-graph.js';
import { AccountRouter, routedReconcileHandler, type DisclosureWiring } from '../../apps/worker/publish-routing.js';
import { CircuitBreaker, diagnosisHandlers } from '../../apps/worker/diagnosis.js';
import { listQuarantineReviews, resolveQuarantinedPublication, QuarantineError, type QuarantineEvidence } from '../../engines/publishing-engine/quarantine.js';
import { buildPublication, leaseFor, SIGNING_KEY, type Built } from '../fixtures/fake-instagram-publication.js';
import type { Lease } from '../../engines/orchestrator/tasks.js';

let pool: Pool, op: Pool, casRoot: string; const TOKEN = 'page-token-test-0123456789';
beforeAll(() => { pool = appPool(8); op = operatorPool(4); casRoot = fs.mkdtempSync(path.join(process.env.OGE_TEST_TMP ?? os.tmpdir(), 'fbq-')); });
afterAll(async () => { await pool.end(); await op.end(); });

const cfgFor = (seen: () => boolean): VerifierConfig => ({ route: 'public_page_render', apiVersion: 'v27.0', policyVersion: 1, labelPatterns: [/\bAI info\b/i], auditSamplePercent: 0,
  render: async url => ({ finalUrl: url, visibleText: seen() ? 'Reel · AI info · Page' : 'Reel · Page', snapshot: Buffer.from(url + seen()) }) });
async function published() {
  const b = await buildPublication(pool, casRoot, { platform: 'facebook', provider: 'meta', subject: `10${String(Date.now()).slice(-10)}${Math.floor(Math.random() * 1000)}`, bytes: crypto.randomBytes(512) });
  const g = new FakeGraph(b.manifest.accountExternalId, TOKEN, {}); const ad = new FacebookReelsAdapter(g, { tokenFor: async () => TOKEN });
  const d = await dispatch(pool, b, await leaseFor(pool, b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: SIGNING_KEY, adapter: ad, casRoot }); expect(d.status).toBe('ACKNOWLEDGED');
  const router = new AccountRouter(pool, { 'meta/facebook': () => ad }, { read: () => TOKEN });
  return { b, g, ad, router };
}
const lease = (tenantId: string) => ({ jobId: crypto.randomUUID(), tenantId, brandId: null, campaignId: null, token: '1', workerId: 't', attempt: 1, kind: 'reconcile_publications', payload: {} }) as Lease;
const reconcileVia = async (t: Awaited<ReturnType<typeof published>>, disclosure?: DisclosureWiring) => {
  const h = routedReconcileHandler({ router: t.router, ...(disclosure && { disclosure }) }); const r = await h({ pool, lease: lease(t.b.tenantId), scope: { tenantId: t.b.tenantId }, signal: new AbortController().signal }); expect(r.ok).toBe(true); return r;
};
const row = (b: Built) => withScope(pool, b, c => c.query(`SELECT p.state, p.observed_visibility, p.observed_labels, o.state AS ob, j.state AS job FROM oge.publications p LEFT JOIN oge.outbox o ON o.logical_effect_key=$2 LEFT JOIN oge.jobs j ON j.id=o.job_id WHERE p.id=$1`, [b.publicationId, b.manifest.logicalEffectKey])).then(r => r.rows[0]);
const pilot = async (T: { tenantId: string }, cfg: VerifierConfig, n = 5) => { for (let i = 0; i < n; i++) await pilotCheck(op, T, cfg, { platform: 'facebook', pageId: '1', remoteId: `30000000000${i}`, publicUrl: `https://www.facebook.com/reel/30000000000${i}`, humanSaw: 'present' }); };

describe('G2 (1) disclosure verifier wired into the routed reconcile (validated route only)', () => {
  it('no verifier configured → fail closed: QUARANTINED', async () => {
    const t = await published(); await reconcileVia(t); expect((await row(t.b)).state).toBe('QUARANTINED');
  });
  it('configured but the route is unvalidated → QUARANTINED (exception review); no auto check is recorded', async () => {
    const t = await published(); await reconcileVia(t, { config: cfgFor(() => true) }); expect((await row(t.b)).state).toBe('QUARANTINED');
    expect((await withScope(pool, t.b, c => c.query(`SELECT count(*)::int n FROM oge.disclosure_checks WHERE human_result IS NULL`))).rows[0].n).toBe(0);
  });
  it('VALIDATED route (5 agreeing pilot checks on the operator role) → AI label confirmed automatically: PUBLIC_VERIFIED with evidence kept', async () => {
    const t = await published(); const cfg = cfgFor(() => true); await pilot({ tenantId: t.b.tenantId }, cfg);
    await reconcileVia(t, { config: cfg }); const r = await row(t.b); expect(r).toMatchObject({ state: 'PUBLIC_VERIFIED', ob: 'VERIFIED', job: 'SUCCEEDED' });
    const ev = (await withScope(pool, t.b, c => c.query(`SELECT verifier_result, evidence_sha256 IS NOT NULL AS has_ev, observed_label FROM oge.disclosure_checks WHERE human_result IS NULL`))).rows; expect(ev).toEqual([{ verifier_result: 'present', has_ev: true, observed_label: 'AI info' }]);
  });
  it('validated route but the label is NOT visible (or the route is suspended) → QUARANTINED', async () => {
    let visible = true; const cfg = cfgFor(() => visible); const t = await published(); await pilot({ tenantId: t.b.tenantId }, cfg); visible = false;
    await reconcileVia(t, { config: cfg }); expect((await row(t.b)).state).toBe('QUARANTINED');
  });
});

describe('G2 (2) quarantined publications: one operator task, operator-role resolution with evidence, never automatic', () => {
  const diag = (t: Awaited<ReturnType<typeof published>>) => diagnosisHandlers({ breaker: new CircuitBreaker(pool, t.b.tenantId) }).diagnose_failures!({ pool, lease: lease(t.b.tenantId), scope: { tenantId: t.b.tenantId }, signal: new AbortController().signal });
  const tasks = (b: Built) => withScope(pool, b, c => c.query(`SELECT payload->>'type' AS type, state, payload->>'publicationId' AS pid FROM oge.jobs WHERE kind='human_task' ORDER BY created_at`)).then(r => r.rows);
  const observed = (b: Built) => ({ accountExternalId: b.manifest.accountExternalId, visibility: 'public', labels: { own_brand: true, synthetic: true, paid_partnership: false } });
  async function quarantined() { const t = await published(); await reconcileVia(t); expect((await row(t.b)).state).toBe('QUARANTINED'); return t; }

  it('diagnosis opens exactly ONE publication_quarantine task (re-running adds none, no generic ambiguous task); the review list shows it', async () => {
    const t = await quarantined(); await diag(t); await diag(t);
    expect(await tasks(t.b)).toEqual([{ type: 'publication_quarantine', state: 'QUEUED', pid: t.b.publicationId }]);
    const rv = await listQuarantineReviews(op, { tenantId: t.b.tenantId }); expect(rv).toHaveLength(1); expect(rv[0]).toMatchObject({ publicationId: t.b.publicationId, platform: 'facebook', manifestDisclosures: { synthetic: true } });
  });
  it('confirm with matching observed evidence: PUBLIC_VERIFIED, outbox VERIFIED, job SUCCEEDED, task closed, resolution + audit kept; a second resolution is refused', async () => {
    const t = await quarantined(); await diag(t);
    const r = await resolveQuarantinedPublication(op, { tenantId: t.b.tenantId }, { publicationId: t.b.publicationId, decision: 'confirm', operator: 'suat', evidence: { note: 'Opened the reel logged in as the Page admin: "AI info" label visible.', observed: observed(t.b), url: 'https://www.facebook.com/reel/1' } });
    expect(r).toEqual({ decision: 'confirm', state: 'PUBLIC_VERIFIED' });
    expect(await row(t.b)).toMatchObject({ state: 'PUBLIC_VERIFIED', ob: 'VERIFIED', job: 'SUCCEEDED', observed_visibility: 'public', observed_labels: { synthetic: true } });
    expect((await tasks(t.b))[0]).toMatchObject({ state: 'SUCCEEDED' });
    const res = (await withScope(pool, t.b, c => c.query(`SELECT decision, resolved_by, evidence->>'note' AS note FROM oge.publication_resolutions`))).rows; expect(res).toEqual([{ decision: 'confirm', resolved_by: 'suat', note: expect.stringContaining('AI info') }]);
    expect((await withScope(pool, t.b, c => c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action='publication.quarantine_resolved'`))).rows[0].n).toBe(1);
    await expect(resolveQuarantinedPublication(op, { tenantId: t.b.tenantId }, { publicationId: t.b.publicationId, decision: 'withdraw', operator: 'suat', evidence: { note: 'second attempt must be refused' } })).rejects.toMatchObject({ code: 'not_quarantined' });
    expect(await listQuarantineReviews(op, { tenantId: t.b.tenantId })).toHaveLength(0);
  });
  it('confirm is refused unless the OBSERVED account / visibility / labels equal the manifest (evidence required)', async () => {
    const t = await quarantined(); const ev = (o: unknown, note = 'looked at the live reel in the Page UI'): QuarantineEvidence => ({ note, observed: o as never });
    const go = (e: QuarantineEvidence) => resolveQuarantinedPublication(op, { tenantId: t.b.tenantId }, { publicationId: t.b.publicationId, decision: 'confirm', operator: 'suat', evidence: e });
    await expect(go({ note: 'looked at the live reel in the Page UI' })).rejects.toMatchObject({ code: 'confirm_evidence_mismatch:account' });
    await expect(go(ev({ ...observed(t.b), accountExternalId: 'someone-else' }))).rejects.toMatchObject({ code: 'confirm_evidence_mismatch:account' });
    await expect(go(ev({ ...observed(t.b), visibility: 'private' }))).rejects.toMatchObject({ code: 'confirm_evidence_mismatch:visibility' });
    await expect(go(ev({ ...observed(t.b), labels: { own_brand: true, synthetic: false, paid_partnership: false } }))).rejects.toMatchObject({ code: 'confirm_evidence_mismatch:labels' });
    await expect(go(ev(observed(t.b), 'short'))).rejects.toMatchObject({ code: 'evidence_note_required' });
    expect((await row(t.b)).state).toBe('QUARANTINED');
  });
  it('withdraw: no state is rewritten, nothing deleted; the resolution closes the review and the task', async () => {
    const t = await quarantined(); await diag(t);
    expect(await resolveQuarantinedPublication(op, { tenantId: t.b.tenantId }, { publicationId: t.b.publicationId, decision: 'withdraw', operator: 'suat', evidence: { note: 'AI label missing on the live reel; reel taken down in the Page UI.' } })).toEqual({ decision: 'withdraw', state: 'QUARANTINED' });
    expect(await row(t.b)).toMatchObject({ state: 'QUARANTINED', ob: 'QUARANTINED' }); expect((await tasks(t.b))[0]).toMatchObject({ state: 'SUCCEEDED' });
    expect(await listQuarantineReviews(op, { tenantId: t.b.tenantId })).toHaveLength(0);
  });
  it('NEVER automatic: the worker role (oge_app) can neither release a QUARANTINED publication/outbox nor write a resolution; the operator role can only do it with a recorded confirmation', async () => {
    const t = await quarantined(); const S = { tenantId: t.b.tenantId };
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.publications SET state='PUBLIC_VERIFIED' WHERE id=$1`, [t.b.publicationId]))).rejects.toThrow(/human act|operator/);
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.outbox SET state='VERIFIED' WHERE logical_effect_key=$1`, [t.b.manifest.logicalEffectKey]))).rejects.toThrow(/human act|operator/);
    await expect(withScope(pool, S, c => c.query(`INSERT INTO oge.publication_resolutions(tenant_id, brand_id, publication_id, decision, evidence, resolved_by, previous_state) VALUES ($1,$2,$3,'confirm','{"note":"forged by the worker role"}','x1','QUARANTINED')`, [t.b.tenantId, t.b.brandId, t.b.publicationId]))).rejects.toThrow(/row-level security|policy/);
    await expect(withScope(op, S, c => c.query(`UPDATE oge.publications SET state='PUBLIC_VERIFIED' WHERE id=$1`, [t.b.publicationId]))).rejects.toThrow(/confirmation/);   // operator role without a recorded confirmation
    await expect(withScope(op, S, c => c.query(`UPDATE oge.publications SET state='RELEASED' WHERE id=$1`, [t.b.publicationId]))).rejects.toThrow(/confirmation/);
    expect((await row(t.b)).state).toBe('QUARANTINED');
    expect(QuarantineError).toBeDefined();
  });
});
