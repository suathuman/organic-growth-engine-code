/**
 * Fake TikTok Business comment endpoints over REAL HTTP. The FIELD NAMES here mirror the adapter's assumptions and are UNVERIFIED against TikTok
 * (only the endpoint names are documented, research 2026-11-29 [S4]) — this fake proves adapter behaviour (rate limit, auth, ambiguity, exactly-once), not TikTok's schema.
 */
import http from 'node:http';
import type { Http, HttpRequest, HttpResponse } from '../../integrations/tiktok/http.js';
import { parseResponse } from '../../integrations/tiktok/http.js';

export const TTB_TOKEN = 'ttb-community-test-token-DO-NOT-LEAK';
export interface TtComment { comment_id: string; video_id: string; user_id: string; text: string; create_time: number; parent_comment_id: string | null; hidden: boolean; owner_business_id: string }
export interface TtbFaults { rateLimitNext?: number; unauthorized?: boolean; replyMode?: 'ok' | 'lost_response' | 'http503_after_effect' }
export async function startFakeTikTokCommunity(now: () => Date = () => new Date()) {
  const comments = new Map<string, TtComment>(); const faults: TtbFaults = { replyMode: 'ok' }; const replies: Array<{ id: string; to: string; text: string }> = []; let seq = 0; const log: Array<{ path: string; body: any }> = [];
  const seed = (c: Partial<TtComment> & { video_id: string; text: string; owner_business_id: string }): TtComment => { const x: TtComment = { comment_id: c.comment_id ?? `tt${++seq}`, video_id: c.video_id, user_id: c.user_id ?? `ttu${seq}`, text: c.text, create_time: c.create_time ?? Math.floor(now().getTime() / 1000), parent_comment_id: c.parent_comment_id ?? null, hidden: false, owner_business_id: c.owner_business_id }; comments.set(x.comment_id, x); return x; };
  const srv = http.createServer((req, res) => {
    const ch: Buffer[] = []; req.on('data', d => ch.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(ch).toString('utf8'); const body = raw ? JSON.parse(raw) : {}; const path = new URL(req.url ?? '/', 'http://x').pathname.replace('/open_api/v1.3', ''); log.push({ path, body });
      const json = (code: number, b: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
      if (req.headers['access-token'] !== TTB_TOKEN || faults.unauthorized) return json(401, { code: 40105, message: 'access token invalid' });
      if (faults.rateLimitNext && faults.rateLimitNext > 0) { faults.rateLimitNext--; return json(429, { code: 40100, message: 'rate limited' }, { 'retry-after': '20' }); }
      if (path === '/business/comment/list/') { const all = [...comments.values()].filter(c => c.video_id === body.video_id).sort((a, b) => b.create_time - a.create_time); const start = Number(body.cursor ?? 0); const n = Number(body.max_count ?? 50);
        return json(200, { code: 0, data: { comments: all.slice(start, start + n), cursor: String(start + n), has_more: start + n < all.length } }); }
      if (path === '/business/comment/reply/list/') return json(200, { code: 0, data: { comments: [...comments.values()].filter(c => c.parent_comment_id === body.comment_id) } });
      if (path === '/business/comment/reply/create/') { const p = comments.get(body.comment_id); if (!p) return json(200, { code: 40002, message: 'comment not found' });
        const r = seed({ video_id: p.video_id, text: body.text, owner_business_id: p.owner_business_id, user_id: p.owner_business_id, parent_comment_id: p.comment_id }); replies.push({ id: r.comment_id, to: p.comment_id, text: r.text });
        if (faults.replyMode === 'lost_response') { req.socket.destroy(); return; } if (faults.replyMode === 'http503_after_effect') return json(503, { code: 50000, message: 'busy' }); return json(200, { code: 0, data: { comment_id: r.comment_id } }); }
      if (path === '/business/comment/hide/') { const c = comments.get(body.comment_id); if (!c) return json(200, { code: 40002, message: 'comment not found' }); c.hidden = true; return json(200, { code: 0, data: {} }); }
      return json(404, { code: 40400, message: 'unknown' });
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const transport = (timeoutMs = 2000): Http => ({ async request(r: HttpRequest): Promise<HttpResponse> { const u = new URL(r.url);
    const res = await fetch(`${base}${u.pathname}${u.search}`, { method: r.method, headers: r.headers ?? {}, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return parseResponse(res.status, Object.fromEntries(res.headers.entries()), Buffer.from(await res.arrayBuffer())); } });
  return { base, faults, comments, replies, log, seed, transport, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeTikTokCommunity = Awaited<ReturnType<typeof startFakeTikTokCommunity>>;
