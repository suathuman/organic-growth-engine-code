/**
 * COM-04 / CCE-07: the operator consumer of community escalations (rows written by triage / respond / send; resolving them is a human act that
 * 0029's trigger binds to the oge_operator role). Three acts on the operator pool, none deletes anything and none sends anything:
 *   listEscalations — OPEN escalations, most severe and oldest first (optionally one brand);
 *   showEscalation  — the escalation, the community event it is about (platform, post, text, time) and the engine's decision for it;
 *   resolveEscalation — RESOLVED | DISMISSED with the operator's name and a note, audited in the SAME transaction; exactly once (state guard).
 * Replying on the platform stays the operator's own act there (or a later approved-send path): an escalation is never turned into an
 * automatic outbound message from here. Dismissing a safety / medical_legal / critical escalation needs a written rationale (>= 30 chars).
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';

export class EscalationError extends Error { constructor(public code: string, msg?: string) { super(msg ?? code); this.name = 'EscalationError'; } }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GRAVE = new Set(['safety', 'medical_legal']);

export interface EscalationRow { id: string; brandId: string; category: string; severity: string; summary: string; createdAt: Date; platform: string; ageHours: number }
export async function listEscalations(pool: Pool, t: { tenantId: string }, o: { brandId?: string; limit?: number } = {}): Promise<EscalationRow[]> {
  const rows = (await withScope(pool, t, c => c.query(`SELECT x.id, x.brand_id, x.category, x.severity, x.summary, x.created_at, e.platform
      FROM oge.community_escalations x JOIN oge.community_events e ON e.id = x.event_id AND e.brand_id = x.brand_id
     WHERE x.state='OPEN' AND ($1::uuid IS NULL OR x.brand_id=$1)
     ORDER BY array_position(ARRAY['critical','high','normal','low'], x.severity), x.created_at LIMIT $2`, [o.brandId ?? null, Math.min(500, o.limit ?? 100)]))).rows;
  const now = Date.now();
  return rows.map(r => ({ id: r.id, brandId: r.brand_id, category: r.category, severity: r.severity, summary: r.summary, createdAt: r.created_at, platform: r.platform, ageHours: Math.floor((now - (r.created_at as Date).getTime()) / 3_600_000) }));
}

export async function showEscalation(pool: Pool, t: { tenantId: string }, id: string) {
  if (!UUID.test(id)) throw new EscalationError('bad_escalation_id');
  return withScope(pool, t, async c => {
    const x = (await c.query(`SELECT id, brand_id, event_id, category, severity, summary, draft_reply, state, resolved_by, resolved_at, created_at FROM oge.community_escalations WHERE id=$1`, [id])).rows[0];
    if (!x) throw new EscalationError('escalation_not_found');
    const event = (await c.query(`SELECT platform, account_ref, post_ref, parent_ref, provider_event_id, text, received_at FROM oge.community_events WHERE id=$1 AND brand_id=$2`, [x.event_id, x.brand_id])).rows[0] ?? null;
    const decision = (await c.query(`SELECT * FROM oge.community_decisions WHERE event_id=$1 AND brand_id=$2`, [x.event_id, x.brand_id])).rows[0] ?? null;
    const actions = { resolve: `operator <tenant> escalation-resolve ${id} --outcome resolved --note "…"`, dismiss: `operator <tenant> escalation-resolve ${id} --outcome dismissed --note "…"` };
    return { escalation: x, event, decision, actions };
  });
}

export async function resolveEscalation(pool: Pool, t: { tenantId: string }, id: string, a: { operator: string; outcome: 'resolved' | 'dismissed'; note: string }) {
  if (!UUID.test(id)) throw new EscalationError('bad_escalation_id');
  if (a.outcome !== 'resolved' && a.outcome !== 'dismissed') throw new EscalationError('bad_outcome', 'outcome must be resolved or dismissed');
  if (!/^[A-Za-z0-9._@-]{2,64}$/.test(a.operator)) throw new EscalationError('bad_operator');
  const note = (a.note ?? '').trim(); if (note.length < 10) throw new EscalationError('note_required', 'a note of >= 10 characters is required');
  const x = (await withScope(pool, t, c => c.query(`SELECT brand_id, category, severity, state FROM oge.community_escalations WHERE id=$1`, [id]))).rows[0];
  if (!x) throw new EscalationError('escalation_not_found');
  if (x.state !== 'OPEN') throw new EscalationError('escalation_closed', `escalation is ${x.state}`);
  if (a.outcome === 'dismissed' && (GRAVE.has(x.category) || x.severity === 'critical') && note.length < 30)
    throw new EscalationError('rationale_required', `dismissing a ${x.category}/${x.severity} escalation needs a rationale of >= 30 characters`);
  return withScope(pool, { tenantId: t.tenantId }, async c => {   // tenant session: 0029's trigger only recognises the operator there (operator_session)
    const u = await c.query(`UPDATE oge.community_escalations SET state=$2, resolved_by=$3, resolved_at=now() WHERE id=$1 AND state='OPEN'`, [id, a.outcome === 'resolved' ? 'RESOLVED' : 'DISMISSED', `operator:${a.operator}`]);
    if (!u.rowCount) throw new EscalationError('escalation_closed', 'escalation was closed concurrently');
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'community.escalation_resolved','community_escalation',$4,$5::jsonb)`,
      [t.tenantId, x.brand_id, `operator:${a.operator}`, id, JSON.stringify({ outcome: a.outcome, category: x.category, severity: x.severity, note })]);
    return { id, state: a.outcome === 'resolved' ? 'RESOLVED' : 'DISMISSED' };
  });
}
