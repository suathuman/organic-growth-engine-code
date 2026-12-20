/**
 * Instagram community management (contract §1.6): list comments, reply, hide/unhide. Reading is A0; reply and hide are public
 * effects that need an approval reference and run once per logical effect (EffectStore, same discipline as meta/comments.ts).
 * Comment text is untrusted data: never executed as instructions.
 * UNVERIFIED (not in §1.6): the `limit` query parameter and following paging.next (the doc says only "≤50 per query").
 */
import { authHeader, graphUrl, type GraphHttp } from '../meta/graph.js';
import { effectKey, type EffectResult, type EffectStore } from '../meta/comments.js';
import { classifyIgError } from './errors.js';

export interface IgComment { id: string; text: string; timestamp: string; username: string | null; hidden: boolean | null; likeCount: number | null; parentId: string | null }
const OBJ = /^[0-9_]{5,40}$/;

/** GET /{ig-media-id}/comments — ≤50 per query, reverse-chronological, top-level only (§1.6). */
export async function listComments(http: GraphHttp, version: string, token: string, mediaId: string, maxPages = 5): Promise<IgComment[]> {
  if (!OBJ.test(mediaId)) throw new Error('invalid media id');
  const out: IgComment[] = [];
  let url: string | null = graphUrl(version, `${mediaId}/comments`, { fields: 'id,text,timestamp,username,hidden,like_count,parent_id', limit: '50' });
  for (let i = 0; url && i < maxPages; i++) {
    const r = await http.request({ method: 'GET', url, headers: authHeader(token) });
    const e = classifyIgError(r); if (e) throw Object.assign(new Error(`comments: ${e.klass} ${e.code}`), { graph: e });
    const j = r.json as { data?: Record<string, unknown>[]; paging?: { next?: string } };
    for (const c of j.data ?? []) if (typeof c.id === 'string') out.push({ id: c.id, text: String(c.text ?? '').slice(0, 8000), timestamp: String(c.timestamp ?? ''), username: typeof c.username === 'string' ? c.username : null,
      hidden: typeof c.hidden === 'boolean' ? c.hidden : null, likeCount: typeof c.like_count === 'number' ? c.like_count : null, parentId: typeof c.parent_id === 'string' ? c.parent_id : null });
    const next = j.paging?.next; url = next && new URL(next).hostname === 'graph.facebook.com' ? next : null;
  }
  return out;
}

async function effect(http: GraphHttp, store: EffectStore, key: string, req: Parameters<GraphHttp['request']>[0], okShape: (j: unknown) => string | null | false): Promise<EffectResult> {
  if (await store.has(key)) return { status: 'ALREADY_DONE' };
  let r;
  try { r = await http.request(req); } catch (e) { return { status: 'UNKNOWN_REMOTE', error: String((e as Error).message).slice(0, 200) }; } // never auto-retried
  const e = classifyIgError(r);
  if (e) return e.klass === 'transient' || e.klass === 'unknown' || e.klass === 'not_found' ? { status: 'UNKNOWN_REMOTE', error: `${e.klass} ${e.code}` } : { status: 'NOT_SENT', error: { ...e, klass: e.klass === 'quota' || e.klass === 'not_ready' || e.klass === 'container_gone' || e.klass === 'new_container' ? 'unknown' : e.klass }, retryable: e.retryable };
  const id = okShape(r.json);
  if (id === false) return { status: 'UNKNOWN_REMOTE', error: '2xx without expected body' };
  await store.mark(key, id);
  return { status: 'DONE', remoteId: id };
}

/** POST /{ig-comment-id}/replies message=… → {id}. Only top-level, non-hidden comments can be replied to (§1.6). */
export function replyToComment(http: GraphHttp, version: string, token: string, store: EffectStore, a: { commentId: string; message: string; revision: number; approvalRef: string | null }): Promise<EffectResult> {
  if (!a.approvalRef) throw new Error('reply requires an approval reference (public effect)');
  if (!OBJ.test(a.commentId) || !a.message.trim() || a.message.length > 2200) throw new Error('invalid reply');
  return effect(http, store, effectKey(a.commentId, 'reply', a.revision), { method: 'POST', url: graphUrl(version, `${a.commentId}/replies`), headers: authHeader(token), body: new URLSearchParams({ message: a.message }) },
    j => { const id = (j as { id?: unknown } | null)?.id; return typeof id === 'string' && OBJ.test(id) ? id : false; });
}

/** POST /{ig-comment-id}?hide=true|false (media-owner token) → {"success":true} (§1.6). */
export function hideComment(http: GraphHttp, version: string, token: string, store: EffectStore, a: { commentId: string; hide: boolean; revision: number; approvalRef: string | null }): Promise<EffectResult> {
  if (!a.approvalRef) throw new Error('hide requires an approval reference (public effect)');
  if (!OBJ.test(a.commentId)) throw new Error('invalid comment id');
  return effect(http, store, effectKey(a.commentId, 'hide', a.revision * 2 + (a.hide ? 1 : 0)), { method: 'POST', url: graphUrl(version, a.commentId, { hide: String(a.hide) }), headers: authHeader(token) },
    j => (j as { success?: unknown } | null)?.success === true ? null : false);
}
