/**
 * Meta Graph API client primitives shared by Facebook (Page/Reels/Insights/Comments) and Instagram adapters (Extension 001).
 * - Transport is injectable (contract tests use a fake Graph server; nothing here pretends to be live).
 * - Outbound URLs pass the SSRF guard with a fixed allowlist; redirects are refused; hard timeouts.
 * - Tokens are sent in the Authorization header, never in URLs (URLs end up in logs/errors).
 * - Every error is classified; classification decides retry vs. WAIT_AUTH vs. terminal — never "just retry".
 */
import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';
import { redactString } from '../../infrastructure/security/redact.js';

export const META_HOSTS = ['graph.facebook.com', 'rupload.facebook.com'] as const;

export interface GraphResponse { status: number; json: unknown; headers: Record<string, string> }
export interface GraphRequest { method: 'GET' | 'POST' | 'DELETE'; url: string; headers?: Record<string, string>; body?: Buffer | URLSearchParams }
export interface GraphHttp { request(r: GraphRequest): Promise<GraphResponse> }

/** Production transport (fetch). Throws on network error/timeout — the caller decides whether that is ambiguous. */
export function fetchGraphTransport(timeoutMs = 120_000, hosts: readonly string[] = META_HOSTS): GraphHttp {
  return {
    async request(r) {
      const chk = checkOutboundUrl(r.url, { allowlist: [...hosts] });
      if (!chk.ok) throw new Error(`blocked outbound url: ${chk.reason}`);
      const res = await fetch(r.url, { method: r.method, headers: r.headers ?? {}, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }),
        redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let json: unknown = null; try { json = text ? JSON.parse(text) : null; } catch { json = { _non_json: text.slice(0, 200) }; }
      return { status: res.status, json, headers: Object.fromEntries(res.headers.entries()) };
    },
  };
}

export type ErrorClass = 'rate_limit' | 'transient' | 'auth' | 'permission' | 'invalid' | 'policy' | 'duplicate' | 'not_found' | 'unknown';
export interface GraphError { klass: ErrorClass; retryable: boolean; code: number | null; subcode: number | null; retryAfterMs?: number; message: string; fbtraceId?: string }

const RATE = new Set([4, 17, 32, 613]);
/**
 * Graph error classification. Codes per Meta "Handling Errors" + rate-limiting docs (see docs/research/facebook-graph-api.md).
 * Unknown codes are 'unknown' and NOT retryable: an unclassified failure after an effectful call stays ambiguous upstream.
 */
export function classifyGraphError(res: GraphResponse): GraphError | null {
  const j = res.json as { error?: { code?: number; error_subcode?: number; message?: string; is_transient?: boolean; fbtrace_id?: string } } | null;
  if (res.status >= 200 && res.status < 300 && !j?.error) return null;
  const e = j?.error ?? {};
  const code = typeof e.code === 'number' ? e.code : null, subcode = typeof e.error_subcode === 'number' ? e.error_subcode : null;
  const message = redactString(String(e.message ?? `http ${res.status}`)).slice(0, 300);
  const base = { code, subcode, message, ...(e.fbtrace_id && { fbtraceId: String(e.fbtrace_id) }) };
  const ra = retryAfterMs(res.headers);
  if (code !== null && (RATE.has(code) || (code >= 80000 && code <= 80014))) return { klass: 'rate_limit', retryable: true, ...base, retryAfterMs: ra ?? 15 * 60_000 };
  if (code === 190 || code === 102 || code === 463 || code === 467) return { klass: 'auth', retryable: false, ...base };
  if (code === 10 || (code !== null && code >= 200 && code <= 299)) return { klass: 'permission', retryable: false, ...base };
  if (code === 368) return { klass: 'policy', retryable: false, ...base };
  if (code === 506) return { klass: 'duplicate', retryable: false, ...base };
  if (code === 803 || res.status === 404) return { klass: 'not_found', retryable: false, ...base };
  if (code === 1 || code === 2 || e.is_transient === true || res.status >= 500) return { klass: 'transient', retryable: true, ...base, ...(ra !== undefined && { retryAfterMs: ra }) };
  if (code === 100 || res.status === 400) return { klass: 'invalid', retryable: false, ...base };
  return { klass: 'unknown', retryable: false, ...base };
}

function retryAfterMs(h: Record<string, string>): number | undefined {
  const v = h['retry-after']; if (v && /^\d+$/.test(v)) return Number(v) * 1000;
  // Business Use Case usage: {"<id>":[{"estimated_time_to_regain_access": minutes, ...}]}
  const buc = h['x-business-use-case-usage'];
  if (buc) { try { const o = JSON.parse(buc) as Record<string, { estimated_time_to_regain_access?: number }[]>;
    const mins = Math.max(0, ...Object.values(o).flat().map(x => Number(x.estimated_time_to_regain_access ?? 0)));
    if (mins > 0) return mins * 60_000; } catch { /* malformed header → ignore */ } }
  return undefined;
}

/** Highest usage percentage reported by X-App-Usage / X-Business-Use-Case-Usage (0–100+); null if absent/malformed. */
export function usagePercent(h: Record<string, string>): number | null {
  const vals: number[] = [];
  try { if (h['x-app-usage']) { const o = JSON.parse(h['x-app-usage']) as Record<string, number>; vals.push(...Object.values(o).map(Number)); } } catch { /* ignore */ }
  try { if (h['x-business-use-case-usage']) { const o = JSON.parse(h['x-business-use-case-usage']) as Record<string, Record<string, number>[]>;
    for (const arr of Object.values(o)) for (const x of arr) for (const k of ['call_count', 'total_cputime', 'total_time']) if (typeof x[k] === 'number') vals.push(x[k]!); } } catch { /* ignore */ }
  const v = vals.filter(Number.isFinite); return v.length ? Math.max(...v) : null;
}

export const graphUrl = (version: string, path: string, q?: Record<string, string>) => {
  if (!/^v\d{1,2}\.\d$/.test(version)) throw new Error('invalid graph version');
  if (!/^[A-Za-z0-9_/]+$/.test(path)) throw new Error('invalid graph path');
  const u = new URL(`https://graph.facebook.com/${version}/${path}`);
  for (const [k, v] of Object.entries(q ?? {})) u.searchParams.set(k, v);
  return u.toString();
};
export const authHeader = (token: string) => ({ authorization: `OAuth ${token}` });
