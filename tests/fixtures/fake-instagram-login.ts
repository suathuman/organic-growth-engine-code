/**
 * Fake Instagram API with INSTAGRAM LOGIN (graph.instagram.com) over REAL HTTP on loopback. Models the documented contract
 * (docs/research/provider-contracts-iglogin-2026-12-02.md): JSON bodies + `Authorization: Bearer`, standard upload via `video_url` (Meta fetches the URL),
 * async status_code, media_publish {creation_id}, content_publishing_limit, media list + readback. Deliberately STRICT about the points the research marks
 * Facebook-Login-only: `upload_type=resumable`, `caption`/`media_product_type` as read fields and `is_paid_partnership` are rejected (code 100), the media list
 * omits `caption` unless `faults.captionInList`. Fault injection mirrors fake-instagram.ts (error envelopes, accept-then-timeout, quota, token expiry, ...).
 * The fake records the ORIGINAL host so tests assert the adapter only ever talked to graph.instagram.com. Used only by tests.
 */
import http from 'node:http';
import type { GraphHttp, GraphRequest, GraphResponse } from '../../integrations/meta/graph.js';
import type { Seen } from './fake-instagram.js';

export const IGL_TOKEN = 'IGAA-test-token-DO-NOT-LEAK-0123456789';
export interface IglFaults {
  errorNext?: { n: number; status: number; error: Record<string, unknown>; headers?: Record<string, string> };
  routeError?: Record<string, { status: number; error: Record<string, unknown> }>;   // key `${METHOD} ${route}`: 'POST media', 'POST media_publish', 'GET content_publishing_limit'
  publishMode?: 'ok' | 'timeout_after_effect' | 'http500_after_effect' | 'timeout_before_effect';
  pollsToFinish?: number; containerError?: boolean; quotaUsage?: number; quotaTotal?: number; tokenExpired?: boolean;
  aiLabelEcho?: boolean; ownerMismatch?: boolean; ownerOmitted?: boolean; omitFromList?: boolean; captionInList?: boolean;
  configIssue?: string; pagingNext?: string;
}
export interface IglContainer { id: string; caption: string; params: Record<string, unknown>; polls: number; status: 'IN_PROGRESS' | 'FINISHED' | 'ERROR' | 'EXPIRED' | 'PUBLISHED'; fetched: Buffer | null; mediaId: string | null }
export interface IglMedia { id: string; caption: string; timestamp: string; ai: boolean | null; ig: string }

