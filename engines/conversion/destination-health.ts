/**
 * PLR-05 destination health checker (LD-29). The router (router.ts) already refuses a destination whose last check is a fresh FAIL and runs its
 * `healthCheck` hook on a stale/unknown one; this module supplies the PRODUCTION check and a scheduled sweep so a broken store is caught before a
 * comment ever asks for a link:
 *  - `httpDestinationCheck`: GET the exact product URL over https; redirects are followed (max 3) ONLY within the same host; healthy iff the final answer
 *    is 200 with an HTML body that is not a storefront lock page (Shopify `/password`). Everything else — 4xx/5xx, timeout, foreign-host redirect,
 *    non-HTML, plain http — is FAIL. Fail closed: an error is never "healthy".
 *  - `sweepDestinations`: per brand, every active destination is checked through ALL its active routes (one broken product page fails the destination,
 *    the same rule the router applies). State is written to oge.conversion_destinations (OK/FAIL + time + reason); an inconclusive answer (429) leaves the
 *    state as it was. Every failing destination is returned; the worker raises a human task only when none is OPEN for it (so neither a FAIL the router
 *    saw first nor a FAIL that persists across sweeps is lost or repeated). The router's TTL is set above the sweep interval in production, so a single
 *    healthy product URL cannot flip a destination the sweep failed.
 * Destinations and routes are operator acts (0029 triggers); this module only records observations, never re-enables or edits a route.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';

export type Sellable = 'SELLABLE' | 'NOT_SELLABLE' | 'UNKNOWN';
export interface HealthVerdict { healthy: boolean; reason: string | null; status?: number; inconclusive?: boolean; sellable?: Sellable }
/**
 * Owner follow-up 2026-12-02: is the product page SELLING? Only STRUCTURED availability counts (schema.org JSON-LD / microdata, og/product meta),
 * never free text: any in-stock offer → SELLABLE (a page selling some variants sells the product); only out-of-stock / sold-out / discontinued
 * markers → NOT_SELLABLE; nothing → UNKNOWN
 * (fail closed: UNKNOWN never unlocks a link).
 */
