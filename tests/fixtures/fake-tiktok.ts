/**
 * Fake TikTok Content Posting API (Direct Post) over REAL HTTP on loopback (contract: provider-contracts §2). Enforces what the contract states:
 * Bearer auth, the {data,error:{code,message,log_id}} envelope, creator_info, init body validation INCLUDING the chunk rules, the unaudited-client rule
 * (non-SELF_ONLY ⇒ 403 unaudited_client_can_only_post_to_private_accounts), sequential Content-Range chunks (206 / 201 / 416 / 403 expired),
 * asynchronous status progression (PROCESSING_UPLOAD → PUBLISH_COMPLETE over polls), Display API video list (public posts only).
 * Faults: 429, token expiry, spam/ban/cap codes, chunk 5xx, final chunk accepted-then-timeout, upload URL expiry, init accepted-then-timeout.
 * The upload_url handed out points at a provider-looking host (open-upload.tiktokapis.com); `transport()` maps both hosts to loopback.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import type { Http, HttpRequest, HttpResponse } from '../../integrations/tiktok/http.js';
import { parseResponse } from '../../integrations/tiktok/http.js';

export const TT_TOKEN = 'act.test-tiktok-token-DO-NOT-LEAK-0123456789';
export const UPLOAD_HOST = 'open-upload.tiktokapis.com';
export interface Rec { method: string; host: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: string; bytes: number }
export interface TtFaults {
  audited?: boolean; privacyOptions?: string[]; maxDurationSec?: number; commentDisabled?: boolean;
  creatorInfoError?: { status: number; code: string }; initError?: { status: number; code: string; n?: number };
  tokenExpired?: boolean; rateLimitNext?: number; retryAfterS?: number;
  chunk5xx?: number; finalMode?: 'ok' | 'timeout_after_effect' | 'timeout_before_effect' | 'http503_after_effect'; uploadExpired?: boolean; initTimeoutAfterEffect?: boolean; finalBeforeOnce?: boolean; finalLandsAfterStatus?: boolean;
  pollsToComplete?: number; failReason?: string; publishIdStyle?: 'tilde' | 'plain' | 'colon'; evilUploadHost?: boolean; statusError?: { status: number; code: string };
}
interface Post { id: string; size: number; chunkSize: number; total: number; got: number; chunks: Buffer[]; body: any; polls: number; complete: boolean; videoId: string | null }
export async function startFakeTikTok() {
  const posts = new Map<string, Post>(); const log: Rec[] = []; const faults: TtFaults = { privacyOptions: ['SELF_ONLY'], maxDurationSec: 600, pollsToComplete: 2 };
  const uploads = new Map<string, string>(); const listed: { id: string; is_aigc: boolean; share_url: string }[] = [];
  let seq = 7_000_000; let held: { p: Post; raw: Buffer } | null = null;
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks); const u = new URL(req.url ?? '/', 'http://x'); const host = String(req.headers['x-orig-host'] ?? '');
      const hdr = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
      const isUp = host === UPLOAD_HOST;
      log.push({ method: req.method ?? '', host, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: hdr, body: isUp ? '' : raw.toString('utf8'), bytes: raw.length });
      const j = (status: number, data: unknown, code = 'ok', h: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json; charset=UTF-8', ...h }); res.end(JSON.stringify({ data: data ?? {}, error: { code, message: code === 'ok' ? '' : `fake ${code}`, log_id: 'FAKELOG' } })); };
      if (isUp) return upload(raw);
      if (hdr.authorization !== `Bearer ${TT_TOKEN}` || faults.tokenExpired) return j(401, {}, 'access_token_invalid');
      if (faults.rateLimitNext && faults.rateLimitNext > 0) { faults.rateLimitNext--; return j(429, {}, 'rate_limit_exceeded', { 'retry-after': String(faults.retryAfterS ?? 5) }); }
      if (!String(hdr['content-type'] ?? '').startsWith('application/json') && u.pathname !== '/v2/oauth/token/') return j(400, {}, 'invalid_param');
      const body = (): any => { try { return JSON.parse(raw.toString('utf8')); } catch { return null; } };
      if (u.pathname === '/v2/post/publish/creator_info/query/' && req.method === 'POST') {
        if (faults.creatorInfoError) return j(faults.creatorInfoError.status, {}, faults.creatorInfoError.code);
        return j(200, { creator_avatar_url: 'https://p16.example/a.jpg', creator_username: 'brand', creator_nickname: 'Brand', privacy_level_options: faults.privacyOptions, comment_disabled: !!faults.commentDisabled, duet_disabled: false, stitch_disabled: false, max_video_post_duration_sec: faults.maxDurationSec });
      }
      if (u.pathname === '/v2/post/publish/video/init/' && req.method === 'POST') {
        const b = body(); if (!b?.post_info || !b?.source_info) return j(400, {}, 'invalid_param');
        if (faults.initError && (faults.initError.n ?? 1) > 0) { faults.initError.n = (faults.initError.n ?? 1) - 1; return j(faults.initError.status, {}, faults.initError.code); }
        const pi = b.post_info, si = b.source_info;
        if (typeof pi.title !== 'string' || pi.title.length > 2200 || typeof pi.privacy_level !== 'string') return j(400, {}, 'invalid_param');
        if (!(faults.privacyOptions ?? []).includes(pi.privacy_level)) return j(403, {}, 'privacy_level_option_mismatch');
        if (!faults.audited && pi.privacy_level !== 'SELF_ONLY') return j(403, {}, 'unaudited_client_can_only_post_to_private_accounts');
        if (si.source !== 'FILE_UPLOAD' || !Number.isInteger(si.video_size) || !Number.isInteger(si.chunk_size) || !Number.isInteger(si.total_chunk_count)) return j(400, {}, 'invalid_param');
        // chunk rules (§2.4)
        const ok = si.video_size < 5 * 1024 * 1024 ? si.chunk_size === si.video_size && si.total_chunk_count === 1
          : si.chunk_size >= 5 * 1024 * 1024 && si.chunk_size <= 64_000_000 && si.total_chunk_count === Math.floor(si.video_size / si.chunk_size) && si.total_chunk_count >= 1 && si.total_chunk_count <= 1000;
        if (!ok) return j(400, {}, 'invalid_param');
        const id = faults.publishIdStyle === 'plain' ? `v_pub_file_${++seq}` : faults.publishIdStyle === 'colon' ? `v_pub:file~${++seq}` : `v_pub_file~v2-1.${++seq}`;
        posts.set(id, { id, size: si.video_size, chunkSize: si.chunk_size, total: si.total_chunk_count, got: 0, chunks: [], body: b, polls: 0, complete: false, videoId: null });
        const tok = crypto.randomBytes(6).toString('hex'); uploads.set(tok, id);
        if (faults.initTimeoutAfterEffect) return;
        return j(200, { publish_id: id, upload_url: `https://${faults.evilUploadHost ? 'evil.example.com' : UPLOAD_HOST}/video/?upload_id=${seq}&upload_token=${tok}` });
      }
      if (u.pathname === '/v2/post/publish/status/fetch/' && req.method === 'POST') {
        if (faults.statusError) return j(faults.statusError.status, {}, faults.statusError.code);
        const b = body(); const p = posts.get(b?.publish_id); if (!p) return j(400, {}, 'invalid_publish_id');
        if (!p.complete) { const out = j(200, { status: 'PROCESSING_UPLOAD', uploaded_bytes: p.got }); if (held && held.p === p) { p.chunks.push(held.raw); p.got += held.raw.length; p.complete = true; held = null; } return out; }   // late landing: AFTER the answer was produced
        p.polls++;
        if (p.polls < (faults.pollsToComplete ?? 2) && !faults.failReason) return j(200, { status: 'PROCESSING_UPLOAD', uploaded_bytes: p.got });   // FILE_UPLOAD: all bytes received, still processing
        if (faults.failReason) return j(200, { status: 'FAILED', fail_reason: faults.failReason });
        const pub = p.body.post_info.privacy_level === 'PUBLIC_TO_EVERYONE';
        if (pub && !p.videoId) { p.videoId = String(++seq * 1000); listed.push({ id: p.videoId, is_aigc: p.body.post_info.is_aigc === true, share_url: `https://www.tiktok.com/@brand/video/${p.videoId}` }); }
        return j(200, { status: 'PUBLISH_COMPLETE', ...(pub && { publicaly_available_post_id: [Number(p.videoId)] }) });
      }
      if (u.pathname === '/v2/video/list/' && req.method === 'POST') return j(200, { videos: listed, cursor: 0, has_more: false });
      j(404, {}, 'not_found');
    });
    function upload(raw: Buffer) {
      const pid = uploads.get(new URL(req.url ?? '/', 'http://x').searchParams.get('upload_token') ?? ''); const p = pid ? posts.get(pid) : undefined;
      const err = (s: number) => { res.writeHead(s); res.end(); };
      if (!p) return err(404); if (faults.uploadExpired) return err(403);
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers['content-range'] ?? '')); if (!m || Number(m[3]) !== p.size) return err(400);
      const a = Number(m[1]), b = Number(m[2]); if (raw.length !== b - a + 1) return err(400);
      if (faults.chunk5xx && faults.chunk5xx > 0) { faults.chunk5xx--; return err(503); }
      if (a !== p.got) return err(416);
      const idx = p.chunks.length; const last = b + 1 === p.size;
      const expectLen = idx === p.total - 1 ? p.size - idx * p.chunkSize : p.chunkSize;
      if (raw.length !== expectLen || (last && idx !== p.total - 1)) return err(400);
      if (last && faults.finalLandsAfterStatus) { faults.finalLandsAfterStatus = false; held = { p, raw }; return; }   // hang; the bytes land after the next status answer
      if (last && faults.finalBeforeOnce) { faults.finalBeforeOnce = false; return; }   // hang once, nothing stored
      if (last && faults.finalMode === 'timeout_before_effect') return;
      p.chunks.push(raw); p.got += raw.length;
      if (!last) { res.writeHead(206); return void res.end(); }
      p.complete = true;
      if (faults.finalMode === 'timeout_after_effect') return;
      if (faults.finalMode === 'http503_after_effect') return err(503);
      res.writeHead(201); res.end();
    }
  });
  let base = '';
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`; r(); }));
  const transport = (timeoutMs = 3000): Http => ({
    async request(r: HttpRequest): Promise<HttpResponse> {
      const u = new URL(r.url); if (u.protocol !== 'https:' || !['open.tiktokapis.com', UPLOAD_HOST].includes(u.hostname)) throw new Error(`test transport: unexpected host ${u.hostname}`);
      const res = await fetch(`${base}${u.pathname}${u.search}`, { method: r.method, headers: { ...(r.headers ?? {}), 'x-orig-host': u.hostname }, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      return parseResponse(res.status, Object.fromEntries(res.headers.entries()), Buffer.from(await res.arrayBuffer()));
    },
  });
  return { base, faults, log, posts, listed, transport, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeTikTok = Awaited<ReturnType<typeof startFakeTikTok>>;
