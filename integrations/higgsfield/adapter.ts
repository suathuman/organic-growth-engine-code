/**
 * Higgsfield GenerationAdapter (provider 'higgsfield'). Contract: docs/research/provider-contracts-2026-11-28.md §4 (docs.higgsfield.ai, fetched 2026-11-28).
 *   base https://api.higgsfield.ai · `Authorization: Key <id>:<secret>` · submit = POST /<endpoint-id> (+ optional ?hf_webhook=) with `Idempotency-Key` = our clientRef
 *   status = GET /requests/{id}/status · cancel = POST /requests/{id}/cancel (202 only while queued, 400 once started) · cost = POST /estimate/{model} → {usd}
 *   reference images = POST /files/generate-upload-url → PUT upload_url with ONLY upload_headers (no Higgsfield credentials) → public_url.
 * EFFECT BOUNDARY: the submit POST. Everything before it (reference uploads) is not_sent; 2xx → accepted; 429/401/403/423 → not_sent; 400/404/422 → rejected;
 *   5xx / timeout / network → THROW (ambiguous → UNKNOWN_REMOTE).
 * Ambiguity: there is NO lookup by client reference. `findByClientRef` therefore answers 'unknown' by default. The ONLY documented safe resolution is an
 *   idempotent REPLAY (same key + same endpoint + same body ⇒ the original request_id, no new charge); a replay also CREATES the job if it never existed, and
 *   key retention is UNVERIFIED — so it is opt-in (`replay`), uses the byte-identical stored body (re-uploading references would change URLs ⇒ 422), and only inside
 *   `replay.windowMs`. It never answers `null` ("provably none").
 * Cost: `costMinor` is synchronous but the estimate endpoint is async → estimates are primed (`primeEstimates`) into a cache; a model/request with no estimate has an
 *   unroutable cost (Number.MAX_SAFE_INTEGER). UNVERIFIED: the `/estimate/{model}` path form for multi-segment ids (every documented id has ≥2 segments) and the body.
 *   Status responses carry NO cost → RemoteStatus.costMinor is never invented (the orchestrator settles with the reserved estimate; failed/nsfw/cancelled settle 0).
 * Retention: outputs expire 7 days after finish (`expires_at`). An expired/gone output is a typed OutputExpiredError — NOT a failed job (a paid job must not be released).
 * UNVERIFIED (options, no defaults): upload hosts, output CDN hosts; output mime (status carries none → derived from the URL extension, else the slot kind).
 */
import type { GenerationAdapter, GenerationRequest, ModelCapability, RemoteStatus, SubmitResult } from '../../engines/production/generation.js';
import { MODEL_TABLE, rowFor, type ModelRow } from './models.js';
import type { Http, HttpResponse } from './http.js';

export const HF_BASE = 'https://api.higgsfield.ai';
export class OutputExpiredError extends Error { constructor(msg = 'output_expired_or_gone') { super(msg); this.name = 'OutputExpiredError'; } }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[\x21-\x7e]{1,255}$/;
const MODEL = /^[a-z0-9._-]+(\/[a-z0-9._-]+){1,4}$/i;

export interface SubmissionStore { put(clientRef: string, s: { model: string; query: string; body: string; at: number }): void | Promise<void>; get(clientRef: string): { model: string; query: string; body: string; at: number } | null | Promise<{ model: string; query: string; body: string; at: number } | null> }
export const memorySubmissions = (): SubmissionStore => { const m = new Map<string, { model: string; query: string; body: string; at: number }>(); return { put: (k, s) => { m.set(k, s); }, get: k => m.get(k) ?? null }; };

