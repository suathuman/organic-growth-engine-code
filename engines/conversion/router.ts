/**
 * Product Link & Conversion Router (mandatory subsystem). Per brand: product -> market -> language -> currency -> availability ->
 * canonical store URL (+ attribution params; discount code only if a REAL, active, operator/Shopify-verified code exists).
 * Safety properties (each covered by tests):
 *  - the destination host must be registered for THIS brand (oge.conversion_destinations; a host belongs to one brand globally) and
 *    is matched EXACTLY (no subdomain wildcard, unlike checkOutboundUrl's suffix match); the DB link guard re-checks it;
 *  - nothing from a comment (URLs, codes, product names typed by users) is ever copied into a link;
 *  - anti-spam: no link to the same user twice within `cooldownDays`; per-account hourly/daily link caps;
 *  - destination health check hook: a failing destination is marked FAIL and no link is issued;
 *  - idempotent per (event, product): a retry returns the SAME link (stable reply text => stable idempotency).
 */
import crypto from 'node:crypto';
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';

export type LinkMethod = 'public_link' | 'profile_link' | 'private_reply' | 'messaging';
export const DM_METHODS: LinkMethod[] = ['private_reply', 'messaging'];
/** same rule as oge.conversion_routes.path (0029) */
export const SAFE_PATH = /^\/(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9/_.~%-]{0,250}$/;
export type RouteRefusal = 'product_not_found' | 'out_of_stock' | 'availability_unknown' | 'no_route' | 'destination_disabled' | 'destination_unhealthy' | 'host_not_allowed' | 'link_cooldown' | 'rate_limited' | 'market_not_served' | 'user_opted_out';
export interface RouteInput { tenantId: string; brandId: string; platform: string; productId: string; market: string | null; lang: string; method: LinkMethod; eventId?: string | null; authorHash?: string | null;
  allowDiscount?: boolean; accountId?: string | null; postRef?: string | null;
  /** the commented post (DM links carry it in utm_content/ref); a 'consider' post routes to `considerPath` when the owner set one */ post?: PostIdentity | null }
export interface RouteOptions { now?: () => Date; cooldownDays?: number; cooldownScope?: 'user' | 'user_post';
  /** owner override community.considerPath (e.g. a quiz page on the SAME registered destination host) for DM links from consider posts */ considerPath?: string; hourlyCap?: number; dailyCap?: number; healthTtlMs?: number; healthCheck?: (url: string) => Promise<boolean>; maxPriceAgeMs?: number }
export interface RoutedLink { url: string; token: string; host: string; routeId: string; linkId: string; productId: string; title: string; sku: string; market: string | null;
  price: { minor: number; currency: string; display: string } | null; availability: 'IN_STOCK' | 'LOW' | 'PREORDER'; discount: { code: string; percentBp: number | null } | null }
export type RouteResult = { ok: true; link: RoutedLink } | { ok: false; reason: RouteRefusal; detail?: string };

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
export function mintToken(): string { const b = crypto.randomBytes(12); let s = ''; for (const x of b) s += B32[x % 32]; return s; }
export function formatMoney(minor: number, currency: string, lang: string): string {
  const major = minor / 100;
  try { return new Intl.NumberFormat(lang === 'und' ? 'en' : lang, { style: 'currency', currency }).format(major); } catch { return `${major.toFixed(2)} ${currency}`; }
}
const LANG_LOCALE_PREFIX = (l: string) => l.toLowerCase().split('-')[0]!;

async function pickRoute(c: Client, i: RouteInput, brandMarkets: Array<{ market_id: string; content_locale: string; display_currency: string; ships_to: boolean; status: string }>) {
  const wanted = i.market ? brandMarkets.filter(m => m.market_id === i.market) : [];
  if (i.market && !wanted.length && brandMarkets.length) return { refusal: 'market_not_served' as RouteRefusal };
  const markets = wanted.length ? wanted : brandMarkets;
  const routes = (await c.query(`SELECT r.id, r.market_id, r.locale, r.path, d.id AS dest_id, d.host, d.status AS dstatus, d.health_state, d.health_checked_at, d.sellable_state, d.sellable_checked_at
    FROM oge.conversion_routes r JOIN oge.conversion_destinations d ON d.id = r.destination_id AND d.brand_id = r.brand_id
    WHERE r.brand_id=$1 AND r.product_id=$2 AND r.status='active'`, [i.brandId, i.productId])).rows as Array<{ id: string; market_id: string; locale: string; path: string; dest_id: string; host: string; dstatus: string; health_state: string; health_checked_at: Date | null; sellable_state: string; sellable_checked_at: Date | null }>;
  const inMarkets = routes.filter(r => markets.some(m => m.market_id === r.market_id));
  const pool = inMarkets.length ? inMarkets : (i.market ? [] : routes);
  const byLang = pool.filter(r => LANG_LOCALE_PREFIX(r.locale) === LANG_LOCALE_PREFIX(i.lang));
  const route = byLang[0] ?? pool[0];
  return route ? { route, market: markets.find(m => m.market_id === route.market_id) ?? null } : { refusal: 'no_route' as RouteRefusal };
}

