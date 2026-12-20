/**
 * Generic JSON generation-API adapter (bearer auth, POST create with client_ref, GET status, POST cancel, lookup by client_ref,
 * model catalogue). Error classification decides retry vs. terminal vs. AMBIGUOUS (throw):
 *   429 → not_sent (retryable, Retry-After honoured) · 401/403 → not_sent (non-retryable: reconnect) · 400/422 → rejected
 *   5xx / timeout / network AFTER sending → throw (the job may exist → UNKNOWN_REMOTE → reconcile by client_ref).
 * The concrete Higgsfield mapping derives from this once its official contract is verified (docs/research/provider-contracts-*).
 */
import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';
import type { GenerationAdapter, GenerationRequest, ModelCapability, RemoteStatus, SubmitResult } from '../../engines/production/generation.js';

export interface JsonApiOptions { provider: string; base: string; token: () => Promise<string>; allowHosts: string[]; timeoutMs?: number; minorPerCredit: number; currency: string; allowLoopback?: boolean;
  /** H5 (ADR-022 follow-up): pass-through request keys are CLOSED by default. Only keys listed here (a deliberate operator choice per provider/model) leave the process; cost-bearing keys (quantity, quality, resolution, …) must never be listed without a price model. */
  allowedExtraKeys?: readonly string[] }

export class JsonGenerationAdapter implements GenerationAdapter {
  constructor(private o: JsonApiOptions) {}
  get provider() { return this.o.provider; }
  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; headers: Headers }> {
    const url = `${this.o.base}${path}`;
    if (!this.o.allowLoopback) { const chk = checkOutboundUrl(url, { allowlist: this.o.allowHosts }); if (!chk.ok) throw new Error(`blocked outbound url: ${chk.reason}`); }
    const r = await fetch(url, { method, headers: { authorization: `Bearer ${await this.o.token()}`, 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }),
      redirect: 'error', signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000) });
    const t = await r.text(); let json: any = null; try { json = t ? JSON.parse(t) : null; } catch { json = null; }
    return { status: r.status, json, headers: r.headers };
  }
  async capabilities(): Promise<ModelCapability[]> {
    const r = await this.call('GET', '/v1/models'); if (r.status !== 200) throw new Error(`models: HTTP ${r.status}`);
    return (r.json.models as any[]).map(m => ({ provider: this.o.provider, model: String(m.id), kind: m.kind, aspectRatios: m.aspect_ratios ?? [], durationsS: m.durations, maxReferenceImages: m.max_reference_images ?? 0,
      supportsSeed: !!m.seed, supportsEndFrame: !!m.end_frame, measuredQuality: null, currency: this.o.currency, status: m.deprecated ? 'deprecated' as const : 'available' as const,
      costMinor: (_r: GenerationRequest) => Math.ceil(Number(m.credits) * this.o.minorPerCredit) }));
  }
  async submit(model: string, r: GenerationRequest, refs: Record<string, Buffer>, clientRef: string): Promise<SubmitResult> {
    let res;
    try {
      // security review H5: extras go FIRST so they can never override model / client_ref / references (budgeted fields)
      const RESERVED = new Set(['model', 'prompt', 'negative_prompt', 'aspect_ratio', 'duration', 'seed', 'client_ref', 'reference_images']);
      const allow = new Set(this.o.allowedExtraKeys ?? []);
      const extra = Object.fromEntries(Object.entries(r.extra ?? {}).filter(([k, v]) => allow.has(k) && !RESERVED.has(k) && /^[a-z][a-z0-9_]{0,40}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v) && String(v).length <= 200));
      res = await this.call('POST', '/v1/generations', { ...extra, model, prompt: r.prompt, negative_prompt: r.negativePrompt, aspect_ratio: r.aspectRatio, duration: r.durationS, seed: r.seed, client_ref: clientRef,
        reference_images: (r.referenceSha256 ?? []).map(s => ({ sha256: s, data_base64: refs[s]!.toString('base64') })) });
    } catch (e) {
      if (String((e as Error).message).startsWith('blocked outbound url')) return { kind: 'not_sent', code: 'blocked_url', retryable: false };
      throw e;                                                     // timeout/network after sending → ambiguous
    }
    if (res.status === 202 || res.status === 200) { const id = String(res.json?.id ?? ''); if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) throw new Error('accepted without id'); return { kind: 'accepted', remoteId: id }; }
    if (res.status === 429) return { kind: 'not_sent', code: 'rate_limited', retryable: true, retryAfterMs: Math.min(3600, Number(res.headers.get('retry-after') ?? 30)) * 1000 };
    if (res.status === 401 || res.status === 403) return { kind: 'not_sent', code: 'auth', retryable: false };
    if (res.status >= 400 && res.status < 500) return { kind: 'rejected', code: String(res.json?.error?.code ?? `http_${res.status}`) };
    throw new Error(`ambiguous HTTP ${res.status}`);
  }
  async status(id: string): Promise<RemoteStatus> {
    const r = await this.call('GET', `/v1/generations/${encodeURIComponent(id)}`);
    if (r.status === 404) return { state: 'not_found' }; if (r.status !== 200) throw new Error(`status HTTP ${r.status}`);
    const st = String(r.json.status); const state = (['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(st) ? st : 'running') as RemoteStatus['state'];
    return { state, outputs: r.json.outputs ?? [], ...(r.json.credits_used !== null && r.json.credits_used !== undefined && { costMinor: Math.ceil(Number(r.json.credits_used) * this.o.minorPerCredit) }), ...(r.json.error && { error: String(r.json.error.code) }) };
  }
  async cancel(id: string) { const r = await this.call('POST', `/v1/generations/${encodeURIComponent(id)}/cancel`); return r.status === 200 ? 'cancelled' as const : r.status === 404 ? 'not_found' as const : 'too_late' as const; }
  async findByClientRef(ref: string) {
    try { const r = await this.call('GET', `/v1/generations?client_ref=${encodeURIComponent(ref)}`); if (r.status !== 200) return 'unknown' as const; return r.json.data[0] ? { remoteId: String(r.json.data[0].id) } : null; }
    catch { return 'unknown' as const; }
  }
  async download(url: string): Promise<Buffer> {
    if (!this.o.allowLoopback) { const chk = checkOutboundUrl(url, { allowlist: this.o.allowHosts }); if (!chk.ok) throw new Error(`blocked output url: ${chk.reason}`); }
    else if (!url.startsWith(this.o.base)) throw new Error('output url outside provider');
    const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(this.o.timeoutMs ?? 60_000) }); if (r.status !== 200) throw new Error(`download HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }
}
