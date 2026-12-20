/**
 * YouTube community management (contract §3.7): commentThreads.list (1 unit), commentThreads.insert / comments.insert /
 * comments.setModerationStatus (50 units each). Public effects need an approval reference, run once per logical effect and are
 * quota-checked locally first. `rejected` moderation cannot be set back to `published` (contract) → irreversible, approval required.
 * Comment text is untrusted data.
 * UNVERIFIED (not in contract §3.7): `part=snippet` on commentThreads.list, the response fields textDisplay / authorDisplayName / publishedAt / nextPageToken.
 */
import crypto from 'node:crypto';
import type { EffectStore } from '../meta/comments.js';
import { classifyYtError, type YtError } from './errors.js';
import type { Http, HttpRequest } from './http.js';
import { YT_API } from './upload.js';
import type { QuotaTracker } from './quota.js';

export interface YtThread { id: string; videoId: string | null; text: string; author: string | null; publishedAt: string | null; moderation?: string }
export type YtEffect = { status: 'DONE'; remoteId: string | null } | { status: 'ALREADY_DONE' } | { status: 'NOT_SENT'; error: YtError; retryable: boolean } | { status: 'UNKNOWN_REMOTE'; error: string };
const ID = /^[A-Za-z0-9_.-]{5,128}$/;
const key = (id: string, action: string, rev: number) => crypto.createHash('sha256').update(`yt|${id}|${action}|${rev}`).digest('hex');
const H = (t: string, json = false) => ({ authorization: `Bearer ${t}`, ...(json && { 'content-type': 'application/json; charset=UTF-8' }) });

export async function listThreads(http: Http, token: string, quota: QuotaTracker, a: { videoId: string; pageToken?: string; moderationStatus?: 'heldForReview' | 'likelySpam' | 'published'; order?: 'time' | 'relevance'; maxResults?: number }): Promise<{ threads: YtThread[]; nextPageToken: string | null }> {
  if (!ID.test(a.videoId)) throw new Error('invalid video id');
  if (!quota.can('commentThreads.list').ok) throw new Error('quota exhausted (local)');
  const q = new URLSearchParams({ part: 'snippet', videoId: a.videoId, maxResults: String(Math.min(100, Math.max(1, a.maxResults ?? 100))), textFormat: 'plainText', order: a.order ?? 'time' });
  if (a.pageToken) q.set('pageToken', a.pageToken); if (a.moderationStatus) q.set('moderationStatus', a.moderationStatus);
  const r = await http.request({ method: 'GET', url: `${YT_API}/commentThreads?${q}`, headers: H(token) });
  const e = classifyYtError(r); if (e) throw Object.assign(new Error(`commentThreads.list: ${e.klass} ${e.reason ?? e.status}`), { yt: e });
  quota.spend('commentThreads.list');
  const j = r.json as { items?: Record<string, any>[]; nextPageToken?: string };
  return { threads: (j.items ?? []).filter(i => typeof i.id === 'string').map(i => ({ id: i.id, videoId: i.snippet?.videoId ?? null, text: String(i.snippet?.topLevelComment?.snippet?.textDisplay ?? '').slice(0, 8000),
    author: i.snippet?.topLevelComment?.snippet?.authorDisplayName ?? null, publishedAt: i.snippet?.topLevelComment?.snippet?.publishedAt ?? null })), nextPageToken: j.nextPageToken ?? null };
}

async function effect(http: Http, quota: QuotaTracker, store: EffectStore, k: string, method: string, req: HttpRequest, ok: (r: { status: number; json: unknown }) => string | null | false): Promise<YtEffect> {
  if (await store.has(k)) return { status: 'ALREADY_DONE' };
  const q = quota.can(method); if (!q.ok) return { status: 'NOT_SENT', error: { klass: 'quota', retryable: true, status: 0, reason: 'local_quota', retryAfterMs: Math.max(60_000, q.resetAtMs - Date.now()) }, retryable: true };
  let r; try { r = await http.request(req); } catch (e) { return { status: 'UNKNOWN_REMOTE', error: String((e as Error).message).slice(0, 200) }; }
  const e = classifyYtError(r);
  if (e) return e.klass === 'transient' || e.klass === 'unknown' ? { status: 'UNKNOWN_REMOTE', error: `${e.klass} ${e.reason ?? e.status}` } : { status: 'NOT_SENT', error: e, retryable: e.retryable };
  const id = ok(r); if (id === false) return { status: 'UNKNOWN_REMOTE', error: '2xx without expected body' };
  quota.spend(method); await store.mark(k, id); return { status: 'DONE', remoteId: id };
}

/** commentThreads.insert: POST /commentThreads?part=snippet — top-level comment on a video. */
export function postTopLevelComment(http: Http, token: string, quota: QuotaTracker, store: EffectStore, a: { channelId: string; videoId: string; text: string; revision: number; approvalRef: string | null }) {
  if (!a.approvalRef) throw new Error('comment requires an approval reference (public effect)');
  if (!ID.test(a.videoId) || !a.text.trim() || a.text.length > 10_000) throw new Error('invalid comment');
  return effect(http, quota, store, key(a.videoId, 'thread', a.revision), 'commentThreads.insert', { method: 'POST', url: `${YT_API}/commentThreads?part=snippet`, headers: H(token, true),
    body: JSON.stringify({ snippet: { channelId: a.channelId, videoId: a.videoId, topLevelComment: { snippet: { textOriginal: a.text } } } }) }, r => { const id = (r.json as { id?: unknown } | null)?.id; return typeof id === 'string' ? id : false; });
}
/** comments.insert: POST /comments?part=snippet — reply (snippet.parentId, snippet.textOriginal). */
export function replyToComment(http: Http, token: string, quota: QuotaTracker, store: EffectStore, a: { parentId: string; text: string; revision: number; approvalRef: string | null }) {
  if (!a.approvalRef) throw new Error('reply requires an approval reference (public effect)');
  if (!ID.test(a.parentId) || !a.text.trim() || a.text.length > 10_000) throw new Error('invalid reply');
  return effect(http, quota, store, key(a.parentId, 'reply', a.revision), 'comments.insert', { method: 'POST', url: `${YT_API}/comments?part=snippet`, headers: H(token, true),
    body: JSON.stringify({ snippet: { parentId: a.parentId, textOriginal: a.text } }) }, r => { const id = (r.json as { id?: unknown } | null)?.id; return typeof id === 'string' ? id : false; });
}
/** comments.setModerationStatus: POST /comments/setModerationStatus?id&moderationStatus[&banAuthor] → 204. */
export function moderateComments(http: Http, token: string, quota: QuotaTracker, store: EffectStore, a: { ids: string[]; status: 'heldForReview' | 'published' | 'rejected'; banAuthor?: boolean; revision: number; approvalRef: string | null }) {
  if (!a.approvalRef) throw new Error('moderation requires an approval reference');
  if (!a.ids.length || a.ids.length > 50 || !a.ids.every(i => ID.test(i))) throw new Error('1-50 valid comment ids required');
  if (a.banAuthor && a.status !== 'rejected') throw new Error('banAuthor is only valid with moderationStatus=rejected (contract §3.7)');
  const q = new URLSearchParams({ id: a.ids.join(','), moderationStatus: a.status }); if (a.banAuthor) q.set('banAuthor', 'true');
  return effect(http, quota, store, key(a.ids.join(','), `mod:${a.status}:${a.banAuthor ? 'ban' : ''}`, a.revision), 'comments.setModerationStatus', { method: 'POST', url: `${YT_API}/comments/setModerationStatus?${q}`, headers: H(token) },
    r => r.status === 204 ? null : false);
}