export interface HiggsfieldOptions {
  credentials: () => Promise<{ keyId: string; keySecret: string }>;
  /** Hosts a provider-returned upload_url / public_url may use (UNVERIFIED — not named in the contract). Empty ⇒ reference images are refused. */
  uploadHosts?: string[];
  /** Hosts output URLs may be downloaded from (UNVERIFIED — not named in the contract). Empty ⇒ every download is blocked. */
  outputHosts: string[];
  /** https URL for `hf_webhook` (optional). */
  webhookUrl?: string;
  /** Opt-in idempotent replay resolution for findByClientRef (see header). */
  replay?: { windowMs: number };
  submissions?: SubmissionStore; now?: () => number;
  /** Use POST /estimate/{model} for prices. UNVERIFIED path form for multi-segment endpoint ids (contract §4 UNVERIFIED) — default true; false ⇒ estimate() refuses
   *  and prices must be supplied with setEstimate(). */
  useEstimateEndpoint?: boolean;
  /** Reference URL placed in image_urls when ESTIMATING (no upload is made for an estimate). Whether the estimate endpoint accepts it is UNVERIFIED. */
  estimatePlaceholderUrl?: string;
}
const ct = (b: Buffer): string | null => b.length > 12 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png' : b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg'
  : b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : b.subarray(0, 3).toString('latin1') === 'GIF' ? 'image/gif' : null;
