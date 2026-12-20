/**
 * Fake Higgsfield API over REAL HTTP on loopback (contract: provider-contracts §4). `Authorization: Key id:secret`, FastAPI `{detail}` errors,
 * submit → {status:'queued', request_id, status_url, cancel_url}, async lifecycle queued → in_progress → completed|failed|nsfw|canceled across status polls,
 * Idempotency-Key semantics (same key+body → ORIGINAL request_id; same key + different body → 422), per-model schema validation (seedance additionalProperties=false,
 * soul seed 1–1000000), upload-URL flow (PUT with ONLY the issued headers; a Higgsfield Authorization header there is a test failure), 7-day output expiry,
 * estimate endpoint, cancel (202 only while queued, else 400), faults: 429 account_queue_full + Retry-After, 401, 403 balance / disabled key, 423, accept-then-5xx,
 * accept-then-hang, hang-before-create, output gone. Test-only; never presented as the real provider.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import type { Http, HttpRequest, HttpResponse } from '../../integrations/higgsfield/http.js';
import { parseResponse } from '../../integrations/higgsfield/http.js';

export const HF_ID = 'key-id-test-123', HF_SECRET = 'key-secret-DO-NOT-LEAK-456';
export const UP_HOST = 'upload.higgsfield-test.example', CDN_HOST = 'cdn.higgsfield-test.example';
export interface Rec { method: string; host: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: string; bytes: number }
export interface HfFaults {
  rateLimitNext?: number; retryAfterS?: number; useBodyRetryAfter?: boolean; authExpired?: boolean; keyDisabled?: boolean; noBalance?: boolean; modelBlocked?: boolean; modelMissing?: boolean;
  createThen503?: number; createThenHang?: number; hangBeforeCreate?: number; failJobs?: boolean; nsfwJobs?: boolean; pollsToFinish?: number; expiresAt?: string; outputGone?: boolean; cancelTooLate?: boolean;
  usd?: string; estimateError?: boolean;
}
interface Job { id: string; model: string; key: string | null; bodyHash: string; body: any; polls: number; state: string; cancelled: boolean }
const IMAGE_MODELS = new Set(['higgsfield-ai/soul/v2/standard']);
export async function startFakeHiggsfield() {
  const jobs = new Map<string, Job>(); const keys = new Map<string, Job>(); const files = new Map<string, Buffer>(); const uploads = new Map<string, { type: string; headers: Record<string, string> }>();
  const log: Rec[] = []; const faults: HfFaults = { pollsToFinish: 2 }; let base = '';
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks); const u = new URL(req.url ?? '/', 'http://x'); const host = String(req.headers['x-orig-host'] ?? '');
      const hdr = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
      log.push({ method: req.method ?? '', host, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: hdr, body: host === UP_HOST ? '' : raw.toString('utf8'), bytes: raw.length });
      const json = (code: number, body: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'x-correlation-id': 'fake-corr', ...h }); res.end(JSON.stringify(body)); };
      // storage hosts: no API auth
      if (host === UP_HOST) {
        const up = uploads.get(u.pathname.split('/').pop() ?? ''); if (!up) return json(404, { detail: 'no such upload' });
        if (hdr.authorization) return json(400, { detail: 'credentials must not be sent to the storage URL' });
        for (const [k, v] of Object.entries(up.headers)) if (hdr[k.toLowerCase()] !== v) return json(403, { detail: `missing signed header ${k}` });
        files.set(`ref/${u.pathname.split('/').pop()}`, raw); res.writeHead(200); return void res.end();
      }
      if (host === CDN_HOST) {
        if (hdr.authorization) return json(400, { detail: 'credentials must not be sent to the CDN' });
        const f = files.get(u.pathname.slice(1)); if (!f || faults.outputGone) return json(404, { detail: 'gone' });
        res.writeHead(200, { 'content-type': 'application/octet-stream' }); return void res.end(f);
      }
      if (hdr.authorization !== `Key ${HF_ID}:${HF_SECRET}` || faults.authExpired) return json(401, { detail: 'Invalid credentials' });
      if (faults.keyDisabled) return json(403, { detail: 'API key disabled' }, { 'cache-control': 'no-store' });
      if (u.pathname === '/files/generate-upload-url' && req.method === 'POST') {
        const b = JSON.parse(raw.toString('utf8') || '{}'); if (!/^image\/(jpeg|jpg|png|webp|gif)$/.test(b.content_type ?? '')) return json(422, { detail: 'bad content_type' });
        const id = crypto.randomBytes(5).toString('hex'); const headers = { 'content-type': b.content_type, 'x-signed-token': `sig-${id}` }; uploads.set(id, { type: b.content_type, headers });
        return json(200, { public_url: `https://${CDN_HOST}/ref/${id}`, upload_url: `https://${UP_HOST}/put/${id}`, content_type: b.content_type, upload_headers: headers });
      }
      if (u.pathname.startsWith('/estimate/') && req.method === 'POST') { if (faults.estimateError) return json(404, { detail: 'not found' }); return json(200, { usd: faults.usd ?? '0.094' }); }
      let m = /^\/requests\/([0-9a-f-]{36})\/status$/.exec(u.pathname);
      if (m && req.method === 'GET') {
        const j = jobs.get(m[1]!); if (!j) return json(404, { detail: 'not found' });
        if (!['completed', 'failed', 'nsfw', 'canceled'].includes(j.state)) { j.polls++; j.state = j.cancelled ? 'canceled' : j.polls >= (faults.pollsToFinish ?? 2) ? (faults.nsfwJobs ? 'nsfw' : faults.failJobs ? 'failed' : 'completed') : 'in_progress'; }
        const out: Record<string, unknown> = { status: j.state, request_id: j.id, status_url: `https://api.higgsfield.ai/requests/${j.id}/status`, cancel_url: `https://api.higgsfield.ai/requests/${j.id}/cancel`, error: j.state === 'failed' ? 'generation_failed' : null, expires_at: null };
        if (j.state === 'completed') {
          const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), crypto.createHash('sha256').update(j.id).digest()]); files.set(`out/${j.id}`, bytes);
          out.expires_at = faults.expiresAt ?? new Date(Date.now() + 7 * 86400_000).toISOString();
          if (IMAGE_MODELS.has(j.model)) out.images = [{ url: `https://${CDN_HOST}/out/${j.id}` }]; else out.video = { url: `https://${CDN_HOST}/out/${j.id}.mp4` };
          if (!IMAGE_MODELS.has(j.model)) { files.set(`out/${j.id}.mp4`, bytes); }
        }
        return json(200, out);
      }
      m = /^\/requests\/([0-9a-f-]{36})\/cancel$/.exec(u.pathname);
      if (m && req.method === 'POST') {
        const j = jobs.get(m[1]!); if (!j) return json(404, { detail: 'not found' });
        if (faults.cancelTooLate || j.polls > 0 || j.state !== 'queued') return json(400, { detail: 'request already started' });
        j.cancelled = true; j.state = 'canceled'; res.writeHead(202); return void res.end();
      }
      // submit
      const model = u.pathname.slice(1);
      if (req.method === 'POST' && /^[a-z0-9._-]+(\/[a-z0-9._-]+){1,4}$/i.test(model)) {
        if (faults.rateLimitNext && faults.rateLimitNext > 0) { faults.rateLimitNext--; return json(429, { code: 'account_queue_full', retryable: true, limit: 10, ...(faults.useBodyRetryAfter && { retry_after_seconds: faults.retryAfterS ?? 9 }) }, faults.useBodyRetryAfter ? {} : { 'retry-after': String(faults.retryAfterS ?? 5) }); }
        if (faults.noBalance) return json(403, { detail: 'Insufficient balance' });
        if (faults.modelBlocked) return json(423, { detail: 'model temporarily blocked' });
        if (faults.modelMissing || !['higgsfield-ai/soul/v2/standard', 'bytedance/seedance-2.5/reference-to-video', 'wan/v2.6/image-to-video'].includes(model)) return json(404, { detail: 'model not found' });
        let body: any; try { body = JSON.parse(raw.toString('utf8')); } catch { return json(400, { detail: 'invalid json' }); }
        if (typeof body.prompt === 'string' && body.prompt.includes('BAD400')) return json(400, { detail: 'invalid input' });
        const bad = validate(model, body, files); if (bad) return json(422, { detail: bad });
        const key = hdr['idempotency-key'] ?? null; const bodyHash = crypto.createHash('sha256').update(raw.toString('utf8') + u.search).digest('hex');
        if (key) { const prior = keys.get(`${model}|${key}`); if (prior) { if (prior.bodyHash !== bodyHash) return json(422, { detail: 'Idempotency-Key reused with different parameters' }); return json(200, ok(prior)); } }
        if (faults.hangBeforeCreate && faults.hangBeforeCreate > 0) { faults.hangBeforeCreate--; return; }
        const j: Job = { id: crypto.randomUUID(), model, key, bodyHash, body, polls: 0, state: 'queued', cancelled: false }; jobs.set(j.id, j); if (key) keys.set(`${model}|${key}`, j);
        if (faults.createThen503 && faults.createThen503 > 0) { faults.createThen503--; return json(503, { detail: 'admission_control_unavailable' }); }
        if (faults.createThenHang && faults.createThenHang > 0) { faults.createThenHang--; return; }
        return json(200, ok(j));
      }
      json(404, { detail: 'not found' });
    });
  });
  const ok = (j: Job) => ({ status: 'queued', request_id: j.id, status_url: `https://api.higgsfield.ai/requests/${j.id}/status`, cancel_url: `https://api.higgsfield.ai/requests/${j.id}/cancel`, expires_after: 604800 });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`; r(); }));
  const transport = (timeoutMs = 1500): Http => ({
    async request(r: HttpRequest): Promise<HttpResponse> {
      const u = new URL(r.url); if (u.protocol !== 'https:' || !['api.higgsfield.ai', UP_HOST, CDN_HOST].includes(u.hostname)) throw new Error(`test transport: unexpected host ${u.hostname}`);
      const res = await fetch(`${base}${u.pathname}${u.search}`, { method: r.method, headers: { ...(r.headers ?? {}), 'x-orig-host': u.hostname }, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      return parseResponse(res.status, Object.fromEntries(res.headers.entries()), Buffer.from(await res.arrayBuffer()));
    },
  });
  return { base, faults, log, jobs, files, transport, reset: () => { jobs.clear(); keys.clear(); }, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
function validate(model: string, b: any, files: Map<string, Buffer>): string | null {
  if (typeof b.prompt !== 'string' || !b.prompt) return 'prompt required';
  const only = (allowed: string[]) => Object.keys(b).find(k => !allowed.includes(k));
  if (model === 'higgsfield-ai/soul/v2/standard') {
    if (b.aspect_ratio !== undefined && !['9:16', '16:9', '4:3', '3:4', '1:1', '2:3', '3:2'].includes(b.aspect_ratio)) return 'aspect_ratio';
    if ('seed' in b && !(Number.isInteger(b.seed) && b.seed >= 1 && b.seed <= 1_000_000)) return 'seed must be 1-1000000';
    if (b.resolution !== undefined && !['720p', '1080p'].includes(b.resolution)) return 'resolution';
    return null;
  }
  if (model === 'bytedance/seedance-2.5/reference-to-video') {
    const extra = only(['prompt', 'image_urls', 'video_urls', 'audio_urls', 'duration', 'aspect_ratio', 'resolution', 'bitrate_mode', 'generate_audio']); if (extra) return `additionalProperties: ${extra}`;
    if (!Array.isArray(b.image_urls) && !Array.isArray(b.video_urls) && !Array.isArray(b.audio_urls)) return 'at least one reference array required';
    for (const u of b.image_urls ?? []) { if (typeof u !== 'string' || !u.startsWith('https://')) return 'public URLs only'; const id = u.split('/').pop()!; if (!files.has(`ref/${id}`)) return 'reference not uploaded'; }
    if (!Number.isInteger(b.duration) || b.duration < 4 || b.duration > 30) return 'duration 4-30';
    return null;
  }
  return null;
}
export type FakeHiggsfield = Awaited<ReturnType<typeof startFakeHiggsfield>>;