export function pageAvailability(html: string): Sellable {
  const vals: string[] = [];
  for (const m of html.matchAll(/"availability"\s*:\s*"([^"]{1,80})"/gi)) vals.push(m[1]!);
  for (const m of html.matchAll(/itemprop=["']availability["'][^>]*?(?:content|href)=["']([^"']{1,80})["']/gi)) vals.push(m[1]!);
  for (const m of html.matchAll(/<meta[^>]+property=["'](?:og|product):availability["'][^>]+content=["']([^"']{1,40})["']/gi)) vals.push(m[1]!);
  const norm = vals.map(v => v.replace(/^https?:\/\/schema\.org\//i, '').replace(/[\s_-]/g, '').toLowerCase());
  if (norm.some(v => ['instock', 'limitedavailability', 'onlineonly'].includes(v))) return 'SELLABLE';
  if (norm.some(v => ['outofstock', 'soldout', 'discontinued', 'oos'].includes(v))) return 'NOT_SELLABLE';
  return 'UNKNOWN';
}
export type FetchLike = (url: string, init: { method: 'GET'; redirect: 'manual'; signal: AbortSignal; headers: Record<string, string> }) => Promise<{ status: number; headers: { get(n: string): string | null }; text(): Promise<string> }>;

const LOCK = /\/password\/?$/i;
export async function checkDestinationUrl(fetchImpl: FetchLike, url: string, o: { timeoutMs?: number; maxRedirects?: number } = {}): Promise<HealthVerdict> {
  let u: URL; try { u = new URL(url); } catch { return { healthy: false, reason: 'invalid_url' }; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return { healthy: false, reason: 'not_https_default_port' };
  const host = u.hostname;
  for (let hop = 0; hop <= (o.maxRedirects ?? 3); hop++) {
    if (LOCK.test(u.pathname)) return { healthy: false, reason: 'storefront_locked', sellable: 'NOT_SELLABLE' };
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), o.timeoutMs ?? 8000);
    let res: Awaited<ReturnType<FetchLike>>;
    try { res = await fetchImpl(u.toString(), { method: 'GET', redirect: 'manual', signal: ac.signal, headers: { 'user-agent': 'oge-destination-health/1', accept: 'text/html' } }); }
    catch (e) { return { healthy: false, reason: (e as Error)?.name === 'AbortError' ? 'timeout' : 'network_error' }; }
    finally { clearTimeout(t); }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location'); if (!loc) return { healthy: false, reason: 'redirect_without_location', status: res.status };
      let next: URL; try { next = new URL(loc, u); } catch { return { healthy: false, reason: 'bad_redirect', status: res.status }; }
      if (next.protocol !== 'https:' || next.hostname !== host) return { healthy: false, reason: 'redirect_off_host', status: res.status };
      u = next; continue;
    }
    if (res.status === 429) return { healthy: false, reason: 'http_429', status: 429, inconclusive: true };   // the store throttled US: says nothing about the page
    if (res.status !== 200) return { healthy: false, reason: `http_${res.status}`, status: res.status };
    if (!/text\/html/i.test(res.headers.get('content-type') ?? '')) return { healthy: false, reason: 'not_html', status: 200 };
    const body = (await res.text().catch(() => '')).slice(0, 200_000);
    if (/<form[^>]+action="\/password"/i.test(body)) return { healthy: false, reason: 'storefront_locked', status: 200, sellable: 'NOT_SELLABLE' };
    return { healthy: true, reason: null, status: 200, sellable: pageAvailability(body) };
  }
  return { healthy: false, reason: 'too_many_redirects' };
}

/** The router's `healthCheck` hook backed by the real check (global fetch). */
export const httpDestinationCheck = (fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike) => async (url: string) => (await checkDestinationUrl(fetchImpl, url)).healthy;

export interface Failure { destinationId: string; host: string; path: string; reason: string }
export interface SweepResult { destinations: number; ok: number; failed: number; inconclusive: number; failures: Failure[]; sellable?: Record<string, Sellable> }
export async function sweepDestinations(pool: Pool, scope: { tenantId: string; brandId: string }, check: (url: string) => Promise<HealthVerdict>, now: Date = new Date()): Promise<SweepResult> {
  const rows = (await withScope(pool, scope, c => c.query(`SELECT d.id, d.host, d.sellable_state, array_remove(array_agg(DISTINCT r.path), NULL) AS paths
    FROM oge.conversion_destinations d LEFT JOIN oge.conversion_routes r ON r.destination_id=d.id AND r.brand_id=d.brand_id AND r.status='active'
    WHERE d.brand_id=$1 AND d.status='active' GROUP BY d.id, d.host, d.sellable_state ORDER BY d.host`, [scope.brandId]))).rows as { id: string; host: string; sellable_state: Sellable; paths: string[] }[];
  const out: SweepResult = { destinations: rows.length, ok: 0, failed: 0, inconclusive: 0, failures: [] };
  for (const d of rows) {
    const paths = d.paths.length ? d.paths : ['/'];
    let bad: { path: string; reason: string; sellable?: Sellable } | null = null; let unsure = false; const sell: Sellable[] = [];
    for (const p of [...paths].sort()) {
      const v = await check(`https://${d.host}${p}`).catch(() => ({ healthy: false, reason: 'check_error' } as HealthVerdict));
      if (v.inconclusive) { unsure = true; continue; }
      if (!v.healthy) { bad = { path: p, reason: v.reason ?? 'unhealthy', ...(v.sellable && { sellable: v.sellable }) }; break; }
      sell.push(v.sellable ?? 'UNKNOWN');
    }
    if (!bad && unsure) { out.inconclusive++; continue; }                                   // nothing proven either way: keep the previous state
    const detail = bad ? `${bad.reason} at ${bad.path}`.slice(0, 300) : null;
    // sellable: every route page in stock → SELLABLE; any page not selling (or a locked store) → NOT_SELLABLE; otherwise UNKNOWN (fail closed)
    const sellable: Sellable = bad ? (bad.sellable ?? 'UNKNOWN') : sell.includes('NOT_SELLABLE') ? 'NOT_SELLABLE' : sell.length && sell.every(x => x === 'SELLABLE') ? 'SELLABLE' : 'UNKNOWN';
    await withScope(pool, scope, async c => {
      await c.query(`UPDATE oge.conversion_destinations SET health_state=$2, health_checked_at=$3, health_detail=$4, sellable_state=$5, sellable_checked_at=$3 WHERE id=$1`, [d.id, bad ? 'FAIL' : 'OK', now, detail, sellable]);
      if (sellable !== d.sellable_state) await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'worker:destination-health','conversion.destination_sellable','conversion_destination',$3,$4::jsonb)`,
        [scope.tenantId, scope.brandId, d.id, JSON.stringify({ host: d.host, from: d.sellable_state, to: sellable, at: now.toISOString() })]);
    });
    out.sellable = { ...(out.sellable ?? {}), [d.host]: sellable };
    if (!bad) { out.ok++; continue; }
    out.failed++; out.failures.push({ destinationId: d.id, host: d.host, path: bad.path, reason: bad.reason });
  }
  return out;
}

/** Production router TTL: longer than the sweep interval, so the sweep's verdict stays authoritative between sweeps. */
export const DESTINATION_SWEEP_MS = 30 * 60_000;
export const ROUTER_HEALTH_TTL_MS = 45 * 60_000;
