/**
 * Facebook Page + Instagram community adapter (comments read/poll, public reply, private reply, hide, readback) and Meta comment-webhook
 * parsing. Contract: docs/research/community-accounts-apis-2026-11-29.md (+ provider-contracts §1.6). Comment text is untrusted data.
 *  - public reply: IG `POST /{comment}/replies`, FB `POST /{comment}/comments`  (verified)
 *  - private reply: `POST /{ig-id|page-id}/messages` recipient.comment_id (verified; 1 per comment, <=7 days — enforced by the engine, not here)
 *  - UNVERIFIED: FB hide parameter (`is_hidden`), the `limit` parameter on /media and /posts listings, `from{id}` on poll fields.
 * Error handling: provably-unsent failures (rate limit / auth / validation) => not_sent|rejected; transport errors, 5xx, unknown => ambiguous (never retried blind).
 */
import { authHeader, classifyGraphError, graphUrl, type GraphHttp, type GraphResponse } from './graph.js';
import { classifyIgError } from '../instagram/errors.js';
import { AdapterError, type CommunityAdapter, type OwnReply, type PollResult, type SendOutcome } from '../../engines/community/platform.js';
import type { Platform, RawCommunityEvent } from '../../engines/community/types.js';

const OBJ = /^[0-9A-Za-z_.:-]{3,80}$/;
export interface GraphCommunityOptions { http: GraphHttp; version: string; platform: 'facebook' | 'instagram'; tokenFor(accountRef: string): Promise<string>; /** UNVERIFIED: FB hide via is_hidden */ facebookHide?: boolean }

function classify(platform: 'facebook' | 'instagram', r: GraphResponse) { return platform === 'instagram' ? classifyIgError(r) : classifyGraphError(r); }
function outcome(platform: 'facebook' | 'instagram', r: GraphResponse, idOf: (j: any) => string | null): SendOutcome {
  const e = classify(platform, r);
  if (!e) { const id = idOf(r.json); return id ? { kind: 'ok', remoteId: id } : { kind: 'ambiguous', note: '2xx without expected body' }; }
  if (e.klass === 'rate_limit') return { kind: 'not_sent', code: 'rate_limit', retryable: true, retryAfterMs: e.retryAfterMs ?? 900_000 };
  if (e.klass === 'auth') return { kind: 'not_sent', code: `auth:${e.code}`, retryable: false, authFailed: true };
  if (e.klass === 'transient' || e.klass === 'unknown') return { kind: 'ambiguous', note: `${e.klass}:${e.code}` };
  return { kind: 'rejected', code: `${e.klass}:${e.code}${e.subcode ? `/${e.subcode}` : ''}` };
}
const throwFor = (platform: 'facebook' | 'instagram', r: GraphResponse): never => {
  const e = classify(platform, r)!; throw new AdapterError(e.klass === 'rate_limit' ? 'rate_limit' : e.klass === 'auth' ? 'auth' : e.klass === 'transient' ? 'transient' : e.klass === 'permission' ? 'permission' : e.klass === 'invalid' ? 'invalid' : 'unknown', `graph ${e.klass} ${e.code}`, e.retryAfterMs);
};

