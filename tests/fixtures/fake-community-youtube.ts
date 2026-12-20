/** Fake YouTube Data API v3 comment endpoints over REAL HTTP (poll, reply, setModerationStatus, readback). Faults: quotaExceeded, 401, lost response, 5xx after effect. Tests only. */
import http from 'node:http';
import type { Http, HttpRequest, HttpResponse } from '../../integrations/youtube/http.js';
import { parseResponse } from '../../integrations/youtube/http.js';

export const YT_COMMUNITY_TOKEN = 'ya29.community-test-token-DO-NOT-LEAK';
export interface YtComment { id: string; videoId: string; channelId: string; authorChannelId: string; text: string; at: Date; parentId: string | null; held: boolean }
export interface YtFaults { quotaExceeded?: boolean; unauthorized?: boolean; replyMode?: 'ok' | 'lost_response' | 'http500_after_effect'; pageSize?: number }
export async function startFakeYoutubeCommunity(now: () => Date = () => new Date()) {
  const comments = new Map<string, YtComment>(); const faults: YtFaults = { replyMode: 'ok' }; const replies: Array<{ id: string; parentId: string; text: string }> = []; const moderations: string[] = []; let seq = 0;
  const log: Array<{ method: string; path: string; query: Record<string, string>; body: string }> = [];
  const seed = (c: Partial<YtComment> & { videoId: string; channelId: string; text: string }): YtComment => { const x: YtComment = { id: c.id ?? `UgxFake${String(++seq).padStart(6, '0')}`, videoId: c.videoId, channelId: c.channelId, authorChannelId: c.authorChannelId ?? `UCviewer${seq}`, text: c.text, at: c.at ?? now(), parentId: c.parentId ?? null, held: false }; comments.set(x.id, x); return x; };
  const srv = http.createServer((req, res) => {
    const ch: Buffer[] = []; req.on('data', d => ch.push(d));
    req.on('end', () => {
      const body = Buffer.concat(ch).toString('utf8'); const u = new URL(req.url ?? '/', 'http://x'); const q = Object.fromEntries(u.searchParams); log.push({ method: req.method ?? '', path: u.pathname, query: q, body });
      const json = (code: number, b: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
      const gerr = (code: number, reason: string) => json(code, { error: { code, message: reason, errors: [{ reason }] } });
      if (req.headers.authorization !== `Bearer ${YT_COMMUNITY_TOKEN}` || faults.unauthorized) return gerr(401, 'authError');
      if (faults.quotaExceeded) return gerr(403, 'quotaExceeded');
      const p = u.pathname.replace('/youtube/v3', '');
      if (req.method === 'GET' && p === '/commentThreads') {
        const all = [...comments.values()].filter(c => c.videoId === q.videoId && !c.parentId).sort((a, b) => b.at.getTime() - a.at.getTime()); const size = Math.min(faults.pageSize ?? 100, Number(q.maxResults ?? 20)); const start = Number(q.pageToken ?? 0);
        return json(200, { items: all.slice(start, start + size).map(c => ({ id: c.id, snippet: { channelId: c.channelId, videoId: c.videoId, topLevelComment: { id: c.id, snippet: { textDisplay: c.text, authorChannelId: { value: c.authorChannelId }, publishedAt: c.at.toISOString() } } } })), ...(start + size < all.length && { nextPageToken: String(start + size) }) });
      }
      if (req.method === 'GET' && p === '/comments') return json(200, { items: [...comments.values()].filter(c => c.parentId === q.parentId).map(c => ({ id: c.id, snippet: { parentId: c.parentId, textDisplay: c.text, authorChannelId: { value: c.authorChannelId }, publishedAt: c.at.toISOString() } })) });
      if (req.method === 'POST' && p === '/comments') {
        const b = JSON.parse(body) as { snippet: { parentId: string; textOriginal: string } }; const parent = comments.get(b.snippet.parentId); if (!parent) return gerr(404, 'commentNotFound');
        const r = seed({ videoId: parent.videoId, channelId: parent.channelId, text: b.snippet.textOriginal, authorChannelId: parent.channelId, parentId: parent.id }); replies.push({ id: r.id, parentId: parent.id, text: r.text });
        if (faults.replyMode === 'lost_response') { req.socket.destroy(); return; } if (faults.replyMode === 'http500_after_effect') return gerr(500, 'backendError');
        return json(200, { id: r.id, snippet: { parentId: parent.id, textOriginal: r.text } });
      }
      if (req.method === 'POST' && p === '/comments/setModerationStatus') { const c = comments.get(q.id ?? ''); if (!c) return gerr(404, 'commentNotFound'); c.held = q.moderationStatus === 'heldForReview'; moderations.push(`${c.id}:${q.moderationStatus}`); res.writeHead(204).end(); return; }
      return gerr(404, 'notFound');
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const transport = (timeoutMs = 2000): Http => ({ async request(r: HttpRequest): Promise<HttpResponse> {
    const url = new URL(r.url); if (url.hostname !== 'www.googleapis.com') throw new Error('test transport: unexpected host');
    const res = await fetch(`${base}${url.pathname}${url.search}`, { method: r.method, headers: r.headers ?? {}, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return parseResponse(res.status, Object.fromEntries(res.headers.entries()), Buffer.from(await res.arrayBuffer())); } });
  return { base, faults, comments, replies, moderations, log, seed, transport, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeYoutubeCommunity = Awaited<ReturnType<typeof startFakeYoutubeCommunity>>;
