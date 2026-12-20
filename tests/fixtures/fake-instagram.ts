/**
 * Fake Instagram Graph API (Facebook-Login variant) over REAL HTTP on loopback. Models the documented contract
 * (docs/research/provider-contracts-2026-11-28.md §1): container → rupload → async status_code → media_publish → media/readback,
 * content_publishing_limit, comments, plus fault injection: error envelopes with the §1.5 codes/subcodes, 429/BUC header,
 * token expiry (190), accept-then-timeout and accept-then-5xx on media_publish (the effect HAPPENS, the response is lost),
 * duplicate publish, quota exhaustion. Adapters build the REAL provider URLs; `transport()` maps the provider host to this
 * loopback server (recording the ORIGINAL host so tests can assert the adapter talked to graph.facebook.com / rupload.facebook.com).
 * Used only by tests — never presented as the real provider.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import type { GraphHttp, GraphRequest, GraphResponse } from '../../integrations/meta/graph.js';

export const IG_TOKEN = 'IGQ-test-token-DO-NOT-LEAK-0123456789';
export interface Seen { method: string; host: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: string; bytes: number }
export interface IgFaults {
  /** next N requests (any) answer with an error envelope */
  errorNext?: { n: number; status: number; error: Record<string, unknown>; headers?: Record<string, string> };
  /** per-route error: key = `${METHOD} ${route}` e.g. 'POST media', 'POST rupload', 'POST media_publish' */
  routeError?: Record<string, { status: number; error: Record<string, unknown> }>;
  publishMode?: 'ok' | 'timeout_after_effect' | 'http500_after_effect' | 'timeout_before_effect';
  pollsToFinish?: number; containerError?: boolean; quotaUsage?: number; quotaTotal?: number; tokenExpired?: boolean;
  aiLabelEcho?: boolean; ownerMismatch?: boolean; omitFromList?: boolean;
  /** extra comments to serve (id → record) */
}
export interface FakeContainer { id: string; caption: string; params: Record<string, string>; polls: number; status: 'IN_PROGRESS' | 'FINISHED' | 'ERROR' | 'EXPIRED' | 'PUBLISHED'; bytes: Buffer | null; mediaId: string | null }
export interface FakeMedia { id: string; caption: string; timestamp: string; ai: boolean | null; ig: string }

