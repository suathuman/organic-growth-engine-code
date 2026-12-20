/**
 * YouTube community adapter (poll-only: commentThreads has no push [S42]). Quota-checked locally first (list 1 unit, insert/moderate 50).
 * Replies need the channel owner's "prior, specific and express consent" (YouTube API policy I.5) — that consent is the operator-granted
 * community policy (autonomous replies are off until an operator enables them). Hide = `heldForReview` (reversible); `rejected` is irreversible
 * and never used automatically. UNVERIFIED: `part=snippet` fields (channelId, authorChannelId, videoId) and `comments.list?parentId` readback.
 * The event's accountRef is the channel id REPORTED BY YOUTUBE for the thread, so a video of another channel is quarantined by the ingest routing check.
 */
import { AdapterError, type CommunityAdapter, type OwnReply, type PollResult, type SendOutcome } from '../../engines/community/platform.js';
import type { RawCommunityEvent } from '../../engines/community/types.js';
import { classifyYtError } from './errors.js';
import type { Http } from './http.js';
import type { QuotaTracker } from './quota.js';
import { YT_API } from './upload.js';

const ID = /^[A-Za-z0-9_.-]{5,128}$/;
export interface YtCommunityOptions { http: Http; quota: QuotaTracker; tokenFor(accountRef: string): Promise<string> }
export function youtubeCommunityAdapter(o: YtCommunityOptions): CommunityAdapter {
  const H = async (a: string, json = false) => ({ authorization: `Bearer ${await o.tokenFor(a)}`, ...(json && { 'content-type': 'application/json; charset=UTF-8' }) });
  const toErr = (r: Parameters<typeof classifyYtError>[0]): never => { const e = classifyYtError(r)!; throw new AdapterError(e.klass === 'rate_limit' || e.klass === 'quota' ? 'rate_limit' : e.klass === 'auth' ? 'auth' : e.klass === 'transient' ? 'transient' : e.klass === 'permission' || e.klass === 'forbidden' ? 'permission' : 'unknown', `youtube ${e.klass} ${e.reason ?? e.status}`, e.retryAfterMs); };
  const send = async (method: string, accountRef: string, url: string, body: string | undefined, ok: (r: any) => string | null): Promise<SendOutcome> => {
    const q = o.quota.can(method); if (!q.ok) return { kind: 'not_sent', code: 'local_quota', retryable: true, retryAfterMs: Math.max(60_000, q.resetAtMs - Date.now()) };
    let r; try { r = await o.http.request({ method: 'POST', url, headers: await H(accountRef, body !== undefined), ...(body !== undefined && { body }) }); } catch (e) { return { kind: 'ambiguous', note: String((e as Error).message).slice(0, 160) }; }
    const e = classifyYtError(r);
    if (e) { if (e.klass === 'quota' || e.klass === 'rate_limit') return { kind: 'not_sent', code: e.klass, retryable: true, retryAfterMs: e.retryAfterMs ?? 3_600_000 }; if (e.klass === 'auth') return { kind: 'not_sent', code: 'auth', retryable: false, authFailed: true };
      if (e.klass === 'transient' || e.klass === 'unknown') return { kind: 'ambiguous', note: `${e.klass} ${e.reason ?? e.status}` }; return { kind: 'rejected', code: `${e.klass}:${e.reason ?? e.status}` }; }
    const id = ok(r); if (id === null) return { kind: 'ambiguous', note: '2xx without expected body' };
    o.quota.spend(method); return { kind: 'ok', remoteId: id };
  };
  return {
    platform: 'youtube', capabilities: { readback: true, privateReply: false, hide: true, push: false },
    async listScopes() { return []; },   // video ids are registered by the publishing side / operator (community_poll_state); channel-wide listing costs 100 units
    async poll({ accountRef, scopeRef, cursor, limit }): Promise<PollResult> {
      if (!ID.test(scopeRef)) throw new AdapterError('invalid', 'bad video id'); if (!o.quota.can('commentThreads.list').ok) throw new AdapterError('rate_limit', 'local quota exhausted', 3_600_000);
      const q = new URLSearchParams({ part: 'snippet', videoId: scopeRef, maxResults: String(Math.min(100, limit)), textFormat: 'plainText', order: 'time' }); if (cursor) q.set('pageToken', cursor);
      const r = await o.http.request({ method: 'GET', url: `${YT_API}/commentThreads?${q}`, headers: await H(accountRef) }); if (classifyYtError(r)) toErr(r); o.quota.spend('commentThreads.list');
      const j = r.json as { items?: any[]; nextPageToken?: string };
      const events: RawCommunityEvent[] = (j.items ?? []).filter(i => typeof i.id === 'string').map(i => { const s = i.snippet?.topLevelComment?.snippet ?? {};
        return { platform: 'youtube' as const, accountRef: String(i.snippet?.channelId ?? ''), providerEventId: String(i.id), postRef: String(i.snippet?.videoId ?? scopeRef), parentRef: null, threadRef: String(i.id), authorId: s.authorChannelId?.value ? String(s.authorChannelId.value) : null,
          text: String(s.textDisplay ?? s.textOriginal ?? ''), eventAt: s.publishedAt ? new Date(s.publishedAt) : null, source: 'poll' as const }; });
      return { events, nextCursor: j.nextPageToken ?? null, hasMore: !!j.nextPageToken };
    },
    reply({ accountRef, targetId, text }) {
      if (!ID.test(targetId) || !text.trim()) return Promise.resolve({ kind: 'rejected', code: 'invalid_request' } as SendOutcome);
      return send('comments.insert', accountRef, `${YT_API}/comments?part=snippet`, JSON.stringify({ snippet: { parentId: targetId, textOriginal: text } }), r => (typeof r.json?.id === 'string' ? r.json.id : null));
    },
    async privateReply() { return { kind: 'rejected', code: 'no_private_reply_on_youtube' }; },
    hide({ accountRef, commentId }) {
      if (!ID.test(commentId)) return Promise.resolve({ kind: 'rejected', code: 'invalid_request' } as SendOutcome);
      return send('comments.setModerationStatus', accountRef, `${YT_API}/comments/setModerationStatus?${new URLSearchParams({ id: commentId, moderationStatus: 'heldForReview' })}`, undefined, r => (r.status === 204 ? 'held' : null));
    },
    async readbackOwnReplies({ accountRef, targetId }): Promise<OwnReply[]> {
      if (!ID.test(targetId) || !o.quota.can('comments.list').ok) throw new AdapterError('rate_limit', 'local quota exhausted', 3_600_000);
      const r = await o.http.request({ method: 'GET', url: `${YT_API}/comments?${new URLSearchParams({ part: 'snippet', parentId: targetId, maxResults: '100', textFormat: 'plainText' })}`, headers: await H(accountRef) });
      if (classifyYtError(r)) toErr(r); o.quota.spend('comments.list');
      return (((r.json as { items?: any[] })?.items) ?? []).filter(i => String(i.snippet?.authorChannelId?.value ?? '') === accountRef).map(i => ({ id: String(i.id), text: String(i.snippet?.textDisplay ?? i.snippet?.textOriginal ?? ''), createdAt: i.snippet?.publishedAt ? new Date(i.snippet.publishedAt) : null }));
    },
  };
}
