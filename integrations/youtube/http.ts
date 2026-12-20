/**
 * Minimal injectable HTTP transport for the YouTube adapter. Production = fetch with an SSRF allowlist, hard timeout and
 * `redirect: 'manual'` (a 308 "Resume Incomplete" WITHOUT Location is a normal resumable-upload answer and makes
 * `redirect:'error'` throw; any 3xx that carries a Location is refused instead of followed). Tokens never go into URLs.
 */
import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';

export interface HttpRequest { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; headers?: Record<string, string>; body?: Buffer | string }
export interface HttpResponse { status: number; headers: Record<string, string>; body: Buffer; json: unknown }
export interface Http { request(r: HttpRequest): Promise<HttpResponse> }
export const YT_HOSTS = ['www.googleapis.com'] as const;

export function parseResponse(status: number, headers: Record<string, string>, body: Buffer): HttpResponse {
  let json: unknown = null; const t = body.toString('utf8');
  if (t.startsWith('{') || t.startsWith('[')) { try { json = JSON.parse(t); } catch { json = null; } }
  return { status, headers, body, json };
}

export function fetchTransport(allowHosts: readonly string[] = YT_HOSTS, timeoutMs = 120_000): Http {
  return {
    async request(r) {
      const chk = checkOutboundUrl(r.url, { allowlist: [...allowHosts] });
      if (!chk.ok) throw new Error(`blocked outbound url: ${chk.reason}`);
      const res = await fetch(r.url, { method: r.method, headers: r.headers ?? {}, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      if (res.status >= 300 && res.status < 400 && res.status !== 308 && res.headers.has('location')) throw new Error('refusing redirect');
      if (res.status === 308 && res.headers.has('location')) throw new Error('refusing redirect');
      return parseResponse(res.status, Object.fromEntries(res.headers.entries()), Buffer.from(await res.arrayBuffer()));
    },
  };
}