export async function startFakeInstagramLogin(ig = '17841400000000') {
  const containers = new Map<string, IglContainer>(); const medias = new Map<string, IglMedia>();
  /** what the operator's media host serves: URL → bytes (Meta's "cURL" and the adapter's probe both read this) */
  const hosted = new Map<string, Buffer>(); const hostFetches: string[] = [];
  const log: Seen[] = []; const faults: IglFaults = { pollsToFinish: 2, aiLabelEcho: true };
  let seq = 17900000000000;
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks); const u = new URL(req.url ?? '/', 'http://x');
      const host = String(req.headers['x-orig-host'] ?? '');
      log.push({ method: req.method ?? '', host, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])), body: raw.toString('utf8'), bytes: raw.length });
      const json = (code: number, body: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(body)); };
      const err = (status: number, e: Record<string, unknown>, h: Record<string, string> = {}) => json(status, { error: { message: 'fake error', type: 'OAuthException', fbtrace_id: 'FAKE', ...e } }, h);
      const body = (): Record<string, unknown> => { try { return raw.length ? JSON.parse(raw.toString('utf8')) as Record<string, unknown> : {}; } catch { return {}; } };
      if (host !== 'graph.instagram.com') return err(400, { code: 100, message: `unexpected host ${host}` });
      if (String(req.headers.authorization ?? '') !== `Bearer ${IGL_TOKEN}` || faults.tokenExpired) return err(400, { code: 190, message: 'Error validating access token: Session has expired' });
      if (faults.errorNext && faults.errorNext.n > 0) { faults.errorNext.n--; return err(faults.errorNext.status, faults.errorNext.error, faults.errorNext.headers); }
      const parts = u.pathname.split('/').filter(Boolean); const [, a, b] = parts;
      const route = (k: string) => faults.routeError?.[k];
      if (req.method === 'GET' && b === 'content_publishing_limit') {
        const r = route('GET content_publishing_limit'); if (r) return err(r.status, r.error);
        return json(200, { data: [{ quota_usage: faults.quotaUsage ?? 0, config: { quota_total: faults.quotaTotal ?? 50, quota_duration: 86400 } }] });
      }
      if (req.method === 'POST' && b === 'media' && a === ig) {
        const r = route('POST media'); if (r) return err(r.status, r.error);
        const p = body();
        if (p.media_type !== 'REELS') return err(400, { code: 100, error_subcode: 2207023 });
        if ('upload_type' in p || 'is_paid_partnership' in p || 'branded_content_sponsor_ids' in p) return err(400, { code: 100, message: 'param not available for Instagram Login' });
        if (typeof p.video_url !== 'string') return err(400, { code: 100, message: 'video_url required' });
        const id = String(++seq); containers.set(id, { id, caption: String(p.caption ?? ''), params: p, polls: 0, status: 'IN_PROGRESS', fetched: null, mediaId: null });
        return json(200, { id });
      }
      if (req.method === 'POST' && b === 'media_publish' && a === ig) {
        const r = route('POST media_publish'); if (r) return err(r.status, r.error);
        const c = containers.get(String(body().creation_id ?? ''));
        if (!c) return err(400, { code: 24, error_subcode: 2207008 });
        if (c.status === 'PUBLISHED') return err(400, { code: 100, message: 'container already published' });
        if (c.status !== 'FINISHED') return err(400, { code: 9007, error_subcode: 2207027 });
        if (faults.publishMode === 'timeout_before_effect') return;
        const mid = String(++seq); c.status = 'PUBLISHED'; c.mediaId = mid;
        medias.set(mid, { id: mid, caption: c.caption, timestamp: new Date().toISOString().replace('Z', '+0000'), ai: c.params.is_ai_generated === true ? true : null, ig });
        if (faults.publishMode === 'timeout_after_effect') return;
        if (faults.publishMode === 'http500_after_effect') return err(500, { code: 2, is_transient: true });
        return json(200, { id: mid, ...(faults.configIssue && { config_issue: faults.configIssue }) });
      }
      if (req.method === 'GET' && b === 'media' && a === ig) {
        if (faults.omitFromList) return json(200, { data: [] });
        const since = Number(u.searchParams.get('since') ?? 0);
        const rows = [...medias.values()].filter(x => Date.parse(x.timestamp.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) / 1000 >= since)
          .map(x => ({ id: x.id, ...(faults.captionInList && { caption: x.caption }), timestamp: x.timestamp }));
        if (faults.pagingNext && !u.searchParams.has('page2')) return json(200, { data: [], paging: { next: faults.pagingNext } });
        return json(200, { data: rows, paging: { cursors: { before: 'x', after: 'y' } } });
      }
      if (req.method === 'GET' && a && !b) {
        const c = containers.get(a);
        if (c) {
          if (c.status === 'IN_PROGRESS') {
            c.polls++;
            const url = String(c.params.video_url); const bytes = hosted.get(url); if (bytes) hostFetches.push(url);   // Meta "cURLs" the video
            if (faults.containerError || !bytes) c.status = 'ERROR'; else if (c.polls >= (faults.pollsToFinish ?? 2)) { c.status = 'FINISHED'; c.fetched = bytes; }
          }
          return json(200, { id: c.id, status_code: c.status, status: c.status === 'ERROR' ? 'Error: 2207052' : 'ok' });
        }
        const x = medias.get(a); if (!x) return err(400, { code: 100, error_subcode: 33, message: 'Unsupported get request' });
        const fields = String(u.searchParams.get('fields') ?? '').split(',');
        if (fields.includes('caption') || fields.includes('media_product_type')) return err(400, { code: 100, message: 'field is only available for Instagram API with Facebook Login' });
        return json(200, { id: x.id, media_type: 'VIDEO', permalink: `https://www.instagram.com/reel/${x.id}/`, timestamp: x.timestamp, ...(!faults.ownerOmitted && { owner: { id: faults.ownerMismatch ? '99999999999' : x.ig } }),
          username: 'brand', ...(faults.aiLabelEcho && x.ai !== null && { is_ai_generated: x.ai }) });
      }
      err(404, { code: 100, message: `unrouted ${req.method} ${u.pathname}` });
    });
  });
  let base = '';
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`; r(); }));
  /** GraphHttp over real fetch → loopback; ONLY graph.instagram.com is reachable (any other host throws, like the production allowlist). */
  const transport = (timeoutMs = 1500): GraphHttp => ({
    async request(r: GraphRequest): Promise<GraphResponse> {
      const u = new URL(r.url); if (u.protocol !== 'https:' || u.hostname !== 'graph.instagram.com') throw new Error(`test transport: blocked outbound url: ${u.hostname}`);
      const res = await fetch(`${base}${u.pathname}${u.search}`, { method: r.method, headers: { ...(r.headers ?? {}), 'x-orig-host': u.hostname }, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const t = await res.text(); let j: unknown = null; try { j = t ? JSON.parse(t) : null; } catch { j = { _non_json: t.slice(0, 200) }; }
      return { status: res.status, json: j, headers: Object.fromEntries(res.headers.entries()) };
    },
  });
  return { base, faults, log, containers, medias, hosted, hostFetches, transport, ig, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeInstagramLogin = Awaited<ReturnType<typeof startFakeInstagramLogin>>;