export async function routeProduct(pool: Pool, i: RouteInput, o: RouteOptions = {}): Promise<RouteResult> {
  const now = (o.now ?? (() => new Date()))();
  const scope = { tenantId: i.tenantId, brandId: i.brandId };
  return withScope(pool, scope, async c => {
    // One person (or, without an author, one event) is served one link request at a time: community_respond runs per event, so several runs can
    // route links for the same person concurrently. Without this lock each run passed the idempotency / cool-down reads before the other's link
    // was committed and the person got two links (acceptance C 2026-12-03). Held until this transaction commits, so the next run sees the link.
    if (i.authorHash || i.eventId) await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`conversion-link:${i.brandId}:${i.platform}:${i.authorHash ?? `event:${i.eventId}`}`]);
    // idempotent per (event, product): same link on retry
    if (i.eventId) {
      const ex = (await c.query(`SELECT l.id, l.token, l.url, l.host, l.route_id, l.discount_code FROM oge.conversion_links l WHERE l.brand_id=$1 AND l.event_id=$2 AND l.product_id=$3 AND l.method=$4 LIMIT 1`, [i.brandId, i.eventId, i.productId, i.method])).rows[0];
      if (ex) { const p = await loadProduct(c, i.brandId, i.productId); if (p) return okLink(p, ex, i, now, o); }
    }
    const p = await loadProduct(c, i.brandId, i.productId); if (!p) return { ok: false, reason: 'product_not_found' };
    if (p.stock_state === 'OUT_OF_STOCK') return { ok: false, reason: 'out_of_stock' };
    if (i.authorHash) {
      const us = (await c.query(`SELECT opted_out, last_link_at FROM oge.community_user_state WHERE brand_id=$1 AND platform=$2 AND author_hash=$3`, [i.brandId, i.platform, i.authorHash])).rows[0];
      if (us?.opted_out) return { ok: false, reason: 'user_opted_out' };
      const days = o.cooldownDays ?? 7;
      const recent = await linkCooldownActive(c, { brandId: i.brandId, platform: i.platform, authorHash: i.authorHash, eventId: i.eventId ?? null, postRef: i.postRef ?? null }, { now, days, scope: o.cooldownScope ?? 'user' });
      if (recent) return { ok: false, reason: 'link_cooldown' };
    }
    if (o.hourlyCap !== undefined || o.dailyCap !== undefined) {
      // link caps are per lane, like the send caps: DM links (private reply / messaging) and public/profile links are counted separately
      const lane = DM_METHODS.includes(i.method) ? DM_METHODS : (['public_link', 'profile_link'] as LinkMethod[]);
      const n = (await c.query(`SELECT count(*) FILTER (WHERE issued_at > $2::timestamptz - interval '1 hour')::int h, count(*) FILTER (WHERE issued_at > $2::timestamptz - interval '24 hours')::int d FROM oge.conversion_links WHERE brand_id=$1 AND platform=$3 AND method = ANY($4)`, [i.brandId, now, i.platform, lane])).rows[0];
      if ((o.hourlyCap !== undefined && n.h >= o.hourlyCap) || (o.dailyCap !== undefined && n.d >= o.dailyCap)) return { ok: false, reason: 'rate_limited' };
    }
    const bm = (await c.query(`SELECT market_id, content_locale, display_currency, ships_to, status FROM oge.brand_markets WHERE brand_id=$1 AND status <> 'PAUSED'`, [i.brandId])).rows;
    const pick = await pickRoute(c, i, bm);
    if ('refusal' in pick) return { ok: false, reason: pick.refusal as RouteRefusal };
    const { route } = pick as { route: NonNullable<Awaited<ReturnType<typeof pickRoute>>['route']> };
    if (route.dstatus !== 'active') return { ok: false, reason: 'destination_disabled' };
    // health: fresh FAIL blocks; stale/unknown triggers the hook (when provided)
    const ttl = o.healthTtlMs ?? 15 * 60_000;
    const fresh = route.health_checked_at && now.getTime() - new Date(route.health_checked_at).getTime() < ttl;
    if (fresh && route.health_state === 'FAIL') return { ok: false, reason: 'destination_unhealthy' };
    // "no link while the product is not sellable" (owner 2026-12-02): an UNKNOWN stock row is unlocked ONLY by a fresh sweep that saw every route page
    // of this destination selling (structured availability). The sweep never blocks an IN_STOCK row (unlock only). Links only: price / availability
    // replies still read the product row.
    const sellFresh = route.sellable_checked_at && now.getTime() - new Date(route.sellable_checked_at).getTime() < ttl;
    if (p.stock_state === 'UNKNOWN' && !(sellFresh && route.sellable_state === 'SELLABLE')) return { ok: false, reason: 'availability_unknown' };
    // exact host + SSRF/allowlist check on the FINAL url (built only from DB values)
    const dest = (await c.query(`SELECT host FROM oge.conversion_destinations WHERE id=$1 AND brand_id=$2 AND status='active'`, [route.dest_id, i.brandId])).rows[0];
    if (!dest || dest.host !== route.host) return { ok: false, reason: 'host_not_allowed' };
    const token = mintToken();
    const discount = i.allowDiscount ? await activeDiscount(c, i.brandId, route.market_id, now) : null;
    const dmLink = DM_METHODS.includes(i.method);
    const path = dmLink && i.post?.objective === 'consider' && o.considerPath && SAFE_PATH.test(o.considerPath) ? o.considerPath : route.path;
    const url = buildUrl({ host: dest.host, path, platform: i.platform, token, discount: discount?.code ?? null, ...(dmLink && { dm: { market: route.market_id ?? i.market, post: i.post ?? null } }) });
    const chk = checkOutboundUrl(url, { allowlist: [dest.host] });
    if (!chk.ok || chk.host !== dest.host) return { ok: false, reason: 'host_not_allowed', detail: chk.ok ? 'host mismatch' : chk.reason };
    if ((!fresh || route.health_state === 'UNKNOWN') && o.healthCheck) {
      const healthy = await o.healthCheck(url.split('?')[0]!).catch(() => false);
      await c.query(`UPDATE oge.conversion_destinations SET health_state=$2, health_checked_at=$3, health_detail=$4 WHERE id=$1`, [route.dest_id, healthy ? 'OK' : 'FAIL', now, healthy ? null : 'health check failed']);
      if (!healthy) return { ok: false, reason: 'destination_unhealthy' };
    }
    const ins = (await c.query(`INSERT INTO oge.conversion_links(tenant_id, brand_id, event_id, platform, author_hash, product_id, route_id, token, url, host, method, discount_code, issued_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, token, url, host, route_id, discount_code`, [i.tenantId, i.brandId, i.eventId ?? null, i.platform, i.authorHash ?? null, i.productId, route.id, token, url, dest.host, i.method, discount?.code ?? null, now])).rows[0];
    return okLink(p, ins, i, now, o, discount?.percentBp ?? null, pick.market?.display_currency ?? null);
  });
}

