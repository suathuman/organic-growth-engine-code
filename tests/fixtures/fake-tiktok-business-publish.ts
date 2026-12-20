/**
 * Fake TikTok API for Business video-publish endpoints over REAL HTTP. FIELD NAMES mirror the adapter's assumptions and are UNVERIFIED against TikTok
 * (only the endpoint names + the `share_id` result are documented, research 2026-11-29 [S3]). Proves adapter behaviour (classification, exactly-once,
 * id swap), not TikTok's schema.
 */
import http from 'node:http';
import type { Http, HttpRequest, HttpResponse } from '../../integrations/tiktok/http.js';
import { parseResponse } from '../../integrations/tiktok/http.js';

export const TTP_TOKEN = 'ttb-publish-test-token-DO-NOT-LEAK';
export interface TtpVideo { share_id: string; video_id: string; business_id: string; video_url: string; caption: string; post_info: Record<string, unknown>; polls: number }
export interface TtpFaults { rateLimitNext?: number; unauthorized?: boolean; publishMode?: 'ok' | 'lost_response' | 'http503_after_effect' | 'no_share_id' | 'business_error';
  /** status polls before the video completes */ pollsToFinish?: number; echo?: boolean; privacy?: string | null; statusBusinessId?: string | null; statusFails?: boolean; failVideo?: boolean }
export async function startFakeTikTokBusinessPublish(verifiedHosts: string[]) {
  const videos = new Map<string, TtpVideo>(); const log: Array<{ path: string; body: any; headers: http.IncomingHttpHeaders }> = [];
  const faults: TtpFaults = { publishMode: 'ok', pollsToFinish: 1, echo: true, privacy: 'PUBLIC_TO_EVERYONE' }; let seq = 0;
  const srv = http.createServer((req, res) => {
    const ch: Buffer[] = []; req.on('data', d => ch.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(ch).toString('utf8'); const body = raw ? JSON.parse(raw) : {}; const path = new URL(req.url ?? '/', 'http://x').pathname.replace('/open_api/v1.3', ''); log.push({ path, body, headers: req.headers });
      const json = (code: number, b: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
      if (req.headers['access-token'] !== TTP_TOKEN || faults.unauthorized) return json(401, { code: 40105, message: 'access token invalid' });
      if (faults.rateLimitNext && faults.rateLimitNext > 0) { faults.rateLimitNext--; return json(429, { code: 40100, message: 'rate limited' }, { 'retry-after': '20' }); }
      if (path === '/business/video/publish/') {
        if (faults.publishMode === 'business_error' || !body.video_url || !verifiedHosts.includes(new URL(String(body.video_url)).hostname)) return json(200, { code: 40002, message: 'video_url is not on a verified URL property' });
        const n = ++seq; const v: TtpVideo = { share_id: `share${n}`, video_id: `7${String(n).padStart(18, '0')}`, business_id: String(body.business_id), video_url: body.video_url, caption: body.post_info?.caption, post_info: body.post_info ?? {}, polls: 0 };
        videos.set(v.share_id, v);                                                        // the effect exists from here on
        if (faults.publishMode === 'lost_response') { req.socket.destroy(); return; }
        if (faults.publishMode === 'http503_after_effect') return json(503, { code: 50000, message: 'busy' });
        if (faults.publishMode === 'no_share_id') return json(200, { code: 0, data: {} });
        return json(200, { code: 0, data: { share_id: v.share_id } });
      }
      if (path === '/business/publish/status/') {
        if (faults.statusFails) return json(503, { code: 50000, message: 'busy' });
        const v = videos.get(String(body.share_id)); if (!v) return json(200, { code: 40400, message: 'share not found' });
        v.polls++; const done = v.polls >= (faults.pollsToFinish ?? 1) && !faults.failVideo;
        return json(200, { code: 0, data: { status: faults.failVideo ? 'FAILED' : done ? 'PUBLISH_COMPLETE' : 'PROCESSING_DOWNLOAD', ...(done && { video_id: v.video_id }),
          ...(faults.statusBusinessId !== null && { business_id: faults.statusBusinessId ?? v.business_id }), ...(faults.privacy && { privacy_level: faults.privacy }), ...(faults.echo && { post_info: v.post_info }) } });
      }
      return json(404, { code: 40400, message: 'unknown' });
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const transport = (timeoutMs = 2000): Http => ({ async request(r: HttpRequest): Promise<HttpResponse> { const u = new URL(r.url);
    const res = await fetch(`${base}${u.pathname}${u.search}`, { method: r.method, headers: r.headers ?? {}, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return parseResponse(res.status, Object.fromEntries(res.headers.entries()), Buffer.from(await res.arrayBuffer())); } });
  return { base, faults, videos, log, transport, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeTikTokBusinessPublish = Awaited<ReturnType<typeof startFakeTikTokBusinessPublish>>;
