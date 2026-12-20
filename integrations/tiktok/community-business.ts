/**
 * TikTok API for Business — Accounts API comment moderation adapter (owned videos). Endpoint NAMES are from the official page
 * (research 2026-11-29 [S4]: /business/comment/list|reply/create|hide|reply/list); request/response FIELD NAMES are UNVERIFIED (the portal pages
 * were read as rendered text, no schema), therefore the adapter refuses to run unless `unverifiedBusinessApi: true` is passed explicitly.
 * Comment-to-DM (/business/message/send/ direct_reply) is eligible only for US/VN/ID/TH accounts within 48h and is NOT implemented here (privateReply rejects).
 * Account access needs TikTok's Accounts API access form (NEEDS_ALLOWLIST_OR_PARTNER) — until granted nothing here can run against production.
 * Webhook `comment.update`: signature scheme for Business API webhooks UNVERIFIED => parseTikTokCommentWebhook only parses a body the caller already authenticated.
 */
import { AdapterError, type CommunityAdapter, type OwnReply, type PollResult, type SendOutcome } from '../../engines/community/platform.js';
import type { RawCommunityEvent } from '../../engines/community/types.js';
import type { Http } from './http.js';

export const TT_BIZ = 'https://business-api.tiktok.com/open_api/v1.3';
export interface TikTokCommunityOptions { http: Http; tokenFor(accountRef: string): Promise<string>; unverifiedBusinessApi: boolean; baseUrl?: string }
const ID = /^[A-Za-z0-9_.-]{3,128}$/;
export function tiktokCommunityAdapter(o: TikTokCommunityOptions): CommunityAdapter {
  if (!o.unverifiedBusinessApi) throw new Error('TikTok Business comment API field names are UNVERIFIED: pass unverifiedBusinessApi:true to opt in');
  const base = o.baseUrl ?? TT_BIZ;
  const call = async (path: string, accountRef: string, body: unknown, method: 'GET' | 'POST' = 'POST') => {
    const r = await o.http.request({ method, url: `${base}${path}`, headers: { 'access-token': await o.tokenFor(accountRef), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return r;
  };
  const code = (r: { status: number; json: unknown }) => { const j = r.json as { code?: number; message?: string } | null; return { http: r.status, code: typeof j?.code === 'number' ? j.code : null, msg: String(j?.message ?? '') }; };
  const fail = (r: { status: number; json: unknown; headers: Record<string, string> }): SendOutcome | null => {
    const c = code(r); if (r.status === 200 && (c.code === 0 || c.code === null)) return null;
    if (r.status === 429) return { kind: 'not_sent', code: 'rate_limit', retryable: true, retryAfterMs: Number(r.headers['retry-after'] ?? 60) * 1000 };
    if (r.status === 401 || c.code === 40105 || c.code === 40104) return { kind: 'not_sent', code: 'auth', retryable: false, authFailed: true };
    if (r.status >= 500 || r.status === 200) return { kind: 'ambiguous', note: `tiktok ${c.http} ${c.code}` };
    return { kind: 'rejected', code: `tiktok:${c.http}:${c.code}` };
  };
  return {
    platform: 'tiktok', capabilities: { readback: true, privateReply: false, hide: true, push: true },
    async listScopes() { return []; },
    async poll({ accountRef, scopeRef, cursor, limit }): Promise<PollResult> {
      if (!ID.test(scopeRef)) throw new AdapterError('invalid', 'bad video id');
      const r = await call('/business/comment/list/', accountRef, { business_id: accountRef, video_id: scopeRef, include_replies: true, max_count: limit, ...(cursor && { cursor }) });   // UNVERIFIED field names
      if (r.status === 429) throw new AdapterError('rate_limit', 'tiktok 429', Number(r.headers['retry-after'] ?? 60) * 1000);
      if (r.status === 401) throw new AdapterError('auth', 'tiktok 401'); if (r.status >= 500) throw new AdapterError('transient', `tiktok ${r.status}`); if (r.status !== 200) throw new AdapterError('unknown', `tiktok ${r.status}`);
      const d = (r.json as { data?: { comments?: any[]; cursor?: string; has_more?: boolean } })?.data ?? {};
      const events: RawCommunityEvent[] = (d.comments ?? []).filter(c => typeof c.comment_id === 'string').map(c => ({ platform: 'tiktok' as const, accountRef: String(c.owner_business_id ?? accountRef), providerEventId: String(c.comment_id), postRef: scopeRef,
        parentRef: c.parent_comment_id ? String(c.parent_comment_id) : null, authorId: c.user_id ? String(c.user_id) : null, text: String(c.text ?? ''), eventAt: typeof c.create_time === 'number' ? new Date(c.create_time * 1000) : null, source: 'poll' as const }));
      return { events, nextCursor: d.cursor ?? null, hasMore: d.has_more === true };
    },
    async reply({ accountRef, targetId, text }) {
      if (!ID.test(targetId) || !text.trim()) return { kind: 'rejected', code: 'invalid_request' };
      let r; try { r = await call('/business/comment/reply/create/', accountRef, { business_id: accountRef, comment_id: targetId, text }); } catch (e) { return { kind: 'ambiguous', note: String((e as Error).message).slice(0, 160) }; }
      const f = fail(r); if (f) return f; const id = (r.json as { data?: { comment_id?: string } })?.data?.comment_id; return id ? { kind: 'ok', remoteId: id } : { kind: 'ambiguous', note: '2xx without comment id' };
    },
    async privateReply() { return { kind: 'rejected', code: 'comment_to_dm_not_implemented_unverified' }; },
    async hide({ accountRef, commentId }) {
      if (!ID.test(commentId)) return { kind: 'rejected', code: 'invalid_request' };
      let r; try { r = await call('/business/comment/hide/', accountRef, { business_id: accountRef, comment_id: commentId, action: 'HIDE' }); } catch (e) { return { kind: 'ambiguous', note: String((e as Error).message).slice(0, 160) }; }
      return fail(r) ?? { kind: 'ok', remoteId: 'hidden' };
    },
    async readbackOwnReplies({ accountRef, targetId }): Promise<OwnReply[]> {
      const r = await call('/business/comment/reply/list/', accountRef, { business_id: accountRef, comment_id: targetId, max_count: 100 });
      if (r.status === 429) throw new AdapterError('rate_limit', 'tiktok 429', 60_000); if (r.status !== 200) throw new AdapterError('unknown', `tiktok ${r.status}`);
      return (((r.json as { data?: { comments?: any[] } })?.data?.comments) ?? []).filter(c => String(c.user_id ?? '') === accountRef).map(c => ({ id: String(c.comment_id), text: String(c.text ?? ''), createdAt: typeof c.create_time === 'number' ? new Date(c.create_time * 1000) : null }));
    },
  };
}
/** UNVERIFIED payload shape of `comment.update`; caller must have authenticated the delivery (signature scheme unverified => default: do not use). */
export function parseTikTokCommentWebhook(body: any, accountRef: string): RawCommunityEvent[] {
  const c = body?.content ?? body?.data; if (!c?.comment_id) return [];
  return [{ platform: 'tiktok', accountRef, providerEventId: String(c.comment_id), postRef: c.video_id ? String(c.video_id) : null, parentRef: c.parent_comment_id ? String(c.parent_comment_id) : null, authorId: c.user_id ? String(c.user_id) : null,
    text: String(c.text ?? ''), eventAt: typeof c.create_time === 'number' ? new Date(c.create_time * 1000) : null, source: 'webhook', removed: c.action === 'DELETE' }];
}
