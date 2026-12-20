/**
 * Fake YouTube Data API v3 + resumable upload service over REAL HTTP on loopback (contract: provider-contracts §3). Models:
 * session start (200 + Location), contiguous Content-Range chunks (308 + Range / 201 + resource), the `bytes *\/TOTAL` status probe
 * (308 / completed session answers 200 with the ORIGINAL resource), asynchronous processing visible through videos.list, channels.list,
 * commentThreads, comments, setModerationStatus (204). Faults: connection dropped mid-chunk (resumable interruption), 503 before a chunk,
 * final chunk accepted-then-timeout / accepted-then-503 (the video EXISTS), session expiry (404), quotaExceeded, uploadLimitExceeded, token expiry.
 * Test-only; never presented as the real provider.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import type { Http, HttpRequest, HttpResponse } from '../../integrations/youtube/http.js';
import { parseResponse } from '../../integrations/youtube/http.js';

export const YT_TOKEN = 'ya29.test-token-DO-NOT-LEAK-abcdef0123456789';
export const CHANNEL_ID = 'UC' + 'a1B2c3D4e5F6g7H8i9J0kL'; // 24 chars
export interface Rec { method: string; host: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: string; bytes: number; range?: string }
export interface YtFaults {
  startError?: { status: number; reason: string; n?: number; headers?: Record<string, string> };
  probeRetryAfterS?: number; finalLandsAfterProbe?: boolean; lateLandResend400?: boolean;
  tokenExpired?: boolean;
  dropAtByte?: number;                    // once: consume the stream up to this absolute byte offset, then kill the socket
  chunk503?: number;                      // next N chunk PUTs answer 503 without consuming
  finalMode?: 'ok' | 'timeout_after_effect' | 'http503_after_effect' | 'timeout_before_effect';
  probeStatus?: number;                   // force the status probe to answer this status
  sessionExpired?: boolean;               // every PUT on a session → 404
  processingPolls?: number;               // videos.list answers `uploaded/processing` this many times first
  foreignChannel?: boolean; omitChannelId?: boolean; noContainsSynthetic?: boolean;
  locationHost?: string;                  // evil Location host (SSRF test)
}
let heldFinal: { s: Session; raw: Buffer } | null = null;
interface Session { id: string; total: number; chunks: Buffer[]; got: number; body: any; params: Record<string, string>; videoId: string | null }
export async function startFakeYouTube() {
  const sessions = new Map<string, Session>(); const videos = new Map<string, any>(); const comments = new Map<string, any>();
  const log: Rec[] = []; const faults: YtFaults = {}; const chunkSizes: number[] = []; let seq = 0, listCalls = 0;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); const host = String(req.headers['x-orig-host'] ?? '');
    const hdr = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    const isUpload = u.pathname.startsWith('/upload/') && u.searchParams.has('upload_id');
    const json = (code: number, body: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=UTF-8', ...h }); res.end(JSON.stringify(body)); };
    const gerr = (status: number, reason: string, message = reason, h: Record<string, string> = {}) => json(status, { error: { code: status, message, errors: [{ domain: 'youtube.video', reason, message }] } }, h);
    const chunks: Buffer[] = []; let dropped = false;
    const start = isUpload ? Number(/^bytes (\d+)-/.exec(String(req.headers['content-range'] ?? ''))?.[1] ?? NaN) : NaN;
    req.on('data', d => {
      if (dropped) return; chunks.push(d);
      if (faults.dropAtByte !== undefined && isUpload && Number.isFinite(start)) {
        const have = chunks.reduce((n, c) => n + c.length, 0);
        if (start + have >= faults.dropAtByte) { const keep = faults.dropAtByte - start; const all = Buffer.concat(chunks).subarray(0, Math.max(0, keep)); const s = sessions.get(u.searchParams.get('upload_id') ?? '');
          if (s && start === s.got && all.length) { s.chunks.push(all); s.got += all.length; }
          faults.dropAtByte = undefined; dropped = true;
          log.push({ method: req.method ?? '', host, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: hdr, body: '', bytes: all.length, range: String(req.headers['content-range'] ?? '') }); req.socket.destroy(); }
      }
    });
    req.on('end', () => {
      if (dropped) return;
      const raw = Buffer.concat(chunks);
      log.push({ method: req.method ?? '', host, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: hdr, body: isUpload ? '' : raw.toString('utf8'), bytes: raw.length, ...(req.headers['content-range'] && { range: String(req.headers['content-range']) }) });
      const authed = hdr.authorization === `Bearer ${YT_TOKEN}` && !faults.tokenExpired;
      if (isUpload) return upload(raw);
      if (!authed) return gerr(401, 'authorizationRequired', 'Invalid Credentials');
      const p = u.pathname;
      if (req.method === 'POST' && p === '/upload/youtube/v3/videos' && u.searchParams.get('uploadType') === 'resumable') {
        if (faults.startError && (faults.startError.n ?? 1) > 0) { faults.startError.n = (faults.startError.n ?? 1) - 1; return gerr(faults.startError.status, faults.startError.reason, faults.startError.reason, faults.startError.headers); }
        let body: any; try { body = JSON.parse(raw.toString('utf8')); } catch { return gerr(400, 'invalidVideoMetadata'); }
        const total = Number(req.headers['x-upload-content-length']); if (!Number.isFinite(total) || total <= 0) return gerr(400, 'mediaBodyRequired');
        const id = `up${++seq}${crypto.randomBytes(4).toString('hex')}`; sessions.set(id, { id, total, chunks: [], got: 0, body, params: Object.fromEntries(u.searchParams), videoId: null });
        res.writeHead(200, { location: `https://${faults.locationHost ?? 'www.googleapis.com'}/upload/youtube/v3/videos?uploadType=resumable&upload_id=${id}`, 'content-length': '0' }); return void res.end();
      }
      if (req.method === 'GET' && p === '/youtube/v3/channels') return json(200, { items: [{ id: CHANNEL_ID, snippet: { title: 'Brand' }, contentDetails: { relatedPlaylists: { uploads: 'UU' + CHANNEL_ID.slice(2) } } }] });
      if (req.method === 'GET' && p === '/youtube/v3/videos') {
        const v = videos.get(u.searchParams.get('id') ?? ''); listCalls++;
        if (!v) return json(200, { items: [] });
        const processing = listCalls <= (faults.processingPolls ?? 0);
        return json(200, { items: [{ id: v.id, snippet: { title: v.snippet.title, ...(faults.omitChannelId ? {} : { channelId: faults.foreignChannel ? 'UCzzzzzzzzzzzzzzzzzzzzzz' : CHANNEL_ID }) },
          status: { uploadStatus: processing ? 'uploaded' : 'processed', privacyStatus: v.status.privacyStatus, selfDeclaredMadeForKids: v.status.selfDeclaredMadeForKids, ...(!faults.noContainsSynthetic && { containsSyntheticMedia: v.status.containsSyntheticMedia }) },
          processingDetails: { processingStatus: processing ? 'processing' : 'succeeded' }, ...(v.paidProductPlacementDetails && { paidProductPlacementDetails: v.paidProductPlacementDetails }) }] });
      }
      if (req.method === 'GET' && p === '/youtube/v3/commentThreads') {
        if (u.searchParams.get('videoId') === 'disabled0001') return gerr(403, 'commentsDisabled');
        const all = [...comments.values()].filter(c => !c.parentId); const tok = Number(u.searchParams.get('pageToken') ?? 0);
        const page = all.slice(tok, tok + 2);
        return json(200, { items: page.map(c => ({ id: c.id, snippet: { videoId: c.videoId, topLevelComment: { snippet: { textDisplay: c.text, authorDisplayName: 'fan', publishedAt: '2026-11-28T10:00:00Z' } } } })), ...(tok + 2 < all.length && { nextPageToken: String(tok + 2) }) });
      }
      if (req.method === 'POST' && p === '/youtube/v3/commentThreads') { const b = JSON.parse(raw.toString('utf8')); const id = `Ugw${++seq}`; comments.set(id, { id, videoId: b.snippet.videoId, text: b.snippet.topLevelComment.snippet.textOriginal, parentId: null }); return json(200, { id }); }
      if (req.method === 'POST' && p === '/youtube/v3/comments') { const b = JSON.parse(raw.toString('utf8')); if (!comments.has(b.snippet.parentId)) return gerr(404, 'commentNotFound'); const id = `Ugr${++seq}`; comments.set(id, { id, text: b.snippet.textOriginal, parentId: b.snippet.parentId }); return json(200, { id }); }
      if (req.method === 'POST' && p === '/youtube/v3/comments/setModerationStatus') {
        if (!u.searchParams.get('id') || !['heldForReview', 'published', 'rejected'].includes(u.searchParams.get('moderationStatus') ?? '')) return gerr(400, 'invalidValue');
        for (const id of u.searchParams.get('id')!.split(',')) { const c = comments.get(id); if (c) c.moderation = u.searchParams.get('moderationStatus'); }
        res.writeHead(204); return void res.end();
      }
      gerr(404, 'notFound', `unrouted ${req.method} ${p}`);
    });
    function upload(raw: Buffer) {
      const s = sessions.get(u.searchParams.get('upload_id') ?? '');
      if (faults.sessionExpired || !s) return gerr(404, 'notFound');
      const cr = String(req.headers['content-range'] ?? '');
      const probe = /^bytes \*\/(\d+)$/.exec(cr);
      const rangeHdr = () => (s.got > 0 ? { range: `bytes=0-${s.got - 1}` } : {});
      if (probe) {
        if (faults.probeStatus) return gerr(faults.probeStatus, 'backendError');
        if (s.videoId) return json(200, videos.get(s.videoId));
        res.writeHead(308, { ...rangeHdr(), ...(faults.probeRetryAfterS ? { 'retry-after': String(faults.probeRetryAfterS) } : {}), 'content-length': '0' }); res.end();
        if (heldFinal && heldFinal.s === s) { const h = heldFinal; heldFinal = null; h.s.chunks.push(h.raw); h.s.got += h.raw.length; finish(h.s); }   // the original final chunk lands AFTER the probe answer
        return;
      }
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr); if (!m || Number(m[3]) !== s.total) return gerr(400, 'invalidFilename', 'bad content-range');
      const [a, b] = [Number(m[1]), Number(m[2])];
      if (s.videoId) return faults.lateLandResend400 ? gerr(400, 'invalidFilename', 'upload already complete') : json(200, videos.get(s.videoId));   // duplicate final PUT on a completed session → the original resource, no second video
      if (faults.chunk503 && faults.chunk503 > 0) { faults.chunk503--; return gerr(503, 'backendError'); }
      if (raw.length !== b - a + 1) return gerr(400, 'invalidFilename', 'length mismatch');
      const last = b + 1 === s.total; if (!last && raw.length % (256 * 1024) !== 0) return gerr(400, 'invalidFilename', 'chunk not multiple of 256KiB');
      chunkSizes.push(raw.length);
      if (a !== s.got) return void (res.writeHead(308, { ...rangeHdr(), 'content-length': '0' }), res.end());
      s.chunks.push(raw); s.got += raw.length;
      if (!last) return void (res.writeHead(308, { ...rangeHdr(), 'content-length': '0' }), res.end());
      if (faults.finalMode === 'timeout_before_effect') return;
      if (faults.finalLandsAfterProbe) { faults.finalLandsAfterProbe = false; heldFinal = { s, raw }; s.chunks.pop(); s.got -= raw.length; return; }
      finish(s);
      if (faults.finalMode === 'timeout_after_effect') return;
      if (faults.finalMode === 'http503_after_effect') return gerr(503, 'backendError');
      res.writeHead(201, { 'content-type': 'application/json; charset=UTF-8' }); res.end(JSON.stringify(videos.get(s.videoId!)));
    }
    function finish(s: Session) {
      const id = `vid${++seq}${crypto.randomBytes(3).toString('hex')}`; s.videoId = id;
      videos.set(id, { kind: 'youtube#video', id, snippet: { ...s.body.snippet, channelId: CHANNEL_ID }, status: { uploadStatus: 'uploaded', ...s.body.status }, ...(s.body.paidProductPlacementDetails && { paidProductPlacementDetails: s.body.paidProductPlacementDetails }), bytes: Buffer.concat(s.chunks).length });
    }
  });
  let base = '';
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`; r(); }));
  const transport = (timeoutMs = 1500): Http => ({
    async request(r: HttpRequest): Promise<HttpResponse> {
      const u = new URL(r.url); if (u.protocol !== 'https:' || u.hostname !== 'www.googleapis.com') throw new Error(`test transport: unexpected host ${u.hostname}`);
      const res = await fetch(`${base}${u.pathname}${u.search}`, { method: r.method, headers: { ...(r.headers ?? {}), 'x-orig-host': u.hostname }, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      return parseResponse(res.status, Object.fromEntries(res.headers.entries()), Buffer.from(await res.arrayBuffer()));
    },
  });
  return { base, faults, log, sessions, videos, comments, chunkSizes, transport, seedComment: (text: string, videoId = 'vid-seed-001') => { const id = `Ugs${++seq}`; comments.set(id, { id, videoId, text, parentId: null }); return id; },
    close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeYouTube = Awaited<ReturnType<typeof startFakeYouTube>>;
