/**
 * Response policy: class -> action. Fail closed: protective classes (safety, medical/legal, complaints, scams, harassment) are decided
 * from the LABELS, not just the primary class; low confidence never produces a public reply; nothing here sends anything.
 * Authorization to act autonomously is NOT decided here: it is checked again (policy row, expiry, stops, caps) in the send transaction.
 */
import type { Classification } from './classifier.js';
import type { Action, CommentClass, Platform } from './types.js';
import { PLATFORM_RULES, type UnverifiedOptions } from './platform-rules.js';

export interface PolicyRow { enabled: boolean; authorizedUntil: Date | null; autoClasses: string[]; minConfidenceBp: number; criticismAck: boolean }
export interface PlanInput { cls: Classification; platform: Platform; isOwn: boolean; removed: boolean; policy: PolicyRow | null; optedOut: boolean; ourReplyInThread: boolean; textLooksLikeRefundOrDelivery?: boolean; opts?: UnverifiedOptions }
export interface Plan { action: Action; reason: string; escalation?: { category: 'medical_legal' | 'safety' | 'complaint' | 'sensitive' | 'low_confidence' | 'criticism_review' | 'unverified_platform' | 'other'; severity: 'low' | 'normal' | 'high' | 'critical'; summary: string } }
export const ROUTINE_CLASSES: CommentClass[] = ['purchase_intent', 'price_question', 'availability', 'shipping_question', 'product_question'];
const MODERATION: CommentClass[] = ['scam_phishing', 'harassment', 'spam'];

export function canHide(p: Platform, o: UnverifiedOptions = {}): boolean { const h = PLATFORM_RULES[p].hide; return h.supported && (h.verified || (p === 'facebook' && o.facebookHide === true)); }

export function planAction(i: PlanInput): Plan {
  const { cls } = i; const L = new Set(cls.labels); const min = i.policy?.minConfidenceBp ?? 7000;
  if (i.isOwn) return { action: 'leave', reason: 'own_reply' };
  if (i.removed) return { action: 'leave', reason: 'comment_removed' };
  if (L.has('safety_concern')) return { action: 'escalate', reason: 'safety_concern', escalation: { category: 'safety', severity: 'critical', summary: 'Possible product safety / health incident — human review, no automatic reply' } };
  if (L.has('medical_legal_sensitive')) return { action: 'escalate', reason: 'medical_legal_sensitive', escalation: { category: 'medical_legal', severity: 'high', summary: 'Medical / legal / regulatory topic — human review, no automatic reply' } };
  // moderation (hide) only for spam/scam/harassment and only when confident; never for criticism
  for (const m of MODERATION) if (L.has(m)) {
    if (cls.confidenceBp < min) return { action: 'escalate', reason: `low_confidence_${m}`, escalation: { category: 'low_confidence', severity: 'low', summary: `Possible ${m} (low confidence) — human check before moderation` } };
    if (!canHide(i.platform, i.opts)) return { action: 'escalate', reason: 'hide_unsupported_or_unverified', escalation: { category: 'unverified_platform', severity: 'low', summary: `Platform hide not verified for ${i.platform}` } };
    return { action: 'hide', reason: m };
  }
  if (L.has('complaint')) return { action: 'escalate', reason: 'complaint', escalation: { category: 'complaint', severity: i.textLooksLikeRefundOrDelivery ? 'high' : 'normal', summary: 'Customer complaint (order / delivery / refund / defect) — human handling, no automatic reply' } };
  if (cls.signals.optOut) return { action: 'leave', reason: 'user_opted_out' };
  if (L.has('legitimate_criticism')) {
    if (i.policy?.criticismAck && i.policy.autoClasses.includes('legitimate_criticism') && cls.confidenceBp >= min) return { action: 'reply', reason: 'criticism_ack' };
    return { action: 'leave', reason: 'legitimate_criticism_left_visible', escalation: { category: 'criticism_review', severity: 'low', summary: 'Legitimate criticism kept visible — a constructive human reply is recommended' } };
  }
  const routine = cls.labels.filter(l => ROUTINE_CLASSES.includes(l));
  if (routine.length) {
    if (cls.confidenceBp < min) return { action: 'leave', reason: 'low_confidence', escalation: { category: 'low_confidence', severity: 'low', summary: 'Possible customer question with low classifier confidence' } };
    if (i.optedOut) return { action: 'leave', reason: 'user_opted_out' };
    if (i.ourReplyInThread) return { action: 'leave', reason: 'already_replied_in_thread' };
    return { action: 'reply', reason: `routine:${routine.join('+')}` };
  }
  return { action: 'leave', reason: cls.signals.unknown ? 'unknown_low_confidence' : `no_action:${cls.primary}` };
}
