/**
 * Shopify webhook → verified order records (Directive 003 §6, audit M-5). Field names follow Shopify's REST order/refund webhook
 * payloads (fixture-shaped; must be re-checked against a real store — B5). Pipeline:
 *   1. resolve the store by the claimed shop-domain header (SECURITY DEFINER → secret REFERENCE only; unknown shop → refused)
 *   2. verify HMAC with THAT store's own secret (M-5: another shop's domain needs another shop's secret) + replay window
 *   3. durable, idempotent inbox ingest (duplicates/replays never re-applied)
 *   4. apply to `oge.orders` in one transaction: lifecycle ordered by Shopify `updated_at` (older events ignored), refunds summed
 *      from successful refund transactions, shop currency money in exact minor units, test orders flagged, attribution parsed
 *      from OGE tracking parameters only (utm_content=oge-<publication uuid>)
 *   5. reconciliation against the Admin API (authoritative): differences recorded; missing orders backfilled through the inbox
 *      as provider 'shopify-admin' events (our authenticated read), so every order keeps a verified provenance.
 * Costs (COGS/shipping/fees) are not in webhooks → NULL → profit stays NULL until real cost data exists (never guessed).
 */
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { ingest } from '../../infrastructure/queues/inbox.js';
import { verifyShopifyWebhook, type RawHeaders, type VerifyFailure } from './webhook.js';

export const ORDER_TOPICS = ['orders/create', 'orders/paid', 'orders/updated', 'orders/cancelled', 'refunds/create'] as const;
export const EXP: Record<string, number> = { JPY: 0, KRW: 0, CLP: 0, ISK: 0, HUF: 2, KWD: 3, BHD: 3, JOD: 3, OMR: 3, TND: 3 };

/** Exact decimal string → integer minor units (no floating point). Rejects malformed or over-precise amounts. */
export function toMinor(amount: unknown, currency: string): number {
  if (typeof amount !== 'string' && typeof amount !== 'number') throw new Error('amount missing');
  const s = String(amount).trim(); const e = EXP[currency] ?? 2;
  const m = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(s); if (!m) throw new Error(`malformed amount ${s}`);
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > e) throw new Error(`amount ${s} has more precision than ${currency} allows`);
  const v = Number(m[1]) * 10 ** e + Number((frac.padEnd(e, '0') || '0'));
  if (!Number.isSafeInteger(v)) throw new Error('amount overflow');
  return v;
}