export function graphCommunityAdapter(o: GraphCommunityOptions): CommunityAdapter {
  const { http, version, platform } = o;
  const get = async (accountRef: string, path: string, q: Record<string, string>) => {
    const token = await o.tokenFor(accountRef); const r = await http.request({ method: 'GET', url: graphUrl(version, path, q), headers: authHeader(token) });
    if (classify(platform, r)) throwFor(platform, r); return r.json as any;
  };
  const post = async (accountRef: string, path: string, body: Record<string, string>): Promise<GraphResponse | SendOutcome> => {
    try { const token = await o.tokenFor(accountRef); return await http.request({ method: 'POST', url: graphUrl(version, path), headers: authHeader(token), body: new URLSearchParams(body) }); }
    catch (e) { return { kind: 'ambiguous', note: String((e as Error).message).slice(0, 160) }; }
  };
  const isOutcome = (x: GraphResponse | SendOutcome): x is SendOutcome => 'kind' in x;
  return {
    platform, capabilities: { readback: true, privateReply: true, hide: platform === 'instagram' || o.facebookHide === true, push: true },
    async listScopes({ accountRef, limit }) {
      if (!OBJ.test(accountRef)) throw new AdapterError('invalid', 'bad account ref');
      const j = await get(accountRef, platform === 'instagram' ? `${accountRef}/media` : `${accountRef}/posts`, { fields: 'id', limit: String(limit) });   // UNVERIFIED: `limit`
      return ((j.data ?? []) as { id?: string }[]).map(x => String(x.id ?? '')).filter(id => OBJ.test(id));
    },
    async poll({ accountRef, scopeRef, cursor, limit }): Promise<PollResult> {
      if (!OBJ.test(scopeRef)) throw new AdapterError('invalid', 'bad scope');
      const fields = platform === 'instagram' ? 'id,text,timestamp,username,from{id},parent_id,hidden' : 'id,message,created_time,from{id},parent{id}';
      const j = await get(accountRef, `${scopeRef}/comments`, { fields, limit: String(Math.min(100, limit)), ...(platform === 'facebook' && { filter: 'stream' }), ...(cursor && { after: cursor }) });
      const events: RawCommunityEvent[] = ((j.data ?? []) as any[]).filter(c => typeof c.id === 'string').map(c => ({
        platform, accountRef, providerEventId: String(c.id), postRef: scopeRef, parentRef: platform === 'instagram' ? (c.parent_id ?? null) : (c.parent?.id ?? null),
        authorId: c.from?.id ? String(c.from.id) : (c.username ? `u:${c.username}` : null), text: String(platform === 'instagram' ? (c.text ?? '') : (c.message ?? '')),
        eventAt: new Date(String(c.timestamp ?? c.created_time ?? '')) as Date, source: 'poll' as const,
      })).map(e => ({ ...e, eventAt: Number.isNaN(e.eventAt!.getTime()) ? null : e.eventAt }));
      const after = j.paging?.cursors?.after as string | undefined; const hasMore = !!j.paging?.next && !!after;
      return { events, nextCursor: after ?? null, hasMore };
    },
    async reply({ accountRef, targetId, text }) {
      if (!OBJ.test(targetId) || !text.trim()) return { kind: 'rejected', code: 'invalid_request' };
      const r = await post(accountRef, platform === 'instagram' ? `${targetId}/replies` : `${targetId}/comments`, { message: text });
      return isOutcome(r) ? r : outcome(platform, r, j => (typeof j?.id === 'string' ? j.id : null));
    },
    async privateReply({ accountRef, commentId, text }) {
      if (!OBJ.test(commentId) || !text.trim()) return { kind: 'rejected', code: 'invalid_request' };
      const r = await post(accountRef, `${accountRef}/messages`, { recipient: JSON.stringify({ comment_id: commentId }), message: JSON.stringify({ text }) });
      if (isOutcome(r)) return r;
      const out = outcome(platform, r, j => (typeof j?.message_id === 'string' ? j.message_id : null));
      // the Send API response names the person (IGSID/PSID): the engine keeps only its keyed hash (+ the raw id while a 24h window is open)
      const rid = (r.json as { recipient_id?: unknown } | null)?.recipient_id;
      return out.kind === 'ok' && typeof rid === 'string' && OBJ.test(rid) ? { ...out, recipientRef: rid } : out;
    },
    async sendMessage({ accountRef, recipientId, text }) {
      if (!OBJ.test(recipientId) || !text.trim()) return { kind: 'rejected', code: 'invalid_request' };
      const r = await post(accountRef, `${accountRef}/messages`, { recipient: JSON.stringify({ id: recipientId }), messaging_type: 'RESPONSE', message: JSON.stringify({ text }) });
      return isOutcome(r) ? r : outcome(platform, r, j => (typeof j?.message_id === 'string' ? j.message_id : null));
    },
    async hide({ accountRef, commentId }) {
      if (!OBJ.test(commentId)) return { kind: 'rejected', code: 'invalid_request' };
      if (platform === 'facebook' && !o.facebookHide) return { kind: 'rejected', code: 'unverified_endpoint_disabled' };
      const r = await post(accountRef, commentId, platform === 'instagram' ? { hide: 'true' } : { is_hidden: 'true' });
      return isOutcome(r) ? r : outcome(platform, r, j => (j?.success === true ? 'hidden' : null));
    },
    async readbackOwnReplies({ accountRef, targetId }): Promise<OwnReply[]> {
      if (!OBJ.test(targetId)) throw new AdapterError('invalid', 'bad target');
      const j = await get(accountRef, platform === 'instagram' ? `${targetId}/replies` : `${targetId}/comments`, { fields: platform === 'instagram' ? 'id,text,timestamp,from{id},username' : 'id,message,created_time,from{id}', limit: '100' });
      return ((j.data ?? []) as any[]).filter(c => String(c.from?.id ?? '') === accountRef).map(c => ({ id: String(c.id), text: String(c.text ?? c.message ?? ''), createdAt: c.timestamp || c.created_time ? new Date(String(c.timestamp ?? c.created_time)) : null }));
    },
  };
}