/** Has this person (keyed hash) received a link within the cool-down? Used by the router and by the sequence-B first DM (which carries no link itself). */
export async function linkCooldownActive(c: Client, a: { brandId: string; platform: string; authorHash: string; eventId: string | null; postRef: string | null }, o: { now: Date; days: number; scope: 'user' | 'user_post' }): Promise<boolean> {
  // 7-day per-user link cool-down (default scope 'user': one link per person per platform per window, across posts). Scope 'user_post' (owner
  // opt-in, funnel research §9.4) limits it to the same post, so a keyword answer on a NEW post still gets its link. A link whose reply never
  // went out (FAILED / NOOP / REJECTED, or HELD unless the send was ambiguous) does not count: the person never received it.
  return ((await c.query(`SELECT 1 FROM oge.conversion_links l WHERE l.brand_id=$1 AND l.platform=$2 AND l.author_hash=$3 AND l.issued_at > $4::timestamptz - ($5 || ' days')::interval AND ($6::uuid IS NULL OR l.event_id IS DISTINCT FROM $6::uuid)
          AND NOT EXISTS (SELECT 1 FROM oge.community_decisions d WHERE d.brand_id=l.brand_id AND d.link_id=l.id AND (d.state IN ('FAILED','NOOP','REJECTED') OR (d.state='HELD' AND d.reason IS DISTINCT FROM 'ambiguous_send_without_readback')))
          AND ($7::text IS NULL OR EXISTS (SELECT 1 FROM oge.community_events e WHERE e.brand_id=l.brand_id AND e.id=l.event_id AND e.post_ref=$7::text)) LIMIT 1`,
        [a.brandId, a.platform, a.authorHash, o.now, String(o.days), a.eventId, o.scope === 'user_post' ? a.postRef : null])).rowCount ?? 0) > 0;
}

