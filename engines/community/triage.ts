/** Triage: classify NEW events (language, market, classes, thread context) and plan an action per event. Idempotent, brand-scoped, no side effects on providers. */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import type { LlmGateway } from '../creative-intelligence/llm-gateway.js';
import { classifyComment, type Classification } from './classifier.js';
import { planAction, type PolicyRow } from './policy.js';
import type { UnverifiedOptions } from './platform-rules.js';
import type { Platform } from './types.js';
import { parseOwnerOverrides } from '../planning/owner-overrides.js';

export interface TriageDeps { now?: () => Date; llm?: LlmGateway | null; awaitParentMs?: number; opts?: UnverifiedOptions }
export interface TriageStats { classified: number; replyPlanned: number; hide: number; escalated: number; left: number; waitingParent: number; optOuts: number }
const REFUND_OR_DELIVERY = /refund|money back|never arrived|not arrived|chargeback|dispute|erstattung|geld zurück|nicht angekommen|iade|gelmedi|возврат|не пришл|remboursement|jamais reçu|reembolso|no llegó|charged me twice/iu;

export async function loadPolicy(c: { query: Function }, brandId: string, accountId: string): Promise<(PolicyRow & { id: string; revision: number }) | null> {
  const r = (await c.query(`SELECT id, revision, enabled, authorized_until, auto_classes, min_confidence_bp, criticism_ack_enabled FROM oge.community_policies WHERE brand_id=$1 AND account_id=$2`, [brandId, accountId])).rows[0];
  return r ? { id: r.id, revision: r.revision, enabled: r.enabled, authorizedUntil: r.authorized_until, autoClasses: r.auto_classes, minConfidenceBp: r.min_confidence_bp, criticismAck: r.criticism_ack_enabled } : null;
}
export const classificationOf = (e: { primary_class: string; labels: string[]; confidence_bp: number; lang: string | null; market: string | null; signals: Record<string, unknown>; classifier_version: string }): Classification => ({
  version: e.classifier_version, labels: e.labels as never, primary: e.primary_class as never, confidenceBp: e.confidence_bp, lang: (e.lang ?? 'und') as never, langConfidence: 1, market: e.market, marketSource: 'stored',
  signals: { injection: false, impersonation: false, optOut: false, externalHosts: [], question: false, stripped: false, unknown: false, ...(e.signals as object) }, evidence: [] });

