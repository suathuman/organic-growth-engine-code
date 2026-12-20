/**
 * WP-2: the release approver and the independent QA reviewer as PRODUCTION tools (apps/principals/*; the CLIs scripts/approver.ts and
 * scripts/reviewer.ts are thin wrappers). The approver signs only the digest it was shown and never a manifest preflight already denies;
 * the reviewer must give an explicit verdict per evidence kind, and a FAIL is recorded as FAIL. Each request is acted on exactly once.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, approverPool, asOperator, operatorPool, reviewerPool } from '../helpers/db.js';
import { keyFor } from '../../infrastructure/storage/cas.js';
import { humanTask } from '../../apps/worker/diagnosis.js';
import { preflight } from '../../engines/publishing-engine/preflight.js';
import { verifyAttestation } from '../../guardian/permissions/evidence-attest.js';
import { declineApprovalRequest, listApprovalRequests, reviewApprovalRequest, signApprovalRequest } from '../../apps/principals/approver.js';
import { attestQaRequest, listQaRequests, showQaRequest } from '../../apps/principals/reviewer.js';
import { buildPublication, type Built } from '../fixtures/fake-instagram-publication.js';
import { APPROVER, REVIEWER } from '../helpers/signers.js';

let pool: Pool; let ap: Pool; let rv: Pool; let casRoot = '';
beforeAll(async () => { pool = appPool(4); ap = approverPool(2); rv = reviewerPool(2); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-principals-')); });
afterAll(async () => { await pool.end(); await ap.end(); await rv.end(); fs.rmSync(casRoot, { recursive: true, force: true }); });

const build = () => buildPublication(pool, casRoot, { platform: 'instagram', provider: 'meta_graph', subject: `1784140${crypto.randomInt(1e8, 1e9)}` });
const requestApproval = async (b: Built) => (await humanTask(pool, b.tenantId, b.brandId, { kind: 'release_approval_request', type: 'release_approval', subject: b.manifestId,
  detail: { manifestId: b.manifestId, publicationId: b.publicationId, platform: 'instagram' } })).jobId!;
const jobState = async (b: Built, id: string) => (await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [id]))).rows[0].state as string;

describe('release approver', () => {
  it('shows manifest + preflight verdict; signs ONLY the reviewed digest; the signature passes preflight; acts once', async () => {
    const b = await build(); const T = { tenantId: b.tenantId }; const job = await requestApproval(b);
    expect((await listApprovalRequests(ap, T)).map(r => r.jobId)).toEqual([job]);
    const rv = await reviewApprovalRequest(ap, T, job, new Date(), casRoot);
    expect(rv.manifest.accountExternalId).toBe(b.manifest.accountExternalId); expect(rv.preflight.findings).toEqual([]); expect(rv.scope).not.toBeNull();
    await expect(signApprovalRequest(ap, T, job, { principal: 'policy-service', privateKey: APPROVER.privateKey, expectDigest: '0'.repeat(64), casRoot })).rejects.toThrow(/not the one you reviewed/);
    expect(await jobState(b, job)).toBe('QUEUED');                                                     // nothing consumed by a refused sign
    const s = await signApprovalRequest(ap, T, job, { principal: 'policy-service', privateKey: APPROVER.privateKey, expectDigest: rv.digest, casRoot });
    expect(await jobState(b, job)).toBe('SUCCEEDED');
    const pf = await withScope(pool, b, c => preflight(c, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: s.approvalId, casRoot }));
    expect(pf.findings.filter(f => f.code.startsWith('approval_'))).toEqual([]);                       // the approval this tool wrote verifies
    await expect(signApprovalRequest(ap, T, job, { principal: 'policy-service', privateKey: APPROVER.privateKey, expectDigest: rv.digest, casRoot })).rejects.toThrow(/no open/);
  });
  it('a manifest preflight already DENIES is never signed (bytes missing from the store)', async () => {
    const b = await build(); const T = { tenantId: b.tenantId }; const job = await requestApproval(b);
    fs.rmSync(path.join(casRoot, keyFor(b.tenantId, b.brandId, b.manifest.assetSha256)));
    const rv = await reviewApprovalRequest(ap, T, job, new Date(), casRoot);
    expect(rv.preflight.decision).toBe('DENIED'); expect(rv.preflight.findings.map(f => f.code)).toContain('asset_bytes_missing_or_tampered');
    await expect(signApprovalRequest(ap, T, job, { principal: 'policy-service', privateKey: APPROVER.privateKey, expectDigest: rv.digest, casRoot })).rejects.toThrow(/asset_bytes_missing/);
    expect(await jobState(b, job)).toBe('QUEUED');
    expect((await withScope(pool, b, c => c.query(`SELECT count(*)::int n FROM oge.approvals WHERE manifest_id=$1 AND approved_by='policy-service' AND created_at > now() - interval '1 minute' AND id <> $2`, [b.manifestId, b.approvalId]))).rows[0].n).toBe(0);
  });
});

describe('release approver: atomic full check and decline', () => {
  it('a denial only visible WITH the approval (policy no longer current) rolls back claim + approval: request stays open, no row', async () => {
    const b = await build(); const T = { tenantId: b.tenantId }; const job = await requestApproval(b);
    const rv = await reviewApprovalRequest(ap, T, job, new Date(), casRoot); expect(rv.preflight.findings).toEqual([]);   // the preview cannot see it
    await asOperator(T, c => c.query(`UPDATE oge.policy_versions SET active=false WHERE tenant_id=$1`, [b.tenantId]));
    await expect(signApprovalRequest(ap, T, job, { principal: 'policy-service', privateKey: APPROVER.privateKey, expectDigest: rv.digest, casRoot })).rejects.toThrow(/policy_not_current/);
    expect(await jobState(b, job)).toBe('QUEUED');
    const att = (await withScope(pool, b, c => c.query(`SELECT count(*)::int n FROM oge.job_attempts WHERE job_id=$1`, [job]))).rows[0].n; expect(att).toBe(0);   // the claim was rolled back too
    expect((await withScope(pool, b, c => c.query(`SELECT count(*)::int n FROM oge.approvals WHERE manifest_id=$1 AND id <> $2`, [b.manifestId, b.approvalId]))).rows[0].n).toBe(0);
  });
  it('decline needs a reason, closes the request FAILED_TERMINAL with an audit row; it cannot be signed afterwards', async () => {
    const b = await build(); const T = { tenantId: b.tenantId }; const job = await requestApproval(b);
    await expect(declineApprovalRequest(ap, T, job, { principal: 'policy-service', reason: 'no' })).rejects.toThrow(/reason/);
    expect(await declineApprovalRequest(ap, T, job, { principal: 'policy-service', reason: 'caption overstates the product claim' })).toEqual({ declined: true });
    expect(await jobState(b, job)).toBe('FAILED_TERMINAL');
    const a = (await withScope(pool, b, c => c.query(`SELECT actor, detail->>'reason' AS reason FROM oge.audit_events WHERE action='release.approval_declined' AND object_id=$1`, [b.manifestId]))).rows;
    expect(a).toEqual([{ actor: 'approver:policy-service', reason: 'caption overstates the product claim' }]);
    await expect(signApprovalRequest(ap, T, job, { principal: 'policy-service', privateKey: APPROVER.privateKey, expectDigest: '0'.repeat(64), casRoot })).rejects.toThrow(/no open/);
  });
});

describe('independent QA reviewer', () => {
  it('needs an explicit verdict per kind; a FAIL is recorded as FAIL with a verifiable attestation; acts once', async () => {
    const b = await build(); const T = { tenantId: b.tenantId }; const sha = b.manifest.assetSha256;
    const job = (await humanTask(pool, b.tenantId, b.brandId, { kind: 'qa_review_request', type: 'qa_review', subject: sha, detail: { briefId: crypto.randomUUID(), assetSha256: sha } })).jobId!;
    expect((await listQaRequests(rv, T)).map(r => r.jobId)).toEqual([job]);
    const shown = await showQaRequest(rv, T, job); expect(shown.asset?.sha256).toBe(sha); expect(shown.casKey).toBe(keyFor(b.tenantId, b.brandId, sha));
    await expect(attestQaRequest(rv, T, job, { principal: 'independent-reviewer', privateKey: REVIEWER.privateKey, verdicts: { quality_independent: 'PASS', quality_technical: 'PASS' } as never })).rejects.toThrow(/rights must be PASS or FAIL/);
    expect(await jobState(b, job)).toBe('QUEUED');
    await attestQaRequest(rv, T, job, { principal: 'independent-reviewer', privateKey: REVIEWER.privateKey, verdicts: { quality_independent: 'PASS', quality_technical: 'PASS', rights: 'FAIL' } });
    expect(await jobState(b, job)).toBe('SUCCEEDED');
    const ev = (await withScope(pool, b, c => c.query(`SELECT kind, verdict, verified_by, valid_until, attestation FROM oge.evidence_records WHERE subject_ref=$1 AND source='reviewer' ORDER BY kind`, [sha]))).rows;
    expect(ev.map(e => `${e.kind}:${e.verdict}`)).toEqual(['quality_independent:PASS', 'quality_technical:PASS', 'rights:FAIL']);
    const pem = REVIEWER.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    for (const e of ev) expect(verifyAttestation({ tenantId: b.tenantId, brandId: b.brandId, kind: e.kind, subjectRef: sha, verdict: e.verdict, validUntil: (e.valid_until as Date).toISOString(), verifiedBy: 'independent-reviewer' }, e.attestation, pem)).toBe(true);
    await expect(attestQaRequest(rv, T, job, { principal: 'independent-reviewer', privateKey: REVIEWER.privateKey, verdicts: { quality_independent: 'PASS', quality_technical: 'PASS', rights: 'PASS' } })).rejects.toThrow(/no open/);
  });
});

describe('principal DB roles (0038): the key alone is not enough', () => {
  const approvalRow = async (b: Built) => (await withScope(pool, b, c => c.query(`SELECT tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at FROM oge.approvals WHERE id=$1`, [b.approvalId]))).rows[0];
  const insApproval = (p: Pool, b: Built, r: Record<string, unknown>) => withScope(p, b, c => c.query(`INSERT INTO oge.approvals(tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [r.tenant_id, r.brand_id, r.manifest_id, r.manifest_digest, r.scope_id, r.permission_epoch, r.policy_version, r.signature, r.approved_by, r.expires_at]));
  const insEvidence = (p: Pool, b: Built, kind: string) => withScope(p, b, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,$3,'asset',$4,'x','independent-reviewer','PASS',now()+interval '1 day')`, [b.tenantId, b.brandId, kind, b.manifest.assetSha256]));
  it('a validly SIGNED approval cannot be inserted by the worker, the operator or the reviewer role — only by the approver role', async () => {
    const b = await build(); const r = await approvalRow(b); const op = operatorPool(1);
    try {
      await expect(insApproval(pool, b, r)).rejects.toThrow(/permission denied/);      // oge_app: no INSERT grant
      await expect(insApproval(op, b, r)).rejects.toThrow(/permission denied/);        // oge_operator inherits oge_app only
      await expect(insApproval(rv, b, r)).rejects.toThrow(/permission denied/);
      await insApproval(ap, b, r);                                                        // same signed row: accepted from the approver role
    } finally { await op.end(); }
  });
  it('QA / rights evidence only from the reviewer role; other kinds stay writable by the worker; the approver cannot write QA evidence', async () => {
    const b = await build(); const op = operatorPool(1);
    try {
      for (const kind of ['quality_independent', 'quality_technical', 'rights']) {
        await expect(insEvidence(pool, b, kind)).rejects.toThrow(/row-level security/);
        await expect(insEvidence(op, b, kind)).rejects.toThrow(/row-level security/);
        await expect(insEvidence(ap, b, kind)).rejects.toThrow(/row-level security/);
        await insEvidence(rv, b, kind);
      }
      await insEvidence(pool, b, 'label');
    } finally { await op.end(); }
  });
  it('role membership: no production role is a member of the principal roles; approver and reviewer are separate', async () => {
    const q = (await pool.query(`SELECT pg_has_role('oge_app','oge_approver','MEMBER') a1, pg_has_role('oge_app','oge_reviewer','MEMBER') a2, pg_has_role('oge_operator','oge_approver','MEMBER') o1, pg_has_role('oge_operator','oge_reviewer','MEMBER') o2,
      pg_has_role('oge_approver','oge_reviewer','MEMBER') x1, pg_has_role('oge_reviewer','oge_approver','MEMBER') x2`)).rows[0];
    expect(Object.values(q).every(v => v === false)).toBe(true);
  });
});
