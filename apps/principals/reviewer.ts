/**
 * WP-2 independent QA reviewer principal. Consumes `qa_review_request` jobs (written by qa_independent after a PASSING measured QC).
 * The reviewer sees the brief, the measured QC report and where the exact bytes are (CAS key + sha256), then records one verdict per
 * evidence kind, each Ed25519-attested with the reviewer's own key (caller supplies it: scripts/reviewer.ts reads the admin keychain).
 * A FAIL is recorded as FAIL — release preflight then refuses the asset; nothing here can turn a FAIL into a PASS later (evidence rows are
 * append-only and verified against the registered key of `verified_by` = this principal).
 * Runs on its own DB role oge_reviewer (0038): only that role may insert quality_independent / quality_technical / rights evidence.
 */
import type crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { claimIn, transitionIn } from '../../engines/orchestrator/tasks.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import { keyFor } from '../../infrastructure/storage/cas.js';

export const QA_KINDS = ['quality_independent', 'quality_technical', 'rights'] as const;
export type QaKind = (typeof QA_KINDS)[number];
export const QA_VALID_MS = 24 * 3_600_000;
export class ReviewerError extends Error { constructor(public code: string, msg?: string) { super(msg ?? code); this.name = 'ReviewerError'; } }
export interface QaRequest { jobId: string; brandId: string; briefId: string; assetSha256: string; createdAt: Date }

export async function listQaRequests(pool: Pool, tenant: { tenantId: string }, limit = 100): Promise<QaRequest[]> {
  const rows = (await withScope(pool, tenant, c => c.query(`SELECT id, brand_id, payload, created_at FROM oge.jobs WHERE kind='qa_review_request' AND state IN ('QUEUED','RETRYABLE') ORDER BY created_at LIMIT $1`, [limit]))).rows;
  return rows.map(r => ({ jobId: r.id, brandId: r.brand_id, briefId: r.payload.briefId, assetSha256: r.payload.assetSha256, createdAt: r.created_at }));
}

export async function showQaRequest(pool: Pool, tenant: { tenantId: string }, jobId: string) {
  const req = (await listQaRequests(pool, tenant, 1000)).find(r => r.jobId === jobId);
  if (!req) throw new ReviewerError('request_not_open', 'no open qa_review_request with that id');
  const S = { tenantId: tenant.tenantId, brandId: req.brandId };
  return withScope(pool, S, async c => {
    const asset = (await c.query(`SELECT sha256, byte_size, mime, origin, synthetic, storage_key FROM oge.media_assets WHERE sha256=$1`, [req.assetSha256])).rows[0] ?? null;
    const brief = (await c.query(`SELECT id, hypothesis, target_audience, hook_strategy, platforms, geo_markets, status FROM oge.creative_briefs WHERE id=$1`, [req.briefId])).rows[0] ?? null;
    const qc = (await c.query(`SELECT detail FROM oge.audit_events WHERE action='production.edit_assembled' AND object_type='creative_brief' AND object_id=$1 ORDER BY id`, [req.briefId])).rows
      .map(r => r.detail).find(d => d.assetSha256 === req.assetSha256) ?? null;
    return { request: req, asset, casKey: keyFor(S.tenantId, S.brandId, req.assetSha256), brief, measuredQc: qc?.qc ?? null };
  });
}

export async function attestQaRequest(pool: Pool, tenant: { tenantId: string }, jobId: string, a: { principal: string; privateKey: crypto.KeyObject; verdicts: Record<QaKind, 'PASS' | 'FAIL'>; validMs?: number; now?: Date }): Promise<{ recorded: number; verdicts: Record<QaKind, string> }> {
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(a.principal)) throw new ReviewerError('bad_principal');
  for (const k of QA_KINDS) if (a.verdicts?.[k] !== 'PASS' && a.verdicts?.[k] !== 'FAIL') throw new ReviewerError('verdict_required', `verdict for ${k} must be PASS or FAIL`);
  const shown = await showQaRequest(pool, tenant, jobId);
  if (!shown.asset) throw new ReviewerError('asset_not_registered');
  const now = a.now ?? new Date(); const until = new Date(now.getTime() + Math.min(a.validMs ?? QA_VALID_MS, QA_VALID_MS)); const S = { tenantId: tenant.tenantId, brandId: shown.request.brandId };
  const sigs = QA_KINDS.map(kind => attest({ tenantId: S.tenantId, brandId: S.brandId, kind, subjectRef: shown.request.assetSha256, verdict: a.verdicts[kind], validUntil: until.toISOString(), verifiedBy: a.principal }, a.privateKey));   // pure, before any write
  await withScope(pool, S, async c => {   // ONE transaction: claim + three evidence rows + close; a failure leaves the request open
    const lease = await claimIn(c, `reviewer:${a.principal}`, 60_000, ['qa_review_request'], { jobId });
    if (!lease) throw new ReviewerError('request_taken', 'request was claimed or closed meanwhile');
    for (const [i, kind] of QA_KINDS.entries()) await c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_from, valid_until, attestation)
      VALUES ($1,$2,$3,'asset',$4,'reviewer',$5,$6,$7,$8,$9)`, [S.tenantId, S.brandId, kind, shown.request.assetSha256, a.principal, a.verdicts[kind], now, until, sigs[i]]);
    await transitionIn(c, lease, 'RUNNING'); await transitionIn(c, lease, 'SUCCEEDED', { result: { reviewedBy: a.principal, verdicts: a.verdicts } });
  });
  return { recorded: QA_KINDS.length, verdicts: a.verdicts };
}