export async function triageBrand(pool: Pool, scope: { tenantId: string; brandId: string }, deps: TriageDeps = {}, o: { limit?: number } = {}): Promise<TriageStats> {
  const now = (deps.now ?? (() => new Date()))(); const st: TriageStats = { classified: 0, replyPlanned: 0, hide: 0, escalated: 0, left: 0, waitingParent: 0, optOuts: 0 };
  const ids = (await withScope(pool, scope, c => c.query(`SELECT id FROM oge.community_events WHERE brand_id=$1 AND state='NEW' AND NOT is_own ORDER BY received_at, id LIMIT $2`, [scope.brandId, o.limit ?? 100]))).rows.map(r => r.id as string);
  for (const id of ids) {
    // classify outside the DB transaction (LLM may be slow); then apply under a row lock
    const ev = (await withScope(pool, scope, c => c.query(`SELECT e.*, a.legal_country, a.provider_subject_id FROM oge.community_events e JOIN oge.account_registry a ON a.id = e.account_id WHERE e.id=$1`, [id]))).rows[0];
    if (!ev || ev.state !== 'NEW') continue;
    if (ev.parent_ref) {   // out-of-order: a reply can arrive before its parent — wait a little so thread context exists
      const parent = (await withScope(pool, scope, c => c.query(`SELECT 1 FROM oge.community_events WHERE brand_id=$1 AND platform=$2 AND provider_event_id=$3`, [scope.brandId, ev.platform, ev.parent_ref]))).rowCount;
      if (!parent && now.getTime() - new Date(ev.received_at).getTime() < (deps.awaitParentMs ?? 10 * 60_000)) { st.waitingParent++; continue; }
    }
    const hosts = (await withScope(pool, scope, c => c.query(`SELECT host FROM oge.conversion_destinations WHERE brand_id=$1`, [scope.brandId]))).rows.map(r => r.host as string);
    const linkKeywords = parseOwnerOverrides((await withScope(pool, scope, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.owner_overrides' ORDER BY at DESC, id DESC LIMIT 1`))).rows[0]?.detail ?? null)?.community?.linkKeywords ?? [];
    const cls = await classifyComment(ev.text, { brandHosts: hosts, accountMarket: ev.legal_country ?? null, llm: deps.llm ?? null, linkKeywords });
    await withScope(pool, scope, async c => {
      const locked = (await c.query(`SELECT state FROM oge.community_events WHERE id=$1 FOR UPDATE`, [id])).rows[0]; if (!locked || locked.state !== 'NEW') return;
      const policy = await loadPolicy(c, scope.brandId, ev.account_id);
      const us = ev.author_hash ? (await c.query(`SELECT opted_out FROM oge.community_user_state WHERE brand_id=$1 AND platform=$2 AND author_hash=$3`, [scope.brandId, ev.platform, ev.author_hash])).rows[0] : null;
      const ours = (await c.query(`SELECT 1 FROM oge.community_decisions d JOIN oge.community_events e ON e.id=d.event_id AND e.brand_id=d.brand_id WHERE d.brand_id=$1 AND e.platform=$2 AND e.thread_ref IS NOT DISTINCT FROM $3 AND e.id <> $4 AND d.action IN ('reply','private_reply') AND d.state IN ('QUEUED','SENT','UNKNOWN_REMOTE') LIMIT 1`, [scope.brandId, ev.platform, ev.thread_ref, id])).rowCount! > 0;
      const optedOut = !!us?.opted_out || cls.signals.optOut;
      const plan = planAction({ cls, platform: ev.platform as Platform, isOwn: false, removed: false, policy, optedOut, ourReplyInThread: ours, textLooksLikeRefundOrDelivery: REFUND_OR_DELIVERY.test(ev.text), ...(deps.opts && { opts: deps.opts }) });
      await c.query(`UPDATE oge.community_events SET lang=$2, market=$3, primary_class=$4, labels=$5, confidence_bp=$6, classifier_version=$7, signals=$8, classified_at=$9, state='DECIDED' WHERE id=$1`,
        [id, cls.lang, cls.market, cls.primary, cls.labels, cls.confidenceBp, cls.version + (cls.llm?.used ? '+llm' : ''), JSON.stringify({ ...cls.signals, langConfidence: cls.langConfidence, llm: cls.llm ?? null, ...(ev.signals?.surface === 'live' && { surface: 'live' }) }), now]);
      st.classified++;
      if (cls.signals.optOut && ev.author_hash) { await c.query(`INSERT INTO oge.community_user_state(tenant_id, brand_id, platform, author_hash, opted_out, opted_out_at) VALUES ($1,$2,$3,$4,true,$5) ON CONFLICT (tenant_id, brand_id, platform, author_hash) DO UPDATE SET opted_out=true, opted_out_at=coalesce(oge.community_user_state.opted_out_at, $5)`, [scope.tenantId, scope.brandId, ev.platform, ev.author_hash, now]); st.optOuts++; }
      const dstate = plan.action === 'leave' ? 'NOOP' : plan.action === 'escalate' ? 'HELD' : 'PLANNED';
      await c.query(`INSERT INTO oge.community_decisions(tenant_id, brand_id, account_id, event_id, platform, action, reason, policy_revision, state) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, brand_id, event_id) DO NOTHING`,
        [scope.tenantId, scope.brandId, ev.account_id, id, ev.platform, plan.action, plan.reason, policy?.revision ?? null, dstate]);
      if (plan.escalation) await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, id, plan.escalation.category, plan.escalation.severity, plan.escalation.summary]);
      if (plan.action === 'reply' || plan.action === 'private_reply') st.replyPlanned++; else if (plan.action === 'hide') st.hide++; else if (plan.action === 'escalate' || plan.escalation) st.escalated++; else st.left++;
    });
  }
  return st;
}
