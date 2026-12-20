/**
 * Realistic fake asynchronous generation provider over REAL HTTP (pre-live §6 simulation): queued → running → succeeded/failed
 * over successive polls, idempotent client references, cost reporting, output files, and fault injection:
 * 429 + Retry-After, 401 expired token, 5xx AFTER the job was created (ambiguous), accept-then-hang (client timeout),
 * job failure, cancellation (in time / too late). Used only by tests — never presented as the real provider.
 */
import http from 'node:http';
import crypto from 'node:crypto';
export interface Faults { rateLimitNext?: number; retryAfterS?: number; authExpired?: boolean; failAfterCreate?: number; hangAfterCreate?: number; failJobs?: boolean; pollsToFinish?: number; cancelTooLate?: boolean }
export async function startFakeGenProvider(token = 'test-token') {
  const jobs = new Map<string, { id: string; clientRef: string; model: string; polls: number; state: string; cancelled: boolean; cost: number; prompt: string }>();
  const files = new Map<string, Buffer>(); const faults: Faults = { pollsToFinish: 2 }; const log: string[] = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); log.push(`${req.method} ${u.pathname}`);
    const json = (code: number, body: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(body)); };
    if (u.pathname.startsWith('/files/')) { const f = files.get(u.pathname.slice(7)); if (!f) return json(404, { error: { code: 'not_found' } }); res.writeHead(200, { 'content-type': 'image/png' }); return void res.end(f); }
    if (req.headers.authorization !== `Bearer ${token}` || faults.authExpired) return json(401, { error: { code: 'token_expired', message: 'expired' } });
    if (faults.rateLimitNext && faults.rateLimitNext > 0) { faults.rateLimitNext--; return json(429, { error: { code: 'rate_limited' } }, { 'retry-after': String(faults.retryAfterS ?? 2) }); }
    if (u.pathname === '/v1/models') return json(200, { models: [
      { id: 'img-fast', kind: 'image', aspect_ratios: ['1:1', '9:16', '4:5'], max_reference_images: 2, seed: true, credits: 2 },
      { id: 'img-pro', kind: 'image', aspect_ratios: ['1:1', '9:16'], max_reference_images: 4, seed: true, credits: 6 },
      { id: 'vid-std', kind: 'video', aspect_ratios: ['9:16', '16:9'], durations: [5, 10], max_reference_images: 1, seed: false, end_frame: true, credits: 40 },
      { id: 'vid-old', kind: 'video', aspect_ratios: ['9:16'], durations: [5], max_reference_images: 1, seed: false, credits: 10, deprecated: true }] });
    if (u.pathname === '/v1/generations' && req.method === 'GET') { const j = [...jobs.values()].find(x => x.clientRef === u.searchParams.get('client_ref')); return json(200, { data: j ? [{ id: j.id }] : [] }); }
    if (u.pathname === '/v1/generations' && req.method === 'POST') {
      let b = ''; req.on('data', d => (b += d)); req.on('end', () => {
        let body: Record<string, unknown>; try { body = JSON.parse(b); } catch { return json(400, { error: { code: 'invalid_json' } }); }
        if (typeof body.prompt !== 'string' || /forbidden-content/.test(body.prompt)) return json(422, { error: { code: 'content_policy' } });
        const existing = [...jobs.values()].find(x => x.clientRef === body.client_ref);
        const j = existing ?? { id: `gen_${crypto.randomBytes(6).toString('hex')}`, clientRef: String(body.client_ref), model: String(body.model), polls: 0, state: 'queued', cancelled: false, cost: body.model === 'vid-std' ? 40 : body.model === 'img-pro' ? 6 : 2, prompt: String(body.prompt) };
        jobs.set(j.id, j);
        if (faults.failAfterCreate && faults.failAfterCreate > 0) { faults.failAfterCreate--; return json(502, { error: { code: 'bad_gateway' } }); }
        if (faults.hangAfterCreate && faults.hangAfterCreate > 0) { faults.hangAfterCreate--; return; }   // never answers
        json(202, { id: j.id, status: j.state });
      }); return;
    }
    const m = /^\/v1\/generations\/([a-z0-9_]+)(\/cancel)?$/.exec(u.pathname);
    if (m) {
      const j = jobs.get(m[1]!); if (!j) return json(404, { error: { code: 'not_found' } });
      if (m[2]) { if (faults.cancelTooLate || j.state === 'succeeded') return json(409, { error: { code: 'already_finished' } }); j.cancelled = true; j.state = 'cancelled'; return json(200, { id: j.id, status: 'cancelled' }); }
      if (!['succeeded', 'failed', 'cancelled'].includes(j.state)) { j.polls++; j.state = j.polls >= (faults.pollsToFinish ?? 2) ? (faults.failJobs ? 'failed' : 'succeeded') : 'running'; }
      if (j.state === 'succeeded' && !files.has(j.id)) files.set(j.id, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), crypto.createHash('sha256').update(j.prompt + j.id).digest()]));
      return json(200, { id: j.id, status: j.state, credits_used: j.state === 'succeeded' ? j.cost : j.state === 'failed' ? 0 : null,
        outputs: j.state === 'succeeded' ? [{ url: `${base}/files/${j.id}`, mime: 'image/png' }] : [], error: j.state === 'failed' ? { code: 'generation_failed' } : null });
    }
    json(404, { error: { code: 'not_found' } });
  });
  let base = '';
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`; r(); }));
  return { base, faults, jobs, log, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
