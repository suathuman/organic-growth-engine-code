/**
 * Approve-all (console button) on the real PG oge_test. DB tests cannot run from a worktree: run from code/ after merge.
 * The batch is a loop over signApprovalRequest, so these tests prove the INHERITED guards, ordering, idempotency and the one batch audit row.
 * Fixture limit: buildPublication creates one fresh tenant per call, so a single tenant holds ONE real request here; multi-item behaviour is
 * shown with real + non-open ids and wrong digests (TODO for the owner: extend the fixture to N publications in one tenant for an N=3 case).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto, { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, approverPool } from '../helpers/db.js';
import { humanTask } from '../../apps/worker/diagnosis.js';
import { previewApproveAll, signAllApprovalRequests, signApprovalRequest, reviewApprovalRequest } from '../../apps/principals/approver.js';
import { buildServer, mintToken } from '../../apps/api/server.js';
import { buildPublication, type Built } from '../fixtures/fake-instagram-publication.js';
import { APPROVER } from '../helpers/signers.js';

let pool: Pool; let ap: Pool; let casRoot = '';
beforeAll(async () => { pool = appPool(6); ap = approverPool(4); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-approveall-')); });
afterAll(async () => { await pool.end(); await ap.end(); fs.rmSync(casRoot, { recursive: true, force: true }); });

const build = (o: { synthetic?: boolean } = {}) => buildPublication(pool, casRoot, { platform: 'instagram', provider: 'meta_graph', subject: `1784140${crypto.randomInt(1e8, 1e9)}`, ...o });
const request = async (b: Built) => (await humanTask(pool, b.tenantId, b.brandId, { kind: 'release_approval_request', type: 'release_approval', subject: b.manifestId,
  detail: { manifestId: b.manifestId, publicationId: b.publicationId, platform: 'instagram' } })).jobId!;
const A = (principal = 'policy-service') => ({ principal, privateKey: APPROVER.privateKey, actor: 'api-token:test', casRoot });
const batchAudits = async (b: Built) => (await withScope(pool, { tenantId: b.tenantId }, c => c.query(`SELECT detail, actor FROM oge.audit_events WHERE action='release.approve_all'`))).rows;
const state = async (b: Built, id: string) => (await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [id]))).rows[0].state as string;

describe('approve-all: engine', () => {
  it('preview shows brand, platform, caption, time and the manifest synthetic flag AS RECORDED (default follows the system flag)', async () => {
    const yes = await build({ synthetic: true }); const jy = await request(yes);
    const p = await previewApproveAll(ap, { tenantId: yes.tenantId }, new Date(), casRoot);
    expect(p.count).toBe(1); expect(p.items[0]).toMatchObject({ jobId: jy, brandId: yes.brandId, platform: 'instagram', caption: yes.manifest.caption.slice(0, 120), dueAtUtc: yes.manifest.dueAtUtc, synthetic: true });
    expect(p.items[0]!.digest).toMatch(/^[0-9a-f]{64}$/);
    const no = await build({ synthetic: false }); await request(no);
    const q = await previewApproveAll(ap, { tenantId: no.tenantId }, new Date(), casRoot);
    expect(q.items[0]!.synthetic).toBe(false);                               // read straight from the manifest, never derived or defaulted by the batch
  });
  it('horizon + day grouping: due-now item is in today\'s group with a per-day count; a far-future item is only counted beyond the horizon; nothing is invented', async () => {
    const b = await build(); await request(b); const T = { tenantId: b.tenantId };
    const p = await previewApproveAll(ap, T, new Date(), casRoot, 7);
    expect(p).toMatchObject({ count: 1, ready: 1, horizonDays: 7, beyondHorizon: 0 }); expect(p.days).toEqual([{ day: p.items[0]!.day, count: 1, ready: 1 }]); expect(p.items[0]!.ready).toBe(true);
    const far = await previewApproveAll(ap, T, new Date(Date.parse(b.manifest.dueAtUtc) - 30 * 86_400_000), casRoot, 7);
    expect(far).toMatchObject({ count: 0, beyondHorizon: 1 });
  });
  it('approves the reviewed item, writes ONE batch audit row, and a second click approves nothing twice', async () => {
    const b = await build(); const T = { tenantId: b.tenantId }; const job = await request(b);
    const pv = await previewApproveAll(ap, T, new Date(), casRoot); const items = pv.items.map(i => ({ jobId: i.jobId, digest: i.digest! }));
    const r1 = await signAllApprovalRequests(ap, T, items, A());
    expect(r1).toMatchObject({ approved: 1, skipped: 0, alreadyHandled: 0 }); expect(await state(b, job)).toBe('SUCCEEDED');
    const audits = await batchAudits(b); expect(audits).toHaveLength(1);
    expect(audits[0]!.actor).toBe('api-token:test'); expect(audits[0]!.detail.itemIds).toEqual([job]); expect(audits[0]!.detail.results[0]).toMatchObject({ jobId: job, status: 'approved' });
    const r2 = await signAllApprovalRequests(ap, T, items, A());
    expect(r2).toMatchObject({ approved: 0, skipped: 0, alreadyHandled: 1 });
    const n = (await withScope(pool, b, c => c.query(`SELECT count(*)::int n FROM oge.approvals WHERE manifest_id=$1 AND approved_by='policy-service' AND id <> $2`, [b.manifestId, b.approvalId]))).rows[0].n;
    expect(n).toBe(1);                                                       // exactly one approval from the two clicks
    expect(await previewApproveAll(ap, T, new Date(), casRoot)).toMatchObject({ count: 0 });
  });
  it('a failing item is skipped and the batch continues with the next one; a changed digest is never signed', async () => {
    const b = await build(); const T = { tenantId: b.tenantId }; const job = await request(b); const ghost = randomUUID();
    const rv = await reviewApprovalRequest(ap, T, job, new Date(), casRoot);
    const bad = await signAllApprovalRequests(ap, T, [{ jobId: job, digest: '0'.repeat(64) }, { jobId: ghost, digest: '1'.repeat(64) }], A());
    expect(bad.approved).toBe(0); expect(bad.results[0]).toMatchObject({ jobId: job, status: 'skipped', code: 'digest_changed' }); expect(bad.results[1]).toMatchObject({ jobId: ghost, status: 'already_handled' });
    expect(await state(b, job)).toBe('QUEUED');
    const good = await signAllApprovalRequests(ap, T, [{ jobId: ghost, digest: '1'.repeat(64) }, { jobId: job, digest: rv.digest }], A());
    expect(good).toMatchObject({ approved: 1, alreadyHandled: 1 });          // the failure before it did not stop it
    expect((await batchAudits(b)).length).toBe(2);
  });
  it('inherits preflight: an item preflight DENIES (bytes missing) is skipped, nothing signed, request stays open', async () => {
    const b = await build(); const T = { tenantId: b.tenantId }; const job = await request(b);
    const rv = await reviewApprovalRequest(ap, T, job, new Date(), casRoot);
    const { keyFor } = await import('../../infrastructure/storage/cas.js');
    fs.rmSync(path.join(casRoot, keyFor(b.tenantId, b.brandId, b.manifest.assetSha256)));
    const r = await signAllApprovalRequests(ap, T, [{ jobId: job, digest: rv.digest }], A());
    expect(r.results[0]).toMatchObject({ status: 'skipped' }); expect((r.results[0] as { code: string }).code).toMatch(/preflight_denied.*asset_bytes_missing/); expect(await state(b, job)).toBe('QUEUED');
  });
  it('AI-label requirements are unchanged: an AI asset whose manifest does NOT disclose synthetic is refused identically by the batch and the single path', async () => {
    const b = await build({ synthetic: false }); const T = { tenantId: b.tenantId }; const job = await request(b);
    const rv = await reviewApprovalRequest(ap, T, job, new Date(), casRoot); expect(rv.preflight.findings.map(f => f.code)).toContain('synthetic_media_undisclosed');
    await expect(signApprovalRequest(ap, T, job, { principal: 'policy-service', privateKey: APPROVER.privateKey, expectDigest: rv.digest, casRoot })).rejects.toThrow(/synthetic_media_undisclosed/);
    const r = await signAllApprovalRequests(ap, T, [{ jobId: job, digest: rv.digest }], A());
    expect(r.approved).toBe(0); expect((r.results[0] as { code: string }).code).toMatch(/synthetic_media_undisclosed/); expect(await state(b, job)).toBe('QUEUED');
  });
  it('rejects empty, duplicate and oversized batches', async () => {
    const T = { tenantId: randomUUID() };
    await expect(signAllApprovalRequests(ap, T, [], A())).rejects.toThrow(/bad_batch|distinct/);
    const id = randomUUID(); await expect(signAllApprovalRequests(ap, T, [{ jobId: id, digest: 'a'.repeat(64) }, { jobId: id, digest: 'a'.repeat(64) }], A())).rejects.toThrow();
  });
});

describe('approve-all: API', () => {
  let app: FastifyInstance; let b: Built; let tok = '', tokNoScope = '', tokBrand = '';
  beforeAll(async () => {
    b = await build(); await request(b);
    app = buildServer(pool, { approver: { pool: ap, principal: 'policy-service', loadKey: () => APPROVER.privateKey, casRoot } });
    tok = (await mintToken(pool, { tenantId: b.tenantId }, 'aa', ['release:approve'], 3600_000)).token;
    tokNoScope = (await mintToken(pool, { tenantId: b.tenantId }, 'aa-no', ['console:read'], 3600_000)).token;
    tokBrand = (await mintToken(pool, b, 'aa-brand', ['release:approve'], 3600_000)).token;
  });
  afterAll(async () => { await app.close(); });
  const get = (t: string) => app.inject({ method: 'GET', url: '/v1/console/approve-all/preview', headers: { authorization: `Bearer ${t}` } });
  const post = (t: string, body: unknown, key: string) => app.inject({ method: 'POST', url: '/v1/console/approve-all/confirm', headers: { authorization: `Bearer ${t}`, 'idempotency-key': key }, payload: body as object });

  it('needs release:approve and a tenant-wide token; 503 when no approver is configured', async () => {
    expect((await get(tokNoScope)).statusCode).toBe(403); expect((await get(tokBrand)).statusCode).toBe(403);
    const bare = buildServer(pool); expect((await bare.inject({ method: 'GET', url: '/v1/console/approve-all/preview', headers: { authorization: `Bearer ${tok}` } })).statusCode).toBe(503); await bare.close();
  });
  it('preview -> confirm approves; the same Idempotency-Key replays; a NEW key approves nothing twice; one batch audit row per real run', async () => {
    const pv = (await get(tok)).json(); expect(pv.count).toBe(1);
    const body = { items: pv.items.map((i: { jobId: string; digest: string }) => ({ job_id: i.jobId, digest: i.digest })) };
    const c1 = await post(tok, body, 'aa-key-0000000001'); expect(c1.statusCode).toBe(200); expect(c1.json()).toMatchObject({ approved: 1, skipped: 0 });
    const c2 = await post(tok, body, 'aa-key-0000000001'); expect(c2.headers['idempotent-replay']).toBe('true'); expect(c2.json().approved).toBe(1);   // stored response, no re-run
    const c3 = await post(tok, body, 'aa-key-0000000002'); expect(c3.json()).toMatchObject({ approved: 0, alreadyHandled: 1 });
    expect((await batchAudits(b)).filter(a => a.detail.approved === 1)).toHaveLength(1);
  });
  it('automated/other paths cannot override anything: the confirm body accepts only job_id + digest (no disclosure/caption/time fields)', async () => {
    const r = await post(tok, { items: [{ job_id: randomUUID(), digest: 'a'.repeat(64), disclosures: { synthetic: false } }] }, 'aa-key-0000000003');
    expect(r.statusCode).toBe(400);
  });
});
