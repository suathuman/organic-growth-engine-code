/**
 * Apify API v2 client for the research pipeline. Contract source: docs/research/provider-contracts-2026-11-28.md §5.
 * VERIFIED against the documented contract (DOC_VERIFIED, never live): run endpoint + query params + 201 body, run statuses,
 * abort, dataset items (offset/limit, X-Apify-Pagination-* headers), store search, actor detail, build -> input schema,
 * error envelope {error:{type,message}} with the documented types, 429 `rate-limit-exceeded` with jittered doubling from 500 ms.
 * UNVERIFIED (kept behind options / flagged inline): Retry-After on 429, 402/403/404 semantics on the run endpoint, whether
 * X-Apify-Pagination-Total is consistent, the maximum dataset `limit`, auth requirement of GET /store.
 * Safety: there is no idempotency key on run creation, so a start whose outcome is unknown (network error, 5xx, timeout) is
 * reported as `ambiguous` and is NEVER retried by this client.
 */
import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';
import { APIFY_BASE, type ApifyHttp } from './actor-runs.js';

export type ApifyErrorKind = 'rate_limited' | 'auth' | 'forbidden' | 'not_found' | 'invalid_request' | 'payment_required' | 'server' | 'network' | 'unexpected';
export class ApifyError extends Error {
  constructor(public readonly kind: ApifyErrorKind, message: string, public readonly o: { status?: number; type?: string; retryAfterMs?: number; ambiguous?: boolean } = {}) { super(message); this.name = 'ApifyError'; }
  get status() { return this.o.status; }
  get retryAfterMs() { return this.o.retryAfterMs; }
  /** true = the request may have been executed remotely (never auto-retry mutating calls) */
  get ambiguous() { return this.o.ambiguous === true; }
  /** safe to retry the SAME read-only call / the whole job later */
  get retryable() { return this.kind === 'rate_limited' || this.kind === 'server' || this.kind === 'network'; }
}

export function classifyHttpError(status: number, json: unknown, headers: Record<string, string>): ApifyError | null {
  if (status >= 200 && status < 300) return null;
  const e = (json as { error?: { type?: string; message?: string } } | null)?.error; const type = e?.type; const msg = `apify ${status}${type ? ` ${type}` : ''}: ${String(e?.message ?? '').slice(0, 160)}`;
  const ra = headers['retry-after'] !== undefined ? Number(headers['retry-after']) : NaN;                         // UNVERIFIED header (not in §5.7)
  if (status === 429 || type === 'rate-limit-exceeded') return new ApifyError('rate_limited', msg, { status, ...(type && { type }), ...(Number.isFinite(ra) && { retryAfterMs: Math.min(ra * 1000, 300_000) }) });
  if (status === 401 || type === 'token-not-provided' || type === 'invalid-token') return new ApifyError('auth', msg, { status, ...(type && { type }) });
  if (status === 402) return new ApifyError('payment_required', msg, { status });                               // UNVERIFIED: not in the fetched contract
  if (status === 403 || type === 'insufficient-permissions') return new ApifyError('forbidden', msg, { status, ...(type && { type }) });
  if (status === 404 || type === 'record-not-found') return new ApifyError('not_found', msg, { status, ...(type && { type }) });
  if (status === 400 || type === 'invalid-request' || type === 'invalid-input' || type === 'invalid-value') return new ApifyError('invalid_request', msg, { status, ...(type && { type }) });
  if (status >= 500) return new ApifyError('server', msg, { status, ambiguous: true });
  return new ApifyError('unexpected', msg, { status });
}