export async function startFakeInstagram(ig = '17841400000000') {
  const containers = new Map<string, FakeContainer>(); const medias = new Map<string, FakeMedia>();
  const comments = new Map<string, { id: string; text: string; hidden: boolean; parent: string | null; username: string }>();
  const log: Seen[] = []; const faults: IgFaults = { pollsToFinish: 2, aiLabelEcho: true };
  let seq = 17900000000000;
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks); const u = new URL(req.url ?? '/', 'http://x');
      const host = String(req.headers['x-orig-host'] ?? '');
      const hdr = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
      const isBin = host === 'rupload.facebook.com';
      log.push({ method: req.method ?? '', host, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: hdr, body: isBin ? '' : raw.toString('utf8'), bytes: raw.length });
      const json = (code: number, body: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(body)); };
      const err = (status: number, e: Record<string, unknown>, h: Record<string, string> = {}) => json(status, { error: { message: 'fake error', type: 'OAuthException', fbtrace_id: 'FAKE', ...e } }, h);
      const form = (): URLSearchParams => new URLSearchParams(raw.toString('utf8'));
      const auth = String(req.headers.authorization ?? '');
      if (auth !== `OAuth ${IG_TOKEN}` || faults.tokenExpired) return err(400, { code: 190, message: 'Error validating access token: Session has expired' });
      if (faults.errorNext && faults.errorNext.n > 0) { faults.errorNext.n--; return err(faults.errorNext.status, faults.errorNext.error, faults.errorNext.headers); }
      const parts = u.pathname.split('/').filter(Boolean);
      // rupload: /ig-api-upload/<v>/<container>
      if (isBin) {
        const c = containers.get(parts[2] ?? '');
        const re = faults.routeError?.['POST rupload']; if (re) return err(re.status, re.error);
        if (!c) return err(400, { code: 100, error_subcode: 2207008 });
        if (req.headers.offset !== '0' || req.headers.file_size !== String(raw.length)) return json(400, { debug_info: { retriable: false, type: 'ProcessingFailedError', message: 'size mismatch' } });
        c.bytes = raw; return json(200, { success: true, message: 'Upload successful.' });
      }
      const [, a, b] = parts; // [v, a, b]
      const route = (k: string) => faults.routeError?.[k];
      if (req.method === 'GET' && b === 'content_publishing_limit') return json(200, { data: [{ quota_usage: faults.quotaUsage ?? 0, config: { quota_total: faults.quotaTotal ?? 50, quota_duration: 86400 } }] });
      if (req.method === 'POST' && b === 'media' && a === ig) {
        const r = route('POST media'); if (r) return err(r.status, r.error);
        const p = Object.fromEntries(form()); if (p.media_type !== 'REELS') return err(400, { code: 100, error_subcode: 2207023 });
        const id = String(++seq); containers.set(id, { id, caption: p.caption ?? '', params: p, polls: 0, status: 'IN_PROGRESS', bytes: null, mediaId: null });
        return json(200, { id, uri: `https://rupload.facebook.com/ig-api-upload/${parts[0]}/${id}` });
      }
      if (req.method === 'POST' && b === 'media_publish' && a === ig) {
        const r = route('POST media_publish'); if (r) return err(r.status, r.error);
        const c = containers.get(u.searchParams.get('creation_id') ?? '');
        if (!c) return err(400, { code: 24, error_subcode: 2207008 });
        if (c.status === 'PUBLISHED') return err(400, { code: 100, message: 'container already published' }); // duplicate submission (real error code UNVERIFIED — only 'no second media' is asserted)
        if (c.status !== 'FINISHED') return err(400, { code: 9007, error_subcode: 2207027 });
        if (faults.publishMode === 'timeout_before_effect') return; // hang, nothing happened
        const mid = String(++seq); c.status = 'PUBLISHED'; c.mediaId = mid;
        medias.set(mid, { id: mid, caption: c.caption, timestamp: new Date().toISOString().replace('Z', '+0000'), ai: c.params.is_ai_generated === 'true' ? true : null, ig });
        if (faults.publishMode === 'timeout_after_effect') return;   // effect done, response never sent
        if (faults.publishMode === 'http500_after_effect') return err(500, { code: 2, is_transient: true });
        return json(200, { id: mid });
      }
      if (req.method === 'GET' && b === 'media' && a === ig) {
        if (faults.omitFromList) return json(200, { data: [] });
        const since = Number(u.searchParams.get('since') ?? 0);
        return json(200, { data: [...medias.values()].filter(x => Date.parse(x.timestamp.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) / 1000 >= since).map(x => ({ id: x.id, caption: x.caption, timestamp: x.timestamp, permalink: `https://www.instagram.com/reel/${x.id}/` })) });
      }
      if (req.method === 'GET' && a && !b) {
        const c = containers.get(a);
        if (c) {
          if (c.status === 'IN_PROGRESS' && c.bytes) { c.polls++; if (faults.containerError) c.status = 'ERROR'; else if (c.polls >= (faults.pollsToFinish ?? 2)) c.status = 'FINISHED'; }
          return json(200, { id: c.id, status_code: c.status, status: c.status === 'ERROR' ? 'Error: 2207026' : 'ok' });
        }
        const x = medias.get(a); if (!x) return err(400, { code: 100, error_subcode: 33, message: 'Unsupported get request' }, {});
        return json(200, { id: x.id, media_type: 'VIDEO', permalink: `https://www.instagram.com/reel/${x.id}/`, timestamp: x.timestamp, owner: { id: faults.ownerMismatch ? '99999999999' : x.ig },
          username: 'brand', caption: x.caption, ...(faults.aiLabelEcho && x.ai !== null && { is_ai_generated: x.ai }) });
      }
      // comments
      if (req.method === 'GET' && b === 'comments') {
        const after = u.searchParams.get('after'); const all = [...comments.values()].filter(c => c.parent === null);
        const start = after ? Number(after) : 0; const page = all.slice(start, start + 2);
        return json(200, { data: page.map(c => ({ id: c.id, text: c.text, timestamp: '2026-11-28T10:00:00+0000', username: c.username, hidden: c.hidden, like_count: 1 })),
          ...(start + 2 < all.length && { paging: { next: `https://graph.facebook.com/${parts[0]}/${a}/comments?after=${start + 2}&limit=2` } }) });
      }
      if (req.method === 'POST' && b === 'replies' && a) {
        const p = comments.get(a); if (!p) return err(400, { code: 100 }); if (p.hidden) return err(400, { code: 100, message: 'hidden comments cannot be replied to' });
        const id = String(++seq); comments.set(id, { id, text: form().get('message') ?? '', hidden: false, parent: a, username: 'brand' }); return json(200, { id });
      }
      if (req.method === 'POST' && a && !b && u.searchParams.has('hide')) { const c = comments.get(a); if (!c) return err(400, { code: 100 }); c.hidden = u.searchParams.get('hide') === 'true'; return json(200, { success: true }); }
      err(404, { code: 100, message: `unrouted ${req.method} ${u.pathname}` });
    });
  });
  let base = '';
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`; r(); }));
  const seedComment = (text: string, hidden = false, parent: string | null = null) => { const id = String(++seq); comments.set(id, { id, text, hidden, parent, username: 'someone' }); return id; };
  /** GraphHttp over real fetch → loopback, mapping the provider hostname; paging.next URLs flow back through the same mapping. */
  const transport = (timeoutMs = 1500): GraphHttp => ({
    async request(r: GraphRequest): Promise<GraphResponse> {
      const u = new URL(r.url); if (u.protocol !== 'https:' || !['graph.facebook.com', 'rupload.facebook.com'].includes(u.hostname)) throw new Error(`test transport: unexpected host ${u.hostname}`);
      const res = await fetch(`${base}${u.pathname}${u.search}`, { method: r.method, headers: { ...(r.headers ?? {}), 'x-orig-host': u.hostname }, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const t = await res.text(); let j: unknown = null; try { j = t ? JSON.parse(t) : null; } catch { j = { _non_json: t.slice(0, 200) }; }
      return { status: res.status, json: j, headers: Object.fromEntries(res.headers.entries()) };
    },
  });
  return { base, faults, log, containers, medias, comments, seedComment, transport, ig, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeInstagram = Awaited<ReturnType<typeof startFakeInstagram>>;
export const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
