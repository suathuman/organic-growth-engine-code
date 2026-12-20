/**
 * Fake Meta Graph community server (Instagram + Facebook Page comments) over REAL HTTP on loopback, plus a signed-webhook sender.
 * Models: paged comment lists, public replies (echoed back as own comments), private replies (1 per comment, 7-day window), hide, own-reply readback,
 * faults: rate limit (code 4 + Retry-After), expired token (190), effect-then-lost-response (socket destroyed), 5xx-after-effect, timeout-before-effect.
 * 2026-12-02: private replies return a per-person recipient_id (`psid-<author>`); Send API messages to {id} only inside the 24h window the
 * PERSON opened (`userMessaged`), else error code 10 / 2018278 (outside allowed window).
 * Tests only — never presented as the real provider. Server-side counters let tests assert exactly-once.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import type { GraphHttp, GraphRequest, GraphResponse } from '../../integrations/meta/graph.js';

export const COMMUNITY_TOKEN = 'EAAG-community-test-token-DO-NOT-LEAK-0123456789';
export interface FakeComment { id: string; text: string; media: string; parent: string | null; authorId: string; username: string; at: Date; hidden: boolean; own: boolean }
export interface GraphFaults { rateLimitNext?: number; tokenExpired?: boolean; replyMode?: 'ok' | 'lost_response' | 'http500_after_effect' | 'timeout_before_effect'; privateReplyMode?: 'ok' | 'lost_response'; listError?: number }
export async function startFakeCommunityGraph(accounts: Record<string, 'instagram' | 'facebook'>, now: () => Date = () => new Date()) {
  const comments = new Map<string, FakeComment>(); const media = new Map<string, string[]>(); const faults: GraphFaults = { replyMode: 'ok' };
  const publicReplies: Array<{ id: string; to: string; text: string; account: string }> = []; const privateReplies: Array<{ id: string; commentId: string; text: string; account: string }> = []; const hides: string[] = [];
  const dmMessages: Array<{ id: string; recipient: string; text: string; account: string }> = []; const lastInbound = new Map<string, Date>();
  const userMessaged = (recipient: string, at: Date = now()) => { lastInbound.set(recipient, at); };
  const log: Array<{ method: string; path: string; query: Record<string, string>; body: string }> = []; let seq = 9_000_000_000;
  const nextId = () => String(++seq);
  const addMedia = (acct: string, mediaId: string) => { media.set(acct, [mediaId, ...(media.get(acct) ?? [])]); };
  const seedComment = (c: Partial<FakeComment> & { media: string; text: string }): FakeComment => { const x: FakeComment = { id: c.id ?? nextId(), text: c.text, media: c.media, parent: c.parent ?? null, authorId: c.authorId ?? `u${nextId()}`, username: c.username ?? 'someone', at: c.at ?? now(), hidden: false, own: c.own ?? false }; comments.set(x.id, x); return x; };
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8'); const u = new URL(req.url ?? '/', 'http://x'); const q = Object.fromEntries(u.searchParams); log.push({ method: req.method ?? '', path: u.pathname, query: q, body });
      const json = (code: number, b: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
      const err = (status: number, e: Record<string, unknown>, h: Record<string, string> = {}) => json(status, { error: { message: 'fake error', type: 'OAuthException', fbtrace_id: 'FAKE', ...e } }, h);
      if (String(req.headers.authorization ?? '') !== `OAuth ${COMMUNITY_TOKEN}` || faults.tokenExpired) return err(400, { code: 190, message: 'Error validating access token: Session has expired' });
      if (faults.rateLimitNext && faults.rateLimitNext > 0) { faults.rateLimitNext--; return err(429, { code: 4, message: 'Application request limit reached' }, { 'retry-after': '30' }); }
      const parts = u.pathname.split('/').filter(Boolean); const [, a, b] = parts; const form = new URLSearchParams(body);
      if (req.method === 'GET' && b === 'media' && accounts[a!] === 'instagram' || req.method === 'GET' && b === 'posts' && accounts[a!] === 'facebook') {
        if (faults.listError) return err(faults.listError, { code: 2, is_transient: true }); return json(200, { data: (media.get(a!) ?? []).slice(0, Number(q.limit ?? 25)).map(id => ({ id })) }); }
      if (req.method === 'GET' && b === 'comments' && media.size && [...media.values()].some(l => l.includes(a!))) {
        if (faults.listError) return err(faults.listError, { code: 2, is_transient: true });
        const all = [...comments.values()].filter(c => c.media === a && !c.parent).sort((x, y) => y.at.getTime() - x.at.getTime()); const limit = Math.min(100, Number(q.limit ?? 50)); const start = Number(q.after ?? 0);
        const page = all.slice(start, start + limit); const more = start + limit < all.length;
        const ig = Object.values(accounts).includes('instagram') && [...media.entries()].some(([acct, l]) => l.includes(a!) && accounts[acct] === 'instagram');
        return json(200, { data: page.map(c => ig ? { id: c.id, text: c.text, timestamp: c.at.toISOString(), username: c.username, from: { id: c.authorId } } : { id: c.id, message: c.text, created_time: c.at.toISOString(), from: { id: c.authorId } }), ...(more && { paging: { cursors: { after: String(start + limit) }, next: 'https://graph.facebook.com/next' } }) });
      }
      const target = comments.get(a!);
      if (req.method === 'GET' && (b === 'replies' || b === 'comments') && target) {
        const mine = [...comments.values()].filter(c => c.parent === target.id && c.own); const ig = b === 'replies';
        return json(200, { data: mine.map(c => ig ? { id: c.id, text: c.text, timestamp: c.at.toISOString(), from: { id: c.authorId } } : { id: c.id, message: c.text, created_time: c.at.toISOString(), from: { id: c.authorId } }) });
      }
      if (req.method === 'POST' && (b === 'replies' || b === 'comments') && target) {
        if (target.hidden) return err(400, { code: 100, message: 'cannot reply to hidden comment' });
        if (faults.replyMode === 'timeout_before_effect') { req.socket.destroy(); return; }
        const owner = [...media.entries()].find(([, l]) => l.includes(target.media))![0]; const id = nextId();
        const rec: FakeComment = { id, text: form.get('message') ?? '', media: target.media, parent: target.id, authorId: owner, username: 'brand', at: now(), hidden: false, own: true }; comments.set(id, rec); publicReplies.push({ id, to: target.id, text: rec.text, account: owner });
        if (faults.replyMode === 'lost_response') { req.socket.destroy(); return; }
        if (faults.replyMode === 'http500_after_effect') return err(500, { code: 2, is_transient: true });
        return json(200, { id });
      }
      if (req.method === 'POST' && b === 'messages' && accounts[a!]) {
        const rcpt = JSON.parse(form.get('recipient') ?? '{}') as { comment_id?: string; id?: string }; const c = comments.get(rcpt.comment_id ?? ''); const msg = JSON.parse(form.get('message') ?? '{}') as { text?: string };
        if (rcpt.id) {   // Send API (follow-up inside the 24h window the person opened)
          const li = lastInbound.get(rcpt.id); if (!li || now().getTime() - li.getTime() > 24 * 3_600_000) return err(400, { code: 10, error_subcode: 2018278, message: 'outside of allowed window' });
          const id = `m_${nextId()}`; dmMessages.push({ id, recipient: rcpt.id, text: msg.text ?? '', account: a! }); return json(200, { recipient_id: rcpt.id, message_id: id });
        }
        if (!c) return err(400, { code: 100, message: 'comment not found' });
        if (now().getTime() - c.at.getTime() > 7 * 86_400_000) return err(400, { code: 10, error_subcode: 2534022, message: 'private reply window (7 days) expired' });
        if (privateReplies.some(p => p.commentId === c.id)) return err(400, { code: 10, error_subcode: 2018108, message: 'only one private reply per comment' });
        const id = `m_${nextId()}`; privateReplies.push({ id, commentId: c.id, text: msg.text ?? '', account: a! });
        if (faults.privateReplyMode === 'lost_response') { req.socket.destroy(); return; }
        return json(200, { recipient_id: `psid-${c.authorId}`, message_id: id });
      }
      if (req.method === 'POST' && target && (form.get('hide') === 'true' || form.get('is_hidden') === 'true')) { target.hidden = true; hides.push(target.id); return json(200, { success: true }); }
      return err(404, { code: 803, message: 'unknown route' });
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const transport = (timeoutMs = 2000): GraphHttp => ({ async request(r: GraphRequest): Promise<GraphResponse> {
    const url = new URL(r.url); if (url.protocol !== 'https:' || url.hostname !== 'graph.facebook.com') throw new Error(`test transport: unexpected host ${url.hostname}`);
    const res = await fetch(`${base}${url.pathname}${url.search}`, { method: r.method, headers: r.headers ?? {}, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const t = await res.text(); let j: unknown = null; try { j = t ? JSON.parse(t) : null; } catch { j = { _non_json: t.slice(0, 200) }; }
    return { status: res.status, json: j, headers: Object.fromEntries(res.headers.entries()) };
  } });
  return { base, faults, comments, publicReplies, privateReplies, dmMessages, userMessaged, hides, log, addMedia, seedComment, transport, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeCommunityGraph = Awaited<ReturnType<typeof startFakeCommunityGraph>>;

/** Meta-style signed webhook bodies (X-Hub-Signature-256 over the raw bytes). */
export const igCommentWebhook = (igId: string, c: { id: string; text: string; media: string; fromId: string; parent?: string | null }, at: Date) =>
  Buffer.from(JSON.stringify({ object: 'instagram', entry: [{ id: igId, time: Math.floor(at.getTime() / 1000), changes: [{ field: 'comments', value: { id: c.id, text: c.text, from: { id: c.fromId, username: 'x' }, media: { id: c.media, media_product_type: 'REELS' }, ...(c.parent && { parent_id: c.parent }) } }] }] }));