export const RUN_STATUSES = ['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING', 'SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED'] as const;
export const TERMINAL_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED']);
export type RunOutcome = 'ok' | 'actor_failed' | 'timed_out' | 'aborted';
export const outcomeOf = (status: string): RunOutcome | null => status === 'SUCCEEDED' ? 'ok' : status === 'FAILED' ? 'actor_failed' : status === 'TIMED-OUT' ? 'timed_out' : status === 'ABORTED' ? 'aborted' : null;
/** Apify status -> actor_runs.status CHECK values */
export const DB_RUN_STATUS: Record<string, string> = { READY: 'SUBMITTED', RUNNING: 'RUNNING', 'TIMING-OUT': 'RUNNING', ABORTING: 'RUNNING', SUCCEEDED: 'SUCCEEDED', FAILED: 'FAILED', 'TIMED-OUT': 'TIMED_OUT', ABORTED: 'ABORTED' };
/** Apify pricingModel -> actor_registry.pricing_model CHECK values (FREE still bills platform usage = COMPUTE). */
export const PRICING_MAP: Record<string, string> = { FREE: 'COMPUTE', PRICE_PER_DATASET_ITEM: 'PAY_PER_RESULT', PAY_PER_EVENT: 'PAY_PER_EVENT', FLAT_PRICE_PER_MONTH: 'FLAT' };
export const mapPricing = (m: unknown): string => (typeof m === 'string' && PRICING_MAP[m]) || 'unknown';
/** USD (float) -> integer cents, rounded UP (never under-count spend). */
export const usdToMinor = (usd: number): number => Math.ceil(Math.round(usd * 1e6) / 1e4);

export interface RunOptions { build: string; memoryMbytes: number; timeoutSecs: number; maxItems: number; maxTotalChargeUsd: number }
export interface RunView {
  id: string; status: string; defaultDatasetId: string | null; buildId: string | null; buildTag: string | null; startedAt: string | null; finishedAt: string | null;
  usageTotalUsd: number | null; maxTotalChargeUsd: number | null; chargedEventCounts: Record<string, number>; raw: Record<string, unknown>;
}
export interface DatasetPage { items: unknown[]; offset: number; limit: number | null; count: number; total: number | null }

export interface ClientOptions {
  baseUrl?: string; http: ApifyHttp; sleep?: (ms: number) => Promise<void>; rand?: () => number; maxRetries?: number;
  /** UNVERIFIED: `Retry-After` on 429 is NOT in the fetched contract (§5.7). Off by default = the documented jittered doubling from 500 ms; on = wait the header value (capped 5 min). */
  honorRetryAfter?: boolean;
}

/** Real transport. `allowLoopback` is for the test fake only (the URL guard otherwise rejects IP literals/localhost). */
export function createTransport(o: { token: string; allowLoopback?: boolean; allowlist?: string[]; timeoutMs?: number }): ApifyHttp {
  return { async request(method, url, body) {
    if (!o.allowLoopback) { const chk = checkOutboundUrl(url, { allowlist: o.allowlist ?? ['api.apify.com'] }); if (!chk.ok) throw new Error(`blocked outbound url: ${chk.reason}`); }
    const r = await fetch(url, { method, headers: { authorization: `Bearer ${o.token}`, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? 60_000) });
    const text = await r.text(); let json: unknown = null; try { json = text ? JSON.parse(text) : null; } catch { json = { error: { type: 'non-json', message: text.slice(0, 120) } }; }
    return { status: r.status, json, headers: Object.fromEntries(r.headers.entries()) };
  } };
}