const STATUS = new Set(['pending', 'authorized', 'partially_paid', 'paid', 'partially_refunded', 'refunded', 'voided']);
export interface OrderState { externalId: string; name: string | null; orderedAt: string; updatedAt: string; financialStatus: string; cancelledAt: string | null;
  isTest: boolean; currency: string; presentmentCurrency: string | null; totalMinor: number; refundedMinor: number; publicationId: string | null; attributionSource: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function attribution(o: Record<string, unknown>): { publicationId: string | null; source: string | null } {
  for (const f of ['landing_site', 'referring_site']) {
    const v = o[f]; if (typeof v !== 'string' || !v) continue;
    try { const u = new URL(v, 'https://shop.invalid'); const c = u.searchParams.get('utm_content') ?? '';
      if (c.startsWith('oge-') && UUID.test(c.slice(4))) return { publicationId: c.slice(4), source: `${f}:utm_content` }; } catch { /* malformed URL → no attribution */ }
  }
  return { publicationId: null, source: null };
}

/** Parses an order webhook/Admin payload into the state we persist (shop money only; strict, throws on anything malformed). */
export function parseOrder(o: Record<string, unknown>, shopCurrency: string): OrderState {
  const id = o.id; if (typeof id !== 'number' && typeof id !== 'string') throw new Error('order id missing');
  const fs = String(o.financial_status ?? ''); if (!STATUS.has(fs)) throw new Error(`unknown financial_status ${fs}`);
  const cur = String(o.currency ?? ''); if (cur !== shopCurrency) throw new Error(`order currency ${cur} ≠ shop currency ${shopCurrency}`);
  const total = toMinor((o.total_price_set as { shop_money?: { amount?: string } } | undefined)?.shop_money?.amount ?? o.total_price, cur);
  let refunded = 0;
  for (const r of (Array.isArray(o.refunds) ? o.refunds : []) as { transactions?: { kind?: string; status?: string; amount?: string }[] }[])
    for (const t of r.transactions ?? []) if (t.kind === 'refund' && t.status === 'success') refunded += toMinor(t.amount, cur);
  const created = String(o.created_at ?? ''), updated = String(o.updated_at ?? created);
  if (!Number.isFinite(Date.parse(created)) || !Number.isFinite(Date.parse(updated))) throw new Error('bad timestamps');
  const a = attribution(o);
  return { externalId: String(id), name: typeof o.name === 'string' ? o.name : null, orderedAt: created, updatedAt: updated, financialStatus: fs === 'partially_paid' ? 'pending' : fs,
    cancelledAt: typeof o.cancelled_at === 'string' ? o.cancelled_at : null, isTest: o.test === true, currency: cur,
    presentmentCurrency: typeof o.presentment_currency === 'string' ? o.presentment_currency : null, totalMinor: total, refundedMinor: Math.min(refunded, total),
    publicationId: a.publicationId, attributionSource: a.source };
}

/** Applies an order state; returns 'inserted' | 'updated' | 'stale_ignored'. Runs inside the caller's (tenant) transaction. */
export async function applyOrder(c: Client, store: { id: string; tenantId: string; brandId: string; shopDomain: string }, s: OrderState, inboxId: number): Promise<'inserted' | 'updated' | 'stale_ignored'> {
  const pub = s.publicationId ? (await c.query(`SELECT id FROM oge.publications WHERE id=$1 AND brand_id=$2`, [s.publicationId, store.brandId])).rows[0]?.id ?? null : null; // foreign/unknown ids ignored
  const ins = await c.query(`INSERT INTO oge.orders(tenant_id, brand_id, store_id, store_ref, external_order_id, order_name, ordered_at, financial_status, cancelled_at, is_test, currency, presentment_currency,
      total_minor, refunded_minor, attributed_publication_id, attribution_model, attribution_source, source_inbox_id, source_updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
    ON CONFLICT (tenant_id, store_ref, external_order_id) DO NOTHING RETURNING id`,
    [store.tenantId, store.brandId, store.id, store.shopDomain, s.externalId, s.name, s.orderedAt, s.financialStatus, s.cancelledAt, s.isTest, s.currency, s.presentmentCurrency,
     s.totalMinor, s.refundedMinor, pub, pub ? 'last_touch_utm' : null, pub ? s.attributionSource : null, inboxId, s.updatedAt]);
  if (ins.rowCount) return 'inserted';
  const up = await c.query(`UPDATE oge.orders SET financial_status=$4, cancelled_at=$5, is_test=$6, total_minor=$7, refunded_minor=GREATEST(refunded_minor, $8), source_inbox_id=$9, source_updated_at=$10,
      attributed_publication_id=COALESCE(attributed_publication_id, $11), attribution_model=COALESCE(attribution_model, $12), attribution_source=COALESCE(attribution_source, $13)
    WHERE tenant_id=$1 AND store_ref=$2 AND external_order_id=$3 AND (source_updated_at IS NULL OR source_updated_at < $10)`,
    [store.tenantId, store.shopDomain, s.externalId, s.financialStatus, s.cancelledAt, s.isTest, s.totalMinor, s.refundedMinor, inboxId, s.updatedAt, pub, pub ? 'last_touch_utm' : null, pub ? s.attributionSource : null]);
  return up.rowCount ? 'updated' : 'stale_ignored';
}

export type PipelineResult = { stage: 'resolve' | 'verify'; ok: false; reason: VerifyFailure | 'UNKNOWN_SHOP' | 'SECRET_UNAVAILABLE' }
  | { ok: true; ingest: string; applied?: 'inserted' | 'updated' | 'stale_ignored' | 'refund_applied' | 'not_an_order_topic'; parseError?: string };

/** Full webhook pipeline. `secretFor` resolves a keychain reference (production: readSecret). Unverified bodies are never stored. */
export async function receiveShopifyOrderWebhook(pool: Pool, o: { headers: RawHeaders; rawBody: Buffer; secretFor: (ref: string) => string; now?: () => Date }): Promise<PipelineResult> {
  const claimed = Object.entries(o.headers).find(([k]) => k.toLowerCase() === 'x-shopify-shop-domain')?.[1];
  if (typeof claimed !== 'string') return { stage: 'resolve', ok: false, reason: 'MISSING_HEADER' };
  const st = (await pool.query(`SELECT * FROM oge.resolve_store($1)`, [claimed])).rows[0];
  if (!st) return { stage: 'resolve', ok: false, reason: 'UNKNOWN_SHOP' };
  let secret: string; try { secret = o.secretFor(st.webhook_secret_ref); } catch { return { stage: 'resolve', ok: false, reason: 'SECRET_UNAVAILABLE' }; }
  const v = verifyShopifyWebhook({ headers: o.headers, rawBody: o.rawBody, secret, boundShopDomain: claimed.toLowerCase(), allowedTopics: [...ORDER_TOPICS], ...(o.now && { now: o.now }) });
  if (!v.ok) return { stage: 'verify', ok: false, reason: v.reason };
  const T = { tenantId: st.tenant_id as string };
  const r = await ingest(pool, T, { provider: 'shopify', providerAccountRef: v.shopDomain, eventId: v.eventId, topic: v.topic, body: o.rawBody });
  if (r.status !== 'ACCEPTED') return { ok: true, ingest: r.status };          // duplicate / replay / conflict: never re-applied
  const store = { id: st.store_id, tenantId: st.tenant_id, brandId: st.brand_id, shopDomain: v.shopDomain };
  return withScope(pool, T, async c => {
    let body: Record<string, unknown>; try { body = JSON.parse(o.rawBody.toString('utf8')); } catch { return { ok: true as const, ingest: r.status, parseError: 'json' }; }
    try {
      if (v.topic === 'refunds/create') {
        let add = 0; for (const t of (body.transactions ?? []) as { kind?: string; status?: string; amount?: string }[]) if (t.kind === 'refund' && t.status === 'success') add += toMinor(t.amount, st.shop_currency.trim());
        const u = await c.query(`UPDATE oge.orders SET refunded_minor = LEAST(total_minor, refunded_minor + $4),
            financial_status = CASE WHEN LEAST(total_minor, refunded_minor + $4) >= total_minor THEN 'refunded' ELSE 'partially_refunded' END
          WHERE tenant_id=$1 AND store_ref=$2 AND external_order_id=$3`, [store.tenantId, store.shopDomain, String(body.order_id), add]);
        return { ok: true as const, ingest: r.status, applied: u.rowCount ? 'refund_applied' as const : 'stale_ignored' as const };
      }
      return { ok: true as const, ingest: r.status, applied: await applyOrder(c, store, parseOrder(body, st.shop_currency.trim()), r.inboxId!) };
    } catch (e) { return { ok: true as const, ingest: r.status, parseError: String((e as Error).message).slice(0, 200) }; }
  });
}

export interface AdminOrder { id: string; name: string; createdAt: string; updatedAt: string; displayFinancialStatus: string; cancelledAt: string | null; test: boolean;
  totalPriceSet: { shopMoney: { amount: string; currencyCode: string } }; totalRefundedSet: { shopMoney: { amount: string } } }
/** Reconciliation against authoritative Admin API rows (fetched by the caller with the store's admin token). */
export async function reconcile(pool: Pool, store: { id: string; tenantId: string; brandId: string; shopDomain: string; currency: string }, window: { from: Date; to: Date }, authoritative: AdminOrder[]) {
  const T = { tenantId: store.tenantId };
  const local = await withScope(pool, T, c => c.query(`SELECT external_order_id, financial_status, total_minor::text, refunded_minor::text, cancelled_at FROM oge.orders WHERE store_ref=$1 AND ordered_at >= $2 AND ordered_at < $3`,
    [store.shopDomain, window.from, window.to]).then(r => new Map(r.rows.map(x => [x.external_order_id as string, x]))));
  const details: unknown[] = []; let missing = 0, mismatched = 0;
  const seen = new Set<string>();
  for (const a of authoritative) {
    const ext = a.id.replace(/^gid:\/\/shopify\/Order\//, ''); seen.add(ext);
    const want = { status: a.displayFinancialStatus.toLowerCase(), total: toMinor(a.totalPriceSet.shopMoney.amount, store.currency), refunded: toMinor(a.totalRefundedSet.shopMoney.amount, store.currency), cancelled: !!a.cancelledAt };
    const l = local.get(ext);
    if (!l) {
      missing++; details.push({ ext, issue: 'missing_locally' });
      // backfill through the inbox: provenance = our authenticated Admin read
      const body = Buffer.from(JSON.stringify({ id: ext, name: a.name, created_at: a.createdAt, updated_at: a.updatedAt, financial_status: want.status, cancelled_at: a.cancelledAt, test: a.test, currency: store.currency,
        total_price: a.totalPriceSet.shopMoney.amount, refunds: want.refunded ? [{ transactions: [{ kind: 'refund', status: 'success', amount: a.totalRefundedSet.shopMoney.amount }] }] : [] }));
      const r = await ingest(pool, T, { provider: 'shopify-admin', providerAccountRef: store.shopDomain, eventId: `admin:${ext}:${a.updatedAt}`, topic: 'orders/reconcile', body });
      if (r.status === 'ACCEPTED') await withScope(pool, T, c => applyOrder(c, store, parseOrder(JSON.parse(body.toString()), store.currency), r.inboxId!));
      continue;
    }
    if (l.financial_status !== want.status || BigInt(l.total_minor) !== BigInt(want.total) || BigInt(l.refunded_minor) !== BigInt(want.refunded) || !!l.cancelled_at !== want.cancelled) {
      mismatched++; details.push({ ext, issue: 'mismatch', local: { s: l.financial_status, t: l.total_minor, r: l.refunded_minor, c: !!l.cancelled_at }, authoritative: want });
    }
  }
  const extra = [...local.keys()].filter(k => !seen.has(k)); for (const k of extra) details.push({ ext: k, issue: 'extra_locally' });
  await withScope(pool, T, async c => {
    await c.query(`INSERT INTO oge.order_reconciliations(tenant_id, brand_id, store_id, window_from, window_to, authoritative_count, local_count, missing_locally, mismatched, extra_locally, details) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
      [store.tenantId, store.brandId, store.id, window.from, window.to, authoritative.length, local.size, missing, mismatched, extra.length, JSON.stringify(details)]);
    await c.query(`UPDATE oge.orders SET reconciled_at=now() WHERE store_ref=$1 AND external_order_id = ANY($2::text[])`, [store.shopDomain, [...seen].filter(x => local.has(x))]);
  });
  return { missing, mismatched, extra: extra.length, details };
}
