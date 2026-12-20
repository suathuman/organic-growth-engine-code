/**
 * WP-2 / ADR-025: the operator's decision on a publication whose outcome stayed unclear (UNKNOWN_REMOTE) past the account-hold
 * window — the consumer of the `publication_outcome_unclear` human task. The operator looks at the account on the platform and says:
 *   exists — the post is there. The remote id they observed is recorded and the publication goes to QUARANTINED, so the normal
 *            quarantine review (resolveQuarantinedPublication: observed account/visibility/labels must equal the manifest) decides
 *            verification. Nothing is marked verified from a bare "it exists".
 *   absent — no post exists. The SAME logical effect is re-opened through the ADR-025 path (same retry budget, same audit trail,
 *            basis `operator:<name>`); a re-send can only come from dispatch(), i.e. a fresh preflight.
 * Runs on the oge_operator role (`operatorPool()`); every decision closes the human task (never deletes it) and is audited with
 * the operator's evidence note.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { completeFromRemote } from '../orchestrator/tasks.js';
import { parseCanonical } from './manifest.js';
import { ABSENCE_SETTLE_MS, reopenAfterProvenAbsence, type ReconcileOutcome } from './delivery.js';

export class UnclearError extends Error { constructor(public code: string, msg?: string) { super(msg ?? code); this.name = 'UnclearError'; } }
export interface UnclearEvidence { note: string; remoteId?: string; url?: string; evidenceSha256?: string }

export interface UnclearReview { publicationId: string; brandId: string; platform: string; accountExternalId: string; dispatchedAt: Date | null; taskOpen: boolean }
/** Publications still UNKNOWN_REMOTE, oldest dispatch first, with whether a human task is open for them. Read-only. */
export async function listUnclearPublications(pool: Pool, tenant: { tenantId: string }, limit = 100): Promise<UnclearReview[]> {
  const rows = (await withScope(pool, tenant, c => c.query(`SELECT p.id, p.brand_id, p.dispatched_at, m.canonical,
      EXISTS (SELECT 1 FROM oge.jobs j WHERE j.kind='human_task' AND j.payload->>'type'='publication_outcome_unclear' AND j.payload->>'subject'=p.id::text AND j.state NOT IN ('SUCCEEDED','FAILED_TERMINAL')) AS task_open
      FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE p.state='UNKNOWN_REMOTE' ORDER BY p.dispatched_at NULLS FIRST LIMIT $1`, [limit]))).rows;
  return rows.map(r => { const m = parseCanonical(r.canonical).manifest;
    return { publicationId: r.id, brandId: r.brand_id, platform: m.platform, accountExternalId: m.accountExternalId, dispatchedAt: r.dispatched_at, taskOpen: r.task_open }; });
}

export async function resolveUnclearPublication(operatorPool: Pool, tenant: { tenantId: string }, a: { publicationId: string; decision: 'exists' | 'absent'; operator: string; evidence: UnclearEvidence; now?: Date }): Promise<{ decision: string; outcome: string }> {
  const operator = (a.operator ?? '').trim();
  if (operator.length < 2) throw new UnclearError('operator_required');
  if (!a.evidence || typeof a.evidence.note !== 'string' || a.evidence.note.trim().length < 10) throw new UnclearError('evidence_note_required', 'evidence.note (>= 10 chars) is required');
  const cur = await withScope(operatorPool, tenant, async c => (await c.query(`SELECT p.id, p.brand_id, p.state, p.remote_id, p.dispatched_at, m.canonical, m.logical_effect_key, o.job_id
      FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id LEFT JOIN oge.outbox o ON o.tenant_id=p.tenant_id AND o.logical_effect_key=m.logical_effect_key WHERE p.id=$1`, [a.publicationId])).rows[0]);
  if (!cur) throw new UnclearError('publication_not_found');
  if (cur.state !== 'UNKNOWN_REMOTE') throw new UnclearError('not_unclear', `publication is ${cur.state}`);
  const m = parseCanonical(cur.canonical).manifest; const scope = { tenantId: tenant.tenantId, brandId: cur.brand_id as string };
  const closeAndAudit = (c: import('../../infrastructure/database/db.js').Client, outcome: string) => Promise.all([
    c.query(`UPDATE oge.jobs SET state='SUCCEEDED', lease_owner=NULL, lease_expires_at=NULL WHERE kind='human_task' AND payload->>'type'='publication_outcome_unclear' AND payload->>'subject'=$1 AND state NOT IN ('SUCCEEDED','FAILED_TERMINAL')`, [a.publicationId]),
    c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'publication.unclear_resolved','publication',$4,$5::jsonb)`,
      [tenant.tenantId, cur.brand_id, `operator:${operator}`, a.publicationId, JSON.stringify({ decision: a.decision, outcome, evidence: a.evidence })]),
  ]);

  if (a.decision === 'exists') {
    const rid = (a.evidence.remoteId ?? '').trim();
    if (rid.length < 3) throw new UnclearError('exists_needs_remote_id', 'evidence.remoteId (the id observed on the platform) is required');
    if (cur.remote_id && cur.remote_id !== rid) throw new UnclearError('remote_id_conflict', `held ${cur.remote_id}, observed ${rid}`);
    return withScope(operatorPool, scope, async c => {
      const u = await c.query(`UPDATE oge.publications SET state='QUARANTINED', remote_id=COALESCE(remote_id,$2) WHERE id=$1 AND state='UNKNOWN_REMOTE'`, [a.publicationId, rid]);
      if (u.rowCount !== 1) throw new UnclearError('changed_concurrently');
      await c.query(`UPDATE oge.outbox SET state='QUARANTINED', remote_id=COALESCE(remote_id,$3), remote_status='operator_observed_exists' WHERE tenant_id=$1 AND logical_effect_key=$2 AND state IN ('UNKNOWN_REMOTE','ACKNOWLEDGED')`, [tenant.tenantId, cur.logical_effect_key, rid]);
      await completeFromRemote(c, cur.job_id ?? null, 'QUARANTINED', `operator observed the post (${rid}); label/visibility review pending`);
      await closeAndAudit(c, 'QUARANTINED');
      return { decision: 'exists', outcome: 'QUARANTINED' };
    });
  }

  const out: ReconcileOutcome = await reopenAfterProvenAbsence(operatorPool, scope, { publicationId: a.publicationId, m, jobId: cur.job_id ?? null, dispatchedAt: cur.dispatched_at ?? null,
    basis: `operator:${operator}`.slice(0, 120), settleMs: ABSENCE_SETTLE_MS, now: a.now ?? new Date(), actor: `operator:${operator}`,
    onApplied: (c, outcome) => closeAndAudit(c, outcome) });   // one transaction: reopen + task close + audit commit together or not at all
  if (out !== 'ABSENT_RETRY' && out !== 'QUARANTINED') throw new UnclearError('absent_not_applied', `reopen refused (${out}): inside the settle window, job not re-runnable, or state changed`);
  return { decision: 'absent', outcome: out };
}
