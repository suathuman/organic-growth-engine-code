/**
 * Operator resolution of QUARANTINED publications (acceptance G2). A quarantined publication is one whose external effect exists exactly once but whose
 * label / visibility / account could not be confirmed by readback (e.g. Facebook `is_ai_generated` is request-only, ADR-016 §6). It is NEVER resolved
 * automatically. The consumer of the `human_task` `publication_quarantine` (diagnosis creates it, one per publication) is a human using THIS function through
 * the `oge_operator` database role (`operatorPool()`); the database enforces it (migration 0034: resolution rows and the QUARANTINED exit are operator-role only).
 *   confirm  — the operator looked at the live post and records WHAT HE OBSERVED (account, visibility, labels). The observation must equal the manifest
 *              exactly, otherwise the confirmation is refused (use withdraw). Publication → PUBLIC_VERIFIED/PRIVATE_VERIFIED, outbox → VERIFIED, job → SUCCEEDED.
 *   withdraw — the operator took the post down / rejects it. No state is rewritten and nothing is deleted: the publication stays QUARANTINED, the resolution row
 *              (with evidence) closes the review and the planner no longer counts it as an open problem.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { parseCanonical, type Manifest } from './manifest.js';

export interface QuarantineEvidence {
  /** Free text of what was checked and how (>= 10 chars). */
  note: string;
  /** confirm only: what the operator OBSERVED on the live post. Must equal the manifest. */
  observed?: { accountExternalId: string; visibility: string; labels: { own_brand: boolean; synthetic: boolean; paid_partnership: boolean } };
  /** Optional pointers: public URL, sha256 of a screenshot kept by the operator. */
  url?: string; evidenceSha256?: string;
}
export class QuarantineError extends Error { constructor(public code: string, msg?: string) { super(msg ?? code); this.name = 'QuarantineError'; } }

export interface QuarantineReview { publicationId: string; brandId: string; platform: string; remoteId: string | null; manifestVisibility: string; manifestDisclosures: Manifest['disclosures'];
  observedVisibility: string | null; observedLabels: unknown; accountExternalId: string; createdAt: Date }
/** Open reviews (QUARANTINED without a resolution), oldest first. Read-only; works under any role that sees the tenant. */
export async function listQuarantineReviews(pool: Pool, tenant: { tenantId: string; brandId?: string | null }, limit = 100): Promise<QuarantineReview[]> {
  const rows = (await withScope(pool, tenant, c => c.query(`SELECT p.id, p.brand_id, p.remote_id, p.observed_visibility, p.observed_labels, p.created_at, m.canonical FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id
      WHERE p.state='QUARANTINED' AND NOT EXISTS (SELECT 1 FROM oge.publication_resolutions r WHERE r.publication_id=p.id) ORDER BY p.created_at LIMIT $1`, [limit]))).rows;
  return rows.map(r => { const m = parseCanonical(r.canonical).manifest; return { publicationId: r.id, brandId: r.brand_id, platform: m.platform, remoteId: r.remote_id, manifestVisibility: m.visibility, manifestDisclosures: m.disclosures,
    observedVisibility: r.observed_visibility, observedLabels: r.observed_labels, accountExternalId: m.accountExternalId, createdAt: r.created_at }; });
}

export async function resolveQuarantinedPublication(operatorPool: Pool, tenant: { tenantId: string }, a: { publicationId: string; decision: 'confirm' | 'withdraw'; operator: string; evidence: QuarantineEvidence }): Promise<{ decision: 'confirm' | 'withdraw'; state: string }> {
  if (!a.operator || a.operator.trim().length < 2) throw new QuarantineError('operator_required');
  if (!a.evidence || typeof a.evidence.note !== 'string' || a.evidence.note.trim().length < 10) throw new QuarantineError('evidence_note_required', 'evidence.note (>= 10 chars) is required');
  return withScope(operatorPool, { tenantId: tenant.tenantId }, async c => {
    const p = (await c.query(`SELECT p.id, p.brand_id, p.state, p.remote_id, m.canonical, m.logical_effect_key, m.tenant_id FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE p.id=$1 FOR UPDATE OF p`, [a.publicationId])).rows[0];
    if (!p) throw new QuarantineError('publication_not_found');
    if (p.state !== 'QUARANTINED') throw new QuarantineError('not_quarantined', `publication is ${p.state}`);
    if ((await c.query(`SELECT 1 FROM oge.publication_resolutions WHERE publication_id=$1`, [a.publicationId])).rowCount) throw new QuarantineError('already_resolved');
    const m = parseCanonical(p.canonical).manifest;
    let vis: string | null = null; let labels: unknown = null; let to = 'QUARANTINED';
    if (a.decision === 'confirm') {
      const o = a.evidence.observed;
      if (!p.remote_id) throw new QuarantineError('confirm_needs_remote_id', 'a publication without a remote id cannot be confirmed');
      if (!o || o.accountExternalId !== m.accountExternalId) throw new QuarantineError('confirm_evidence_mismatch:account');
      if (o.visibility !== m.visibility) throw new QuarantineError('confirm_evidence_mismatch:visibility');
      const l = o.labels; const d = m.disclosures;
      if (!l || l.own_brand !== d.own_brand || l.synthetic !== d.synthetic || l.paid_partnership !== d.paid_partnership) throw new QuarantineError('confirm_evidence_mismatch:labels');
      vis = o.visibility; labels = l; to = m.visibility === 'public' ? 'PUBLIC_VERIFIED' : 'PRIVATE_VERIFIED';
    }
    await c.query(`INSERT INTO oge.publication_resolutions(tenant_id, brand_id, publication_id, decision, evidence, resolved_by, previous_state, observed_visibility, observed_labels) VALUES ($1,$2,$3,$4,$5::jsonb,$6,'QUARANTINED',$7,$8::jsonb)`,
      [tenant.tenantId, p.brand_id, a.publicationId, a.decision, JSON.stringify(a.evidence), a.operator.trim(), vis, labels === null ? null : JSON.stringify(labels)]);
    if (a.decision === 'confirm') {
      await c.query(`UPDATE oge.publications SET state=$2, observed_visibility=$3, observed_labels=$4::jsonb, verified_at=now() WHERE id=$1 AND state='QUARANTINED'`, [a.publicationId, to, vis, JSON.stringify(labels)]);
      const ob = (await c.query(`UPDATE oge.outbox SET state='VERIFIED' WHERE tenant_id=$1 AND logical_effect_key=$2 AND state='QUARANTINED' RETURNING job_id`, [tenant.tenantId, p.logical_effect_key])).rows[0];
      if (ob?.job_id) await c.query(`UPDATE oge.jobs SET state='SUCCEEDED', lease_owner=NULL, lease_expires_at=NULL WHERE id=$1 AND state='QUARANTINED'`, [ob.job_id]);
    }
    // close the human task (never delete it): the review is done
    await c.query(`UPDATE oge.jobs SET state='SUCCEEDED', lease_owner=NULL, lease_expires_at=NULL WHERE kind='human_task' AND payload->>'type'='publication_quarantine' AND payload->>'publicationId'=$1 AND state NOT IN ('SUCCEEDED','FAILED_TERMINAL','CANCELED_CONFIRMED','DEAD_LETTER')`, [a.publicationId]);
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'publication.quarantine_resolved','publication',$4,$5)`,
      [tenant.tenantId, p.brand_id, `operator:${a.operator.trim()}`, a.publicationId, JSON.stringify({ decision: a.decision, to, evidence: a.evidence })]);
    return { decision: a.decision, state: to };
  });
}
