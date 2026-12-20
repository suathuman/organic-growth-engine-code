/**
 * Facebook Community Manager (Extension 001 §2; research §12): read Page comments, classify intent (comment intelligence /
 * commercial intent, Extension 004), and send replies / hide comments ONLY as approved, idempotent effects.
 * Reading is A0. Replying or hiding is a public effect: it requires an approval reference and runs once per logical effect
 * (comment id + action + revision); errors are classified like publishing (rate limit retryable, auth → RECONNECT).
 * Comment text is untrusted data: it is classified, never executed or followed as instructions.
 */
import crypto from 'node:crypto';
import { authHeader, classifyGraphError, graphUrl, type GraphError, type GraphHttp } from './graph.js';

export interface Comment { id: string; message: string; createdTime: string; parentId: string | null; isHidden: boolean | null }
export type Intent = 'purchase_intent' | 'price_question' | 'sizing_or_product_question' | 'shipping_question' | 'complaint' | 'praise' | 'spam_or_scam' | 'other';

const RX: [Intent, RegExp][] = [
  ['spam_or_scam', /(https?:\/\/(?!www\.facebook\.com)|t\.me\/|whatsapp|dm me for|crypto|forex|earn \$|follow back|💰💰)/i],
  ['complaint', /(never arrived|scam|refund|broken|damaged|worst|disappointed|kaputt|rückerstattung|iade|bozuk|gelmedi|не пришл|возврат|брак)/i],
  ['purchase_intent', /(where (can|do) i buy|how (do|can) i order|link\??$|want (one|this)|need this|take my money|wo kann ich.*kaufen|nereden alabilirim|istiyorum|где купить|хочу)/i],
  ['price_question', /(how much|price|cost|\$\?|wie viel|preis|kaç para|fiyat|сколько стоит|цена)/i],
  ['shipping_question', /(ship(ping)? to|deliver(y)? to|versand|lieferung|kargo|teslimat|доставк)/i],
  ['sizing_or_product_question', /(what size|size guide|does it|is it waterproof|material|fit|größe|beden|kumaş|размер|материал)/i],
  ['praise', /(love|amazing|beautiful|so cool|🔥|😍|❤️|wow|toll|harika|süper|класс|красив)/i],
];
export function classifyIntent(text: string): Intent { for (const [k, r] of RX) if (r.test(text)) return k; return 'other'; }

export async function fetchComments(http: GraphHttp, version: string, token: string, objectId: string, maxPages = 5): Promise<Comment[]> {
  if (!/^[0-9_]{5,40}$/.test(objectId)) throw new Error('invalid object id');
  const out: Comment[] = [];
  let url: string | null = graphUrl(version, `${objectId}/comments`, { fields: 'id,message,created_time,parent{id},is_hidden', filter: 'stream', limit: '100' });
  for (let i = 0; url && i < maxPages; i++) {
    const r = await http.request({ method: 'GET', url, headers: authHeader(token) });
    const e = classifyGraphError(r); if (e) throw Object.assign(new Error(`comments: ${e.klass} ${e.code}`), { graph: e });
    const j = r.json as { data?: { id?: string; message?: string; created_time?: string; parent?: { id?: string }; is_hidden?: boolean }[]; paging?: { next?: string } };
    for (const c of j.data ?? []) if (typeof c.id === 'string') out.push({ id: c.id, message: String(c.message ?? '').slice(0, 8000), createdTime: String(c.created_time ?? ''), parentId: c.parent?.id ?? null, isHidden: typeof c.is_hidden === 'boolean' ? c.is_hidden : null });
    const next = j.paging?.next; url = next && new URL(next).hostname === 'graph.facebook.com' ? next : null;
  }
  return out;
}

export type EffectResult = { status: 'DONE'; remoteId: string | null } | { status: 'ALREADY_DONE' } | { status: 'NOT_SENT'; error: GraphError; retryable: boolean } | { status: 'UNKNOWN_REMOTE'; error: string };
export interface EffectStore { has(key: string): Promise<boolean>; mark(key: string, remoteId: string | null): Promise<void> }
export const effectKey = (commentId: string, action: 'reply' | 'hide', revision: number) => crypto.createHash('sha256').update(`${commentId}|${action}|${revision}`).digest('hex');

/** Approved reply. `approvalRef` must come from the Guardian (A3 by default); without it nothing is sent. */
export async function replyToComment(http: GraphHttp, version: string, token: string, store: EffectStore, a: { commentId: string; message: string; revision: number; approvalRef: string | null }): Promise<EffectResult> {
  if (!a.approvalRef) throw new Error('reply requires an approval reference (public effect)');
  if (!/^[0-9_]{5,40}$/.test(a.commentId) || !a.message.trim() || a.message.length > 8000) throw new Error('invalid reply');
  const key = effectKey(a.commentId, 'reply', a.revision);
  if (await store.has(key)) return { status: 'ALREADY_DONE' };
  let r;
  try { r = await http.request({ method: 'POST', url: graphUrl(version, `${a.commentId}/comments`), headers: authHeader(token), body: new URLSearchParams({ message: a.message }) }); }
  catch (e) { return { status: 'UNKNOWN_REMOTE', error: String((e as Error).message).slice(0, 200) }; }   // never auto-retried
  const e = classifyGraphError(r);
  if (e) return e.klass === 'transient' || e.klass === 'unknown' ? { status: 'UNKNOWN_REMOTE', error: `${e.klass} ${e.code}` } : { status: 'NOT_SENT', error: e, retryable: e.retryable };
  const id = (r.json as { id?: string })?.id ?? null;
  await store.mark(key, id);
  return { status: 'DONE', remoteId: id };
}
