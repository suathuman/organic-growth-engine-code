/**
 * Instagram API with Instagram Login — host primitives (graph.instagram.com, NO Facebook Page).
 * Kept separate from integrations/meta/graph.ts on purpose: that module hard-codes graph.facebook.com and uses `Authorization: OAuth`.
 * Here the host allowlist is EXACTLY graph.instagram.com, the token is sent as `Authorization: Bearer` (the form used by the Instagram-Login
 * examples in the Content Publishing guide) and never appears in a URL. Contract: docs/research/provider-contracts-iglogin-2026-12-02.md.
 */
import { fetchGraphTransport, type GraphHttp } from '../meta/graph.js';

export const IGL_HOST = 'graph.instagram.com';
export const IGL_HOSTS = [IGL_HOST] as const;
export const IGL_VERSION = 'v27.0'; // guide examples use https://graph.instagram.com/v27.0/...

export const fetchIgLoginTransport = (timeoutMs = 120_000): GraphHttp => fetchGraphTransport(timeoutMs, IGL_HOSTS);

export const iglUrl = (version: string, path: string, q?: Record<string, string>) => {
  if (!/^v\d{1,2}\.\d$/.test(version)) throw new Error('invalid graph version');
  if (!/^[A-Za-z0-9_/]+$/.test(path)) throw new Error('invalid graph path');
  const u = new URL(`https://${IGL_HOST}/${version}/${path}`);
  for (const [k, v] of Object.entries(q ?? {})) u.searchParams.set(k, v);
  return u.toString();
};
export const iglAuth = (token: string) => ({ authorization: `Bearer ${token}` });
/** A pagination link from a response is followed ONLY on graph.instagram.com over https; any access_token the server echoed into it is stripped (we authenticate by header). */
export function safeNextLink(next: unknown): string | null {
  if (typeof next !== 'string') return null;
  let u: URL; try { u = new URL(next); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== IGL_HOST || u.username || u.password) return null;
  u.searchParams.delete('access_token'); return u.toString();
}