const actorPath = (id: string) => { if (!/^[A-Za-z0-9_.-]+[/~][A-Za-z0-9_.-]+$/.test(id)) throw new ApifyError('invalid_request', 'invalid actor id'); return id.replace('/', '~'); };
const idOk = (id: string, what: string) => { if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) throw new ApifyError('invalid_request', `invalid ${what} id`); return encodeURIComponent(id); };
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class ApifyClient {
  private base: string; private sleep: (ms: number) => Promise<void>; private rand: () => number; private maxRetries: number;
  readonly calls = { total: 0, retried429: 0 };
  constructor(private o: ClientOptions) { this.base = (o.baseUrl ?? APIFY_BASE).replace(/\/$/, ''); this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms))); this.rand = o.rand ?? Math.random; this.maxRetries = o.maxRetries ?? 4; }

  /** Rate-limit aware call. Reads retry 429/5xx/network; a mutating call retries ONLY on 429 (provably rejected). */
  private async call(method: 'GET' | 'POST', path: string, body?: unknown, o: { mutating?: boolean } = {}): Promise<{ status: number; json: unknown; headers: Record<string, string> }> {
    let delay = 500;                                             // contract §5.7: start 500 ms, random in [D, 2D], double
    for (let attempt = 0; ; attempt++) {
      this.calls.total++;
      let r;
      try { r = await this.o.http.request(method, `${this.base}${path}`, body); }
      catch (e) {
        const err = new ApifyError('network', `network error: ${String((e as Error).message).slice(0, 120)}`, { ambiguous: o.mutating === true });
        if (o.mutating || attempt >= Math.min(2, this.maxRetries)) throw err;
        await this.sleep(delay + Math.floor(this.rand() * delay)); delay *= 2; continue;
      }
      const err = classifyHttpError(r.status, r.json, r.headers);
      if (!err) return r;
      if (err.kind === 'rate_limited') {
        if (attempt >= this.maxRetries) throw err;
        this.calls.retried429++; await this.sleep(this.o.honorRetryAfter === true && err.retryAfterMs !== undefined ? err.retryAfterMs : delay + Math.floor(this.rand() * delay)); delay *= 2; continue;
      }
      if (err.kind === 'server' && !o.mutating && attempt < this.maxRetries) { await this.sleep(delay + Math.floor(this.rand() * delay)); delay *= 2; continue; }
      throw err;
    }
  }

  private view(json: unknown): RunView {
    const d = (json as { data?: Record<string, unknown> } | null)?.data;
    if (!d || typeof d.id !== 'string' || typeof d.status !== 'string') throw new ApifyError('unexpected', 'run response missing id/status');
    const opt = (d.options ?? {}) as Record<string, unknown>;
    return { id: d.id, status: d.status, defaultDatasetId: typeof d.defaultDatasetId === 'string' ? d.defaultDatasetId : null, buildId: typeof d.buildId === 'string' ? d.buildId : null,
      buildTag: typeof opt.build === 'string' ? opt.build : null, startedAt: typeof d.startedAt === 'string' ? d.startedAt : null, finishedAt: typeof d.finishedAt === 'string' ? d.finishedAt : null,
      usageTotalUsd: num(d.usageTotalUsd), maxTotalChargeUsd: num(opt.maxTotalChargeUsd),
      chargedEventCounts: (typeof d.chargedEventCounts === 'object' && d.chargedEventCounts !== null ? d.chargedEventCounts : {}) as Record<string, number>, raw: d };
  }

  /** POST /actors/{id}/runs. Throws ApifyError; `.ambiguous` means a run may exist remotely (do NOT start again). */
  async startRun(actorId: string, input: unknown, o: RunOptions): Promise<RunView> {
    const q = new URLSearchParams({ timeout: String(o.timeoutSecs), memory: String(o.memoryMbytes), maxItems: String(o.maxItems), maxTotalChargeUsd: String(o.maxTotalChargeUsd), build: o.build });
    const r = await this.call('POST', `/actors/${actorPath(actorId)}/runs?${q}`, input ?? {}, { mutating: true });
    if (r.status !== 201) throw new ApifyError('unexpected', `run start returned ${r.status}, expected 201`, { status: r.status, ambiguous: true });
    return this.view(r.json);
  }
  async getRun(runId: string, waitForFinishSecs = 0): Promise<RunView> {
    const r = await this.call('GET', `/actor-runs/${idOk(runId, 'run')}${waitForFinishSecs > 0 ? `?waitForFinish=${Math.min(60, Math.floor(waitForFinishSecs))}` : ''}`);
    return this.view(r.json);
  }
  async abortRun(runId: string, gracefully = true): Promise<RunView> { const r = await this.call('POST', `/actor-runs/${idOk(runId, 'run')}/abort?gracefully=${gracefully}`, undefined, { mutating: true }); return this.view(r.json); }

  /**
   * Poll until terminal. `guard` runs after every poll and may return 'abort' (e.g. reported usage above the reserved cap):
   * the client aborts once and keeps polling until the run is terminal. Returns terminal=false when the poll budget is spent.
   */
  async waitForTerminal(runId: string, o: { maxPolls: number; guard?: (r: RunView) => 'abort' | void; waitForFinishSecs?: number }): Promise<{ run: RunView; terminal: boolean; aborted: boolean; polls: number }> {
    let last: RunView | null = null, aborted = false;
    for (let i = 0; i < o.maxPolls; i++) {
      last = await this.getRun(runId, o.waitForFinishSecs ?? 0);
      if (TERMINAL_STATUSES.has(last.status)) return { run: last, terminal: true, aborted, polls: i + 1 };
      if (!aborted && o.guard?.(last) === 'abort') { aborted = true; await this.abortRun(runId, false); continue; }
      await this.sleep(Math.min(30_000, 500 * 2 ** Math.min(i, 6)) );
    }
    return { run: last ?? (await this.getRun(runId)), terminal: false, aborted, polls: o.maxPolls };
  }

  /** GET /datasets/{id}/items?offset&limit — pagination from the documented X-Apify-Pagination-* headers (Total consistency UNVERIFIED). */
  async fetchDatasetPage(datasetId: string, offset: number, limit: number): Promise<DatasetPage> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new ApifyError('invalid_request', 'bad offset/limit'); // max limit UNVERIFIED -> conservative 1000
    const r = await this.call('GET', `/datasets/${idOk(datasetId, 'dataset')}/items?format=json&clean=false&offset=${offset}&limit=${limit}`);
    if (!Array.isArray(r.json)) throw new ApifyError('unexpected', 'dataset items response is not a JSON array');
    const h = (k: string) => { const v = Number(r.headers[`x-apify-pagination-${k}`]); return r.headers[`x-apify-pagination-${k}`] !== undefined && Number.isSafeInteger(v) && v >= 0 ? v : null; };
    return { items: r.json, offset: h('offset') ?? offset, limit: h('limit'), count: h('count') ?? r.json.length, total: h('total') };
  }

  /** GET /store (search is capped at 100; includeInputSchema caps at 10 — documented). */
  async searchStore(o: { search: string; pricingModel?: 'FREE' | 'PRICE_PER_DATASET_ITEM' | 'PAY_PER_EVENT'; limit?: number; includeInputSchema?: boolean }): Promise<Array<Record<string, unknown>>> {
    const q = new URLSearchParams({ search: o.search, limit: String(Math.min(o.limit ?? 20, o.includeInputSchema ? 10 : 100)), ...(o.pricingModel && { pricingModel: o.pricingModel }), ...(o.includeInputSchema && { includeInputSchema: 'true' }) });
    const r = await this.call('GET', `/store?${q}`); const items = (r.json as { data?: { items?: unknown } } | null)?.data?.items;
    if (!Array.isArray(items)) throw new ApifyError('unexpected', 'store response missing data.items');
    return items as Array<Record<string, unknown>>;
  }
  async getActor(actorId: string): Promise<Record<string, unknown>> { const r = await this.call('GET', `/actors/${actorPath(actorId)}`); const d = (r.json as { data?: Record<string, unknown> } | null)?.data; if (!d) throw new ApifyError('unexpected', 'actor response missing data'); return d; }
  /** Input schema lives at actor-builds/{buildId} -> actorDefinition.input (contract §5.6). */
  async getBuildInputSchema(buildId: string): Promise<unknown> { const r = await this.call('GET', `/actor-builds/${idOk(buildId, 'build')}`); return (r.json as { data?: { actorDefinition?: { input?: unknown } } } | null)?.data?.actorDefinition?.input ?? null; }
}