export const fbCommentWebhook = (pageId: string, c: { id: string; text: string; post: string; fromId: string; verb?: 'add' | 'edited' | 'remove'; parent?: string }, at: Date) =>
  Buffer.from(JSON.stringify({ object: 'page', entry: [{ id: pageId, time: Math.floor(at.getTime() / 1000), changes: [{ field: 'feed', value: { item: 'comment', verb: c.verb ?? 'add', comment_id: c.id, post_id: c.post, parent_id: c.parent ?? c.post, message: c.text, from: { id: c.fromId, name: 'N' }, created_time: Math.floor(at.getTime() / 1000) } }] }] }));
export const sign = (body: Buffer, secret: string) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
/** Starts a real HTTP webhook receiver that hands the raw body + headers to `handle`; returns a sender that POSTs signed bodies to it. */
export async function startWebhookReceiver(handle: (raw: Buffer, headers: Record<string, string>) => Promise<unknown>) {
  const results: unknown[] = [];
  const srv = http.createServer((req, res) => { const ch: Buffer[] = []; req.on('data', d => ch.push(d)); req.on('end', async () => { try { const r = await handle(Buffer.concat(ch), Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]))); results.push(r); res.writeHead(200).end('ok'); } catch (e) { res.writeHead(500).end(String(e)); } }); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/webhook`;
  return { url, results, send: async (body: Buffer, secret: string, o: { badSig?: boolean } = {}) => { await fetch(url, { method: 'POST', body: body as unknown as BodyInit, headers: { 'content-type': 'application/json', 'x-hub-signature-256': o.badSig ? sign(body, 'wrong') : sign(body, secret) } }); return results[results.length - 1]; },
    close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
