/**
 * WP-2 operator console — the human tasks of the system as plain functions over the oge_operator role (the CLI in
 * scripts/operator.ts is a thin wrapper; tests call these directly). Every act shows what it acts on and is audited by the
 * engine function it calls. Nothing here deletes anything.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { listQuarantineReviews, resolveQuarantinedPublication, type QuarantineEvidence } from '../../engines/publishing-engine/quarantine.js';
import { listUnclearPublications, resolveUnclearPublication, type UnclearEvidence } from '../../engines/publishing-engine/unclear.js';

export interface HumanTask { jobId: string; type: string; subject: string; brandId: string | null; state: string; createdAt: Date; command: string }

/** The exact CLI command that resolves a task type (shown next to each task; the Command Wall shows the same text). */
export function commandFor(type: string, subject: string): string {
  switch (type) {
    case 'publication_outcome_unclear': return `operator.ts unclear-exists ${subject} --remote-id <id> --note "<what you saw>"   |   operator.ts unclear-absent ${subject} --note "<what you checked>"`;
    case 'release_approval': return `approver.ts show <jobId>   then   approver.ts sign <jobId> --principal <p> --digest <sha256>   |   approver.ts decline <jobId> --principal <p> --reason "…"`;
    case 'qa_review': return `reviewer.ts show <jobId>   then   reviewer.ts attest <jobId> --principal <p> --independent PASS|FAIL --technical PASS|FAIL --rights PASS|FAIL`;
    case 'publication_quarantine': return `operator.ts quarantine   then   operator.ts quarantine-confirm|quarantine-withdraw ${subject} --note "…" …`;
    case 'account_reconnect': return `operator.ts task-show <jobId>   then reconnect the account (POST /v1/oauth/authorize)   then   operator.ts task-close <jobId> --outcome resolved --note "…"`;
    case 'qc_failed_review': return `operator.ts task-show <jobId>   then   operator.ts qc-regenerate <jobId> --note "…"   |   operator.ts task-close <jobId> --outcome dismissed --note "…"`;
    case 'rate_limited_job': case 'provider_outage_job': case 'storage_job': case 'data_error': case 'unclassified_failure':
      return `operator.ts task-show <jobId>   then   operator.ts task-retry <jobId> --note "…"   |   operator.ts task-close <jobId> --outcome resolved|dismissed --note "…"`;
    case 'ambiguous_external_write': return `operator.ts task-show <jobId>   then check the provider (readback)   then   operator.ts task-close <jobId> --outcome resolved|dismissed --note "<what the readback showed, >= 20 chars>"`;
    case 'auth_unknown_account': case 'shopify_token_invalid': return `operator.ts task-show <jobId>   then fix the credential (Keychain)   then   operator.ts task-close <jobId> --outcome resolved --note "…"`;
    default: return `operator.ts task-show <jobId>   then   operator.ts task-close <jobId> --outcome resolved|dismissed --note "…"`;
  }
}

export async function openTasks(pool: Pool, tenant: { tenantId: string }, limit = 200): Promise<HumanTask[]> {
  const rows = (await withScope(pool, tenant, c => c.query(`SELECT id, payload->>'type' AS type, payload->>'subject' AS subject, brand_id, state, created_at FROM oge.jobs
      WHERE kind IN ('human_task','qa_review_request','release_approval_request') AND state NOT IN ('SUCCEEDED','FAILED_TERMINAL','CANCELED_CONFIRMED') ORDER BY created_at LIMIT $1`, [limit]))).rows;
  return rows.map(r => ({ jobId: r.id, type: r.type ?? '?', subject: r.subject ?? '', brandId: r.brand_id, state: r.state, createdAt: r.created_at, command: commandFor(r.type ?? '', r.subject ?? '').replaceAll('<jobId>', r.id) }));
}

export async function draftBriefs(pool: Pool, tenant: { tenantId: string }, limit = 100) {
  return (await withScope(pool, tenant, c => c.query(`SELECT id, brand_id, hypothesis, platforms, geo_markets, created_by, created_at FROM oge.creative_briefs WHERE status='draft' ORDER BY created_at LIMIT $1`, [limit]))).rows;
}
export async function showBrief(pool: Pool, tenant: { tenantId: string }, briefId: string) {
  return (await withScope(pool, tenant, c => c.query(`SELECT * FROM oge.creative_briefs WHERE id=$1`, [briefId]))).rows[0] ?? null;
}
/** Human brief approval: refuses unless the caller confirmed after seeing the brief (`confirmed`). */
export async function approveBrief(operatorPool: Pool, tenant: { tenantId: string }, briefId: string, operator: string, confirmed: boolean) {
  if (!confirmed) throw new Error('approval needs explicit confirmation after reading the brief (--yes)');
  const b = await showBrief(operatorPool, tenant, briefId); if (!b) throw new Error('brief not found');
  if (b.status !== 'draft') throw new Error(`brief is ${b.status}, not draft`);
  await humanApproveBrief(operatorPool, tenant, briefId, operator);
  return { briefId, status: 'approved' };
}

export const quarantine = { list: listQuarantineReviews,
  resolve: (op: Pool, t: { tenantId: string }, publicationId: string, decision: 'confirm' | 'withdraw', operator: string, evidence: QuarantineEvidence) =>
    resolveQuarantinedPublication(op, t, { publicationId, decision, operator, evidence }) };
export const unclear = { list: listUnclearPublications,
  resolve: (op: Pool, t: { tenantId: string }, publicationId: string, decision: 'exists' | 'absent', operator: string, evidence: UnclearEvidence) =>
    resolveUnclearPublication(op, t, { publicationId, decision, operator, evidence }) };