/** An inbound message (IG `messages` / Messenger `messages`, `messaging_postbacks`) as delivered under entry[].messaging[]. Echoes of our own sends are dropped. */
export interface InboundDm { platform: 'facebook' | 'instagram'; accountRef: string; senderId: string; mid: string; text: string; postbackPayload: string | null; at: Date | null }
/** Parses an AUTHENTICATED Meta messaging webhook body (entry[].messaging[]). Unknown shapes are skipped, never guessed. */
export function parseMetaMessagingWebhook(body: unknown, platform: 'facebook' | 'instagram'): InboundDm[] {
  const out: InboundDm[] = []; const b = body as { entry?: { id?: string; messaging?: any[] }[] };
  for (const en of b.entry ?? []) {
    const accountRef = String(en.id ?? '');
    for (const m of en.messaging ?? []) {
      const senderId = String(m?.sender?.id ?? ''); if (!OBJ.test(senderId) || senderId === accountRef) continue;        // our own echo
      if (m?.message?.is_echo === true) continue;
      const ts = typeof m?.timestamp === 'number' ? new Date(m.timestamp > 1e12 ? m.timestamp : m.timestamp * 1000) : null;
      if (m?.message && typeof m.message.mid === 'string') out.push({ platform, accountRef, senderId, mid: m.message.mid, text: String(m.message.text ?? ''), postbackPayload: typeof m.message.quick_reply?.payload === 'string' ? m.message.quick_reply.payload : null, at: ts });
      else if (m?.postback && typeof m.postback.mid === 'string') out.push({ platform, accountRef, senderId, mid: m.postback.mid, text: String(m.postback.title ?? ''), postbackPayload: typeof m.postback.payload === 'string' ? m.postback.payload : null, at: ts });
    }
  }
  return out;
}

/** Parses an AUTHENTICATED Meta webhook body (signature + account binding are verified by verifyMetaWebhook before this is called). */
export function parseMetaCommentWebhook(body: unknown, platform: 'facebook' | 'instagram'): RawCommunityEvent[] {
  const out: RawCommunityEvent[] = []; const b = body as { entry?: { id?: string; time?: number; changes?: { field?: string; value?: any }[] }[] };
  for (const en of b.entry ?? []) {
    const accountRef = String(en.id ?? ''); const t = typeof en.time === 'number' ? new Date(en.time > 1e12 ? en.time : en.time * 1000) : null;
    for (const ch of en.changes ?? []) {
      const v = ch.value ?? {};
      if (platform === 'instagram' && (ch.field === 'comments' || ch.field === 'live_comments')) {     // IG: value { id, text, from{id,username}, media{id}, parent_id }
        if (typeof v.id !== 'string') continue;
        out.push({ platform, accountRef, providerEventId: v.id, postRef: v.media?.id ? String(v.media.id) : null, parentRef: v.parent_id ? String(v.parent_id) : null, authorId: v.from?.id ? String(v.from.id) : null, text: String(v.text ?? ''), eventAt: t, source: 'webhook',
          ...(ch.field === 'live_comments' && { surface: 'live' as const }) });
      } else if (platform === 'facebook' && ch.field === 'feed' && v.item === 'comment') {   // FB: value { item:'comment', verb, comment_id, parent_id, post_id, message, from{id}, created_time }
        if (typeof v.comment_id !== 'string') continue;
        const isTop = !v.parent_id || String(v.parent_id) === String(v.post_id);
        out.push({ platform, accountRef, providerEventId: v.comment_id, postRef: v.post_id ? String(v.post_id) : null, parentRef: isTop ? null : String(v.parent_id), authorId: v.from?.id ? String(v.from.id) : null, text: String(v.message ?? ''),
          eventAt: typeof v.created_time === 'number' ? new Date(v.created_time * 1000) : t, source: 'webhook', removed: v.verb === 'remove' });
      }
    }
  }
  return out;
}
export type { Platform };
