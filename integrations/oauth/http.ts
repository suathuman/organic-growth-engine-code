import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';
import type { OAuthHttp, OAuthRequest, OAuthResponse } from './types.js';

export const OAUTH_HOSTS = ['graph.facebook.com', 'api.instagram.com', 'graph.instagram.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'open.tiktokapis.com', 'business-api.tiktok.com'] as const;

/** Production transport: SSRF allowlist, no redirects, hard timeout, errors carry the host only (URLs may contain tokens). */
export function fetchOAuthTransport(timeoutMs = 30_000, hosts: readonly string[] = OAUTH_HOSTS): OAuthHttp {
  return {
    async request(r: OAuthRequest): Promise<OAuthResponse> {
      const chk = checkOutboundUrl(r.url, { allowlist: [...hosts] });
      if (!chk.ok) throw new Error(`blocked outbound url: ${chk.reason}`);
      const headers: Record<string, string> = { ...(r.headers ?? {}) };
      let body: string | undefined;
      if (r.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(r.form).toString(); }
      else if (r.json !== undefined) { headers['content-type'] = 'application/json; charset=UTF-8'; body = JSON.stringify(r.json); }
      let res: Response;
      try { res = await fetch(r.url, { method: r.method, headers, ...(body !== undefined && { body }), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
      catch (e) { throw new Error(`oauth transport error to ${chk.host}: ${(e as Error).name}`); }
      const text = await res.text(); let json: unknown = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { _non_json: true }; }
      return { status: res.status, json, headers: Object.fromEntries(res.headers.entries()) };
    },
  };
}
