/**
 * Production `fetchMedia` for the Instagram-Login adapter: anonymous GET of the operator-hosted reel (what Meta will do), SSRF-guarded with an
 * allowlist of exactly the configured host, no redirects, hard timeout and a byte cap (reel spec ≤300 MB). No credentials are ever sent.
 */
import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';

export function hostedMediaFetcher(allowHost: string, o: { timeoutMs?: number; maxBytes?: number } = {}): (url: string) => Promise<Buffer> {
  const max = o.maxBytes ?? 300 * 1024 * 1024;
  return async url => {
    const chk = checkOutboundUrl(url, { allowlist: [allowHost] });
    if (!chk.ok) throw new Error(`blocked outbound url: ${chk.reason}`);
    const res = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? 300_000) });
    if (res.status !== 200) throw new Error(`hosted media http ${res.status}`);
    const len = Number(res.headers.get('content-length') ?? 0); if (len > max) throw new Error('hosted media too large');
    const chunks: Buffer[] = []; let n = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) { n += c.length; if (n > max) throw new Error('hosted media too large'); chunks.push(Buffer.from(c)); }
    return Buffer.concat(chunks);
  };
}