async function loadProduct(c: Client, brandId: string, productId: string) {
  return (await c.query(`SELECT id, sku, title, price_minor, currency, stock_state, updated_at FROM oge.products WHERE id=$1 AND brand_id=$2`, [productId, brandId])).rows[0] as
    { id: string; sku: string; title: string; price_minor: string | null; currency: string | null; stock_state: string; updated_at: Date } | undefined;
}
async function activeDiscount(c: Client, brandId: string, market: string, now: Date) {
  const r = (await c.query(`SELECT code, percent_bp FROM oge.conversion_discounts WHERE brand_id=$1 AND active AND valid_from <= $3 AND valid_until > $3 AND (market_id IS NULL OR market_id=$2) ORDER BY percent_bp DESC NULLS LAST LIMIT 1`, [brandId, market, now])).rows[0];
  return r ? { code: r.code as string, percentBp: r.percent_bp as number | null } : null;
}
/** Post identity for DM attribution: OGE's own publication (`oge-<publication uuid>`, the key integrations/shopify/orders.ts already attributes
 *  orders by) or, for posts OGE did not publish, the provider media id (`m-<id>`). `objective` from the post's creative brief (consider/convert). */
export interface PostIdentity { postId: string; objective: 'reach' | 'consider' | 'convert' | null }
export const POST_ID_RX = /^(?:oge-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|m-[0-9A-Za-z_]{1,64})$/;
export function buildUrl(a: { host: string; path: string; platform: string; token: string; discount: string | null;
  /** DM links (private reply / messaging): the comment→DM UTM schema (funnel research §7, conversion-path §4.1) */ dm?: { market: string | null; post: PostIdentity | null } }): string {
  const u = new URL(`https://${a.host}${a.discount ? `/discount/${encodeURIComponent(a.discount)}` : a.path}`);
  if (a.discount) u.searchParams.set('redirect', a.path);
  if (a.dm) {
    // utm_source=<platform> utm_medium=organic utm_campaign=<market>_main_<funnel> utm_term=dm utm_content=ref=<post id>; the link token rides
    // in `ocr` (learn.ts attributes clicks/orders per link from it)
    const funnel = a.dm.post?.objective === 'consider' ? 'quiz' : 'direct';
    u.searchParams.set('utm_source', a.platform); u.searchParams.set('utm_medium', 'organic'); u.searchParams.set('utm_campaign', `${(a.dm.market ?? 'gl').toLowerCase()}_main_${funnel}`);
    u.searchParams.set('utm_term', 'dm');
    if (a.dm.post && POST_ID_RX.test(a.dm.post.postId)) { u.searchParams.set('utm_content', a.dm.post.postId); u.searchParams.set('ref', a.dm.post.postId); }
    u.searchParams.set('ocr', a.token);
    return u.toString();
  }
  u.searchParams.set('utm_source', 'oge'); u.searchParams.set('utm_medium', 'community'); u.searchParams.set('utm_campaign', a.platform); u.searchParams.set('utm_content', `ocr-${a.token}`);
  return u.toString();
}
function okLink(p: NonNullable<Awaited<ReturnType<typeof loadProduct>>>, l: { id: string; token: string; url: string; host: string; route_id: string; discount_code: string | null }, i: RouteInput, now: Date, o: RouteOptions, pct: number | null = null, marketCurrency: string | null = null): RouteResult {
  const ageOk = !o.maxPriceAgeMs || now.getTime() - new Date(p.updated_at).getTime() <= o.maxPriceAgeMs;
  // a price is only quotable when it exists, is fresh, and is in the market's display currency (no invented FX)
  const priceOk = p.price_minor !== null && p.currency !== null && ageOk && (marketCurrency === null || marketCurrency === p.currency);
  return { ok: true, link: { url: l.url, token: l.token, host: l.host, routeId: l.route_id, linkId: l.id, productId: p.id, title: p.title, sku: p.sku, market: i.market,
    price: priceOk ? { minor: Number(p.price_minor), currency: p.currency!, display: formatMoney(Number(p.price_minor), p.currency!, i.lang) } : null,
    availability: p.stock_state as 'IN_STOCK' | 'LOW' | 'PREORDER', discount: l.discount_code ? { code: l.discount_code, percentBp: pct } : null } };
}