const mimeOf = (url: string, slot: 'image' | 'video' | 'audio'): string => {
  const e = /\.([a-z0-9]{2,4})(?:$|\?)/i.exec(new URL(url).pathname + '?')?.[1]?.toLowerCase();
  return ({ mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', wav: 'audio/wav' } as Record<string, string>)[e ?? ''] ?? (slot === 'video' ? 'video/mp4' : slot === 'audio' ? 'audio/wav' : 'image/png'); // UNVERIFIED fallback
};
const rej = (code: string): SubmitResult => ({ kind: 'rejected', code });
const ns = (code: string, retryable: boolean, retryAfterMs?: number): SubmitResult => ({ kind: 'not_sent', code, retryable, ...(retryAfterMs !== undefined && { retryAfterMs }) });

export class HiggsfieldAdapter implements GenerationAdapter {
  readonly provider = 'higgsfield';
  private estimates = new Map<string, number>(); private expiry = new Map<string, number>(); private subs: SubmissionStore; private now: () => number;
  constructor(private http: Http, private o: HiggsfieldOptions) { this.subs = o.submissions ?? memorySubmissions(); this.now = o.now ?? Date.now; }

  private async auth() { const c = await this.o.credentials(); return { authorization: `Key ${c.keyId}:${c.keySecret}` }; }
  private call(method: 'GET' | 'POST' | 'DELETE', path: string, o: { json?: unknown; raw?: string; headers?: Record<string, string>; auth?: { authorization: string } } = {}): Promise<HttpResponse> {
    return (o.auth ? Promise.resolve(o.auth) : this.auth()).then(a => this.http.request({ method, url: `${HF_BASE}${path}`, headers: { ...a, ...(o.json !== undefined || o.raw !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.headers ?? {}) },
      ...(o.raw !== undefined ? { body: o.raw } : o.json !== undefined ? { body: JSON.stringify(o.json) } : {}) }));
  }

  // ---- capabilities / cost ---------------------------------------------------------------------------------------------------------------
  async capabilities(): Promise<ModelCapability[]> {
    return MODEL_TABLE.map(r => ({ provider: 'higgsfield', model: r.model, kind: r.kind, aspectRatios: r.aspectRatios, ...(r.durationsS && { durationsS: r.durationsS }), maxReferenceImages: r.maxReferenceImages,
      supportsSeed: r.supportsSeed, supportsEndFrame: false, measuredQuality: null, currency: 'USD', status: r.status, costMinor: (q: GenerationRequest) => this.estimates.get(this.priceKey(r.model, q)) ?? Number.MAX_SAFE_INTEGER }));
  }
  private priceKey(model: string, r: GenerationRequest) { return JSON.stringify([model, r.kind, r.aspectRatio, r.durationS ?? null, r.referenceSha256?.length ?? 0, Object.entries(r.extra ?? {}).sort(([a], [b]) => a.localeCompare(b))]); }
  /** POST /estimate/{model} (UNVERIFIED path form + body) → {usd:"0.094"} → minor units (USD cents, rounded UP). Cached for costMinor(). */
  async estimate(model: string, r: GenerationRequest): Promise<number> {
    const row = rowFor(model); if (!row || !MODEL.test(model)) throw new Error('unknown model');
    if (this.o.useEstimateEndpoint === false) throw new Error('estimate endpoint disabled (UNVERIFIED path form); use setEstimate()');
    const built = this.build(row, r, (r.referenceSha256 ?? []).map((_, i) => `${this.o.estimatePlaceholderUrl ?? 'https://placeholder.invalid/ref.png'}?i=${i}`)); if ('code' in built) throw new Error(`cannot estimate: ${built.code}`);
    const res = await this.call('POST', `/estimate/${model.split('/').map(encodeURIComponent).join('/')}`, { json: built.body });
    const usd = (res.json as { usd?: unknown } | null)?.usd;
    if (res.status !== 200 || (typeof usd !== 'string' && typeof usd !== 'number') || !Number.isFinite(Number(usd)) || Number(usd) < 0) throw new Error(`estimate: HTTP ${res.status} without a usable usd`);
    const minor = Math.max(0, Math.ceil(Number(usd) * 100 - 1e-9)); this.estimates.set(this.priceKey(model, r), minor); return minor;
  }
  /** Manual price (minor units) for a model/request class when the estimate endpoint is not used. */
  setEstimate(model: string, r: GenerationRequest, minor: number) { if (!rowFor(model) || !Number.isSafeInteger(minor) || minor < 0) throw new Error('invalid estimate'); this.estimates.set(this.priceKey(model, r), minor); }
  async primeEstimates(items: { model: string; request: GenerationRequest }[]) { for (const i of items) await this.estimate(i.model, i.request); }

  // ---- request mapping --------------------------------------------------------------------------------------------------------------------
  private build(row: ModelRow, r: GenerationRequest, urls: string[]): { body: Record<string, unknown> } | { code: string } {
    if (row.status !== 'available') return { code: 'model_not_verified' };
    for (const k of Object.keys(r.extra ?? {})) if (!row.extraKeys.includes(k)) return { code: `unsupported_extra:${k}` };
    if (r.negativePrompt) return { code: 'negative_prompt_unsupported' };
    if (r.endFrameSha256) return { code: 'end_frame_unsupported' };
    if (r.seed !== undefined) { if (!row.supportsSeed || !row.seedRange || r.seed < row.seedRange[0] || r.seed > row.seedRange[1]) return { code: 'seed_unsupported_or_out_of_range' }; }
    const ex = { ...(r.extra ?? {}) };
    if (row.model === 'higgsfield-ai/soul/v2/standard') return { body: { prompt: r.prompt, aspect_ratio: r.aspectRatio, ...(r.seed !== undefined && { seed: r.seed }), ...ex } };
    if (row.model === 'bytedance/seedance-2.5/reference-to-video') {
      if (!urls.length) return { code: 'reference_required' };            // schema: at least one reference array
      return { body: { prompt: r.prompt, image_urls: urls, duration: r.durationS, aspect_ratio: r.aspectRatio, ...ex } };
    }
    return { code: 'model_unmapped' };
  }

  // ---- submit (THE effect) ---------------------------------------------------------------------------------------------------------------
  async submit(model: string, r: GenerationRequest, refs: Record<string, Buffer>, clientRef: string): Promise<SubmitResult> {
    const row = rowFor(model); if (!row || !MODEL.test(model)) return rej('model_unknown');
    if (!KEY.test(clientRef)) return rej('idempotency_key_invalid');
    const pre = this.build(row, r, (r.referenceSha256 ?? []).map(() => 'x')); if ('code' in pre) return rej(pre.code);
    // 1. reference uploads (not the effect): failures here are provably pre-effect
    const urls: string[] = [];
    for (const sha of r.referenceSha256 ?? []) {
      const bytes = refs[sha]; const type = bytes ? ct(bytes) : null; if (!bytes || !type) return rej('reference_type_unsupported');
      if (!(this.o.uploadHosts ?? []).length) return ns('upload_hosts_not_configured', false);
      try {
        const g = await this.call('POST', '/files/generate-upload-url', { json: { content_type: type } });
        const j = g.json as { public_url?: string; upload_url?: string; upload_headers?: Record<string, string> } | null;
        if (g.status === 429) return ns('rate_limited', true, this.retryAfter(g)); if (g.status === 401 || g.status === 403) return ns('auth', false);
        if (g.status !== 200 || !j?.public_url || !j.upload_url || !this.hostOk(j.upload_url) || !this.hostOk(j.public_url)) return ns('upload_url_unusable', true);
        const put = await this.http.request({ method: 'PUT', url: j.upload_url, headers: { ...(j.upload_headers ?? {}) }, body: bytes });   // NO Higgsfield credentials on the storage PUT
        if (put.status < 200 || put.status >= 300) return ns(`upload_failed:${put.status}`, true);
        urls.push(j.public_url);
      } catch { return ns('upload_network', true); }
    }
    const built = this.build(row, r, urls); if ('code' in built) return rej(built.code);
    if (this.o.webhookUrl && !/^https:\/\//.test(this.o.webhookUrl)) return ns('webhook_must_be_https', false);
    const query = this.o.webhookUrl ? `?hf_webhook=${encodeURIComponent(this.o.webhookUrl)}` : '';
    const raw = JSON.stringify(built.body);
    await this.subs.put(clientRef, { model, query, body: raw, at: this.now() });                    // byte-identical body kept for an idempotent replay
    // 2. the effect. Credentials are resolved BEFORE it (a failure there provably sent nothing); a later throw (timeout/network) is ambiguous by design.
    let auth: { authorization: string }; try { auth = await this.auth(); } catch { return ns('credentials_unavailable', false); }
    let res: HttpResponse;
    try { res = await this.call('POST', `/${model}${query}`, { raw, auth, headers: { 'idempotency-key': clientRef } }); }
    catch (e) { if (String((e as Error).message).startsWith('blocked outbound url')) return ns('blocked_url', false); throw e; }
    return this.classifySubmit(res);
  }
  private classifySubmit(res: HttpResponse): SubmitResult {
    const s = res.status; const j = res.json as { request_id?: unknown; code?: unknown; retry_after_seconds?: unknown } | null;
    if (s >= 200 && s < 300) { const id = j?.request_id; if (typeof id === 'string' && UUID.test(id)) return { kind: 'accepted', remoteId: id }; throw new Error('2xx without a request_id (ambiguous)'); }
    if (s === 429) return ns(typeof j?.code === 'string' ? `rate_limited:${j.code}` : 'rate_limited', true, this.retryAfter(res));
    if (s === 401) return ns('auth', false);
    if (s === 403) return ns((res.headers['cache-control'] ?? '').includes('no-store') ? 'key_disabled_or_expired' : 'insufficient_balance', false);   // contract: 403 = insufficient balance; disabled key = 403 + no-store
    if (s === 423) return ns('model_temporarily_blocked', true, 300_000);
    if (s === 400) return rej('invalid_input'); if (s === 422) return rej('validation_or_idempotency_conflict'); if (s === 404) return rej('model_not_found_or_no_access');
    throw new Error(`ambiguous HTTP ${s}`);                                                          // 500 / 503 / anything else
  }
  private retryAfter(res: HttpResponse): number {
    const h = res.headers['retry-after']; if (h && /^\d+$/.test(h)) return Math.min(3600, Number(h)) * 1000;
    const b = (res.json as { retry_after_seconds?: unknown } | null)?.retry_after_seconds; return typeof b === 'number' && b >= 0 ? Math.min(3600, b) * 1000 : 30_000;
  }
  private hostOk(u: string): boolean { try { const x = new URL(u); return x.protocol === 'https:' && x.username === '' && (this.o.uploadHosts ?? []).some(h => x.hostname === h || x.hostname.endsWith(`.${h}`)); } catch { return false; } }

  // ---- status / cancel / reconcile / download ------------------------------------------------------------------------------------------
  async status(remoteId: string): Promise<RemoteStatus> {
    if (!UUID.test(remoteId)) return { state: 'not_found' };
    const res = await this.call('GET', `/requests/${remoteId}/status`);
    if (res.status === 404) return { state: 'not_found' };
    if (res.status !== 200) throw new Error(`status: HTTP ${res.status}`);
    const j = res.json as { status?: string; error?: string | null; images?: { url?: string }[]; video?: { url?: string } | null; audio?: { url?: string } | null; audios?: { url?: string }[]; expires_at?: string | null } | null;
    switch (j?.status) {
      case 'queued': return { state: 'queued' };
      case 'in_progress': return { state: 'running' };
      case 'failed': return { state: 'failed', error: String(j.error ?? 'failed').slice(0, 200) };
      case 'nsfw': return { state: 'failed', error: 'nsfw' };          // moderated → refunded (contract §4.6); no cost reported
      case 'canceled': return { state: 'cancelled' };
      case 'completed': {
        const exp = j.expires_at ? Date.parse(j.expires_at) : null;
        if (exp !== null && Number.isFinite(exp) && exp <= this.now()) throw new OutputExpiredError('completed but outputs already expired (expires_at passed)');
        const outs: { url: string; mime: string }[] = [];
        for (const i of j.images ?? []) if (i.url) outs.push({ url: i.url, mime: mimeOf(i.url, 'image') });
        if (j.video?.url) outs.push({ url: j.video.url, mime: mimeOf(j.video.url, 'video') });
        if (j.audio?.url) outs.push({ url: j.audio.url, mime: mimeOf(j.audio.url, 'audio') });
        for (const a of j.audios ?? []) if (a.url) outs.push({ url: a.url, mime: mimeOf(a.url, 'audio') });
        if (exp !== null && Number.isFinite(exp)) for (const o of outs) this.expiry.set(o.url, exp);
        return { state: 'succeeded', outputs: outs };
      }
      default: return { state: 'running' };                              // unknown future status: keep polling, never guess a terminal state
    }
  }
  async cancel(remoteId: string): Promise<'cancelled' | 'too_late' | 'not_found'> {
    if (!UUID.test(remoteId)) return 'not_found';
    const res = await this.call('POST', `/requests/${remoteId}/cancel`);
    if (res.status === 202) return 'cancelled'; if (res.status === 400) return 'too_late'; if (res.status === 404) return 'not_found';
    throw new Error(`cancel: HTTP ${res.status}`);
  }
  async findByClientRef(clientRef: string): Promise<{ remoteId: string } | null | 'unknown'> {
    if (!this.o.replay) return 'unknown';                               // no lookup endpoint exists; never claim "provably none"
    const s = await this.subs.get(clientRef);
    if (!s || this.now() - s.at > this.o.replay.windowMs) return 'unknown';
    try {
      const res = await this.call('POST', `/${s.model}${s.query}`, { raw: s.body, headers: { 'idempotency-key': clientRef } });
      const out = this.classifySubmit(res); return out.kind === 'accepted' ? { remoteId: out.remoteId } : 'unknown';
    } catch { return 'unknown'; }
  }
  async download(url: string): Promise<Buffer> {
    const exp = this.expiry.get(url); if (exp !== undefined && exp <= this.now()) throw new OutputExpiredError();
    let u: URL; try { u = new URL(url); } catch { throw new Error('blocked output url: unparseable'); }
    if (u.protocol !== 'https:' || u.username !== '' || !this.o.outputHosts.some(h => u.hostname === h || u.hostname.endsWith(`.${h}`))) throw new Error('blocked output url: host not allowed');
    const res = await this.http.request({ method: 'GET', url });         // signed/public output URL: never send the API key to the CDN
    if (res.status === 403 || res.status === 404 || res.status === 410) throw new OutputExpiredError(`output_expired_or_gone (HTTP ${res.status})`);
    if (res.status !== 200) throw new Error(`download HTTP ${res.status}`);
    return res.body;
  }
}
