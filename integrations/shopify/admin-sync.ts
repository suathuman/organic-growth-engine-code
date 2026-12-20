/**
 * Admin-API reconciliation job (provider `shopify-admin`). Every authoritative order we read is first written to the inbox as a
 * `shopify-admin` event (so provenance stays "ACCEPTED inbox event"), then applied:
 *   - unknown order           → inserted (backfill)
 *   - same/older local state  → corrected to the authoritative values (refunds may go DOWN: Admin API wins over webhook arithmetic)
 *   - local state is NEWER    → untouched (a webhook arrived after our read); counted as local_newer
 * Also writes lines/extras, attribution, and payment-fee cost entries (only when the API returns transaction fees — absent fees stay UNKNOWN).
 * Resumable: `store_sync_state.watermark` = max Order.updatedAt fully applied; the next run asks `updated_at:>=watermark` (inclusive;
 * idempotent event ids make the overlap harmless). Variant unit costs are synced separately (`syncVariantCogs`).
 */
import crypto from 'node:crypto';
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { ingest } from '../../infrastructure/queues/inbox.js';
import { attributeOrder } from '../../engines/sales-attribution/attribution.js';
import { applyOrder, parseOrder, toMinor, type OrderState } from './orders.js';
import { applyExtras, parseExtras } from './order-extras.js';
import { fetchOrdersPage, fetchVariantUnitCosts, type AdminOrderFull, type ShopifyAdminClient } from './admin-client.js';

export interface SyncStore { id: string; tenantId: string; brandId: string; shopDomain: string; currency: string }
export const gidTail = (gid: string): string => { const m = /\/(\d+)(?:\?.*)?$/.exec(gid); if (!m) throw new Error('unexpected gid'); return m[1]!; };

const STATUS: Record<string, string> = { PENDING: 'pending', AUTHORIZED: 'authorized', PARTIALLY_PAID: 'partially_paid', PAID: 'paid', PARTIALLY_REFUNDED: 'partially_refunded', REFUNDED: 'refunded', VOIDED: 'voided', EXPIRED: 'voided' };

/** GraphQL order → the REST-shaped body that parseOrder/parseExtras understand. Strict: unknown status or currency mismatch throws. */
export function adminOrderToBody(o: AdminOrderFull, shopCurrency: string): Record<string, unknown> {
  const status = STATUS[o.displayFinancialStatus]; if (!status) throw new Error(`unknown displayFinancialStatus ${o.displayFinancialStatus}`);
  if (o.currencyCode !== shopCurrency) throw new Error(`order currency ${o.currencyCode} ≠ shop currency ${shopCurrency}`);
  const refunded = o.totalRefundedSet.shopMoney.amount;
  const v = o.customerJourneySummary?.lastVisit;
  let landing: string | null = v?.landingPage ?? null;
  if (v?.utmParameters) {
    const u = new URL(landing ?? '/', 'https://shop.invalid'); for (const [k, val] of Object.entries(v.utmParameters)) if (val) u.searchParams.set(`utm_${k}`, val);
    landing = `${u.pathname}${u.search}`;
  }
  return {
    id: gidTail(o.id), name: o.name, created_at: o.createdAt, updated_at: o.updatedAt, financial_status: status, cancelled_at: o.cancelledAt, test: o.test, currency: o.currencyCode,
    presentment_currency: o.presentmentCurrencyCode, total_price: o.totalPriceSet.shopMoney.amount, total_tax: o.totalTaxSet?.shopMoney.amount,
    ...(o.totalShippingPriceSet && { total_shipping_price_set: { shop_money: { amount: o.totalShippingPriceSet.shopMoney.amount } } }),
    refunds: toMinor(refunded, shopCurrency) > 0 ? [{ transactions: [{ kind: 'refund', status: 'success', amount: refunded }] }] : [],
    discount_codes: o.discountCodes.map(code => ({ code })), landing_site: landing, referring_site: v?.referrerUrl ?? null,
    line_items: o.lineItems.nodes.map(l => ({ id: gidTail(l.id), variant_id: l.variant ? gidTail(l.variant.id) : null, product_id: l.variant?.product ? gidTail(l.variant.product.id) : null,
      sku: l.variant?.sku ?? null, quantity: l.quantity, ...(l.originalUnitPriceSet && { price: l.originalUnitPriceSet.shopMoney.amount }) })),
    admin_transactions: o.transactions.map(t => ({ id: t.id, kind: t.kind, status: t.status, processed_at: t.processedAt, fees: t.fees.map(f => ({ type: f.type, amount: f.amount.amount, currency: f.amount.currencyCode })) })),
  };
}

export type AdminApply = 'inserted' | 'corrected' | 'unchanged' | 'local_newer';
export async function applyAdminOrder(c: Client, store: SyncStore, s: OrderState, inboxId: number): Promise<AdminApply> {
  const key = [store.tenantId, store.shopDomain, s.externalId];
  const before = (await c.query(`SELECT financial_status, total_minor::text AS t, refunded_minor::text AS r, cancelled_at, is_test, source_updated_at FROM oge.orders WHERE tenant_id=$1 AND store_ref=$2 AND external_order_id=$3`, key)).rows[0];
  if (!before) { await applyOrder(c, store, s, inboxId); await c.query(`UPDATE oge.orders SET reconciled_at=now() WHERE tenant_id=$1 AND store_ref=$2 AND external_order_id=$3`, key); return 'inserted'; }
  if ((before.source_updated_at as Date).getTime() > Date.parse(s.updatedAt)) return 'local_newer';
  const same = before.financial_status === s.financialStatus && BigInt(before.t) === BigInt(s.totalMinor) && BigInt(before.r) === BigInt(s.refundedMinor) && (before.cancelled_at !== null) === (s.cancelledAt !== null) && before.is_test === s.isTest;
  const pub = s.publicationId ? (await c.query(`SELECT id FROM oge.publications WHERE id=$1 AND brand_id=$2`, [s.publicationId, store.brandId])).rows[0]?.id ?? null : null;
  await c.query(`UPDATE oge.orders SET financial_status=$4, cancelled_at=$5, is_test=$6, total_minor=$7, refunded_minor=$8, source_inbox_id=$9, source_updated_at=$10, reconciled_at=now(),
      attributed_publication_id=COALESCE(attributed_publication_id,$11), attribution_model=COALESCE(attribution_model,$12), attribution_source=COALESCE(attribution_source,$13)
    WHERE tenant_id=$1 AND store_ref=$2 AND external_order_id=$3 AND source_updated_at <= $10`,
    [...key, s.financialStatus, s.cancelledAt, s.isTest, s.totalMinor, s.refundedMinor, inboxId, s.updatedAt, pub, pub ? 'last_touch_utm' : null, pub ? s.attributionSource : null]);
  return same ? 'unchanged' : 'corrected';
}

export interface SyncResult { pages: number; seen: number; inserted: number; corrected: number; unchanged: number; localNewer: number; conflicts: number; rejected: { order: string; reason: string }[]; feeEntries: number; watermark: string | null }

export async function syncOrdersFromAdmin(pool: Pool, store: SyncStore, client: ShopifyAdminClient, o: { since?: Date; pageSize?: number; maxPages?: number; now?: () => Date } = {}): Promise<SyncResult> {
  const T = { tenantId: store.tenantId }; // tenant session: the inbox (provenance) is tenant-only by RLS; rows still carry brand_id explicitly
  const res: SyncResult = { pages: 0, seen: 0, inserted: 0, corrected: 0, unchanged: 0, localNewer: 0, conflicts: 0, rejected: [], feeEntries: 0, watermark: null };
  const st = await withScope(pool, T, c => c.query(`SELECT watermark FROM oge.store_sync_state WHERE store_id=$1 AND kind='orders_admin'`, [store.id]).then(r => r.rows[0]));
  const since = st?.watermark ?? o.since ?? new Date((o.now ?? (() => new Date()))().getTime() - 30 * 86_400_000);
  const from = since as Date; let after: string | null = null; let last: Date | null = null;
  for (let p = 0; p < (o.maxPages ?? 1000); p++) {
    const page = await fetchOrdersPage(client, { updatedSince: since, after, first: o.pageSize ?? 50 }); res.pages++;
    for (const ord of page.orders) {
      res.seen++;
      let body: Record<string, unknown>, state: OrderState;
      try { body = adminOrderToBody(ord, store.currency); state = parseOrder(body, store.currency); } catch (e) { res.rejected.push({ order: ord.id, reason: String((e as Error).message).slice(0, 160) }); continue; }
      const raw = Buffer.from(JSON.stringify(body));
      const ing = await ingest(pool, { tenantId: store.tenantId }, { provider: 'shopify-admin', providerAccountRef: store.shopDomain, eventId: `admin:${state.externalId}:${state.updatedAt}`, topic: 'orders/reconcile', body: raw });
      if (ing.status === 'CONFLICT' || ing.status === 'QUARANTINED') { res.conflicts++; continue; }
      const inboxId = ing.inboxId!;
      const applied = await withScope(pool, T, async c => {
        const a = await applyAdminOrder(c, store, state, inboxId);
        if (a !== 'local_newer') {
          const id = await applyExtras(c, { tenantId: store.tenantId, shopDomain: store.shopDomain }, state.externalId, parseExtras(body, store.currency), inboxId, state.updatedAt);
          if (id) {
            res.feeEntries += await recordTransactionFees(c, store, id, ord, inboxId);
            await attributeOrder(c, id);
          }
        }
        return a;
      });
      if (applied === 'inserted') res.inserted++; else if (applied === 'corrected') res.corrected++; else if (applied === 'unchanged') res.unchanged++; else res.localNewer++;
      const u = new Date(ord.updatedAt); if (!last || u > last) last = u;
    }
    if (last) await withScope(pool, T, c => c.query(`INSERT INTO oge.store_sync_state(tenant_id, brand_id, store_id, kind, watermark, last_run_at, last_status) VALUES ($1,$2,$3,'orders_admin',$4,now(),'partial')
      ON CONFLICT (tenant_id, store_id, kind) DO UPDATE SET watermark=GREATEST(oge.store_sync_state.watermark, EXCLUDED.watermark), last_run_at=now(), last_status='partial', updated_at=now()`, [store.tenantId, store.brandId, store.id, last]));
    if (!page.hasNextPage) break; after = page.endCursor;
  }
  res.watermark = last?.toISOString() ?? (st?.watermark as Date | undefined)?.toISOString() ?? null;
  await withScope(pool, T, async c => {
    await c.query(`UPDATE oge.store_sync_state SET last_status='ok', last_run_at=now() WHERE store_id=$1 AND kind='orders_admin'`, [store.id]);
    await c.query(`INSERT INTO oge.order_reconciliations(tenant_id, brand_id, store_id, window_from, window_to, authoritative_count, local_count, missing_locally, mismatched, extra_locally, details) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10::jsonb)`,
      [store.tenantId, store.brandId, store.id, from, last ?? from, res.seen, res.seen - res.inserted, res.inserted, res.corrected, JSON.stringify({ source: 'admin_sync', rejected: res.rejected, conflicts: res.conflicts, localNewer: res.localNewer, extra_locally: 'not_evaluated' })]);
  });
  return res;
}

async function recordTransactionFees(c: Client, store: SyncStore, orderId: string, ord: AdminOrderFull, inboxId: number): Promise<number> {
  let n = 0;
  for (const t of ord.transactions) {
    if (t.status !== 'SUCCESS' || !['SALE', 'CAPTURE'].includes(t.kind) || !t.fees.length) continue; // no fee data ⇒ stays UNKNOWN
    const byCur = new Map<string, bigint>();
    for (const f of t.fees) byCur.set(f.amount.currencyCode, (byCur.get(f.amount.currencyCode) ?? 0n) + BigInt(toMinor(f.amount.amount, f.amount.currencyCode)));
    for (const [cur, amt] of byCur) {
      const r = await c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, store_id, kind, order_id, amount_minor, currency, valid_from, provenance, source_inbox_id, source_ref)
        VALUES ($1,$2,$3,'payment_fee',$4,$5,$6,$7,'shopify_admin',$8,$9) ON CONFLICT DO NOTHING`, [store.tenantId, store.brandId, store.id, orderId, amt.toString(), cur, t.processedAt ?? ord.updatedAt, inboxId, `fee:${t.id}:${cur}`]);
      n += r.rowCount ?? 0;
    }
  }
  return n;
}

/**
 * Copies Shopify InventoryItem.unitCost per variant into product_cogs (provenance shopify_admin) valid FROM THE SYNC INSTANT — Shopify attests
 * the cost only as of now. `backdate` optionally records the same amount for an earlier span as an explicit OPERATOR assertion
 * (provenance operator_declared), so older orders never read as "verified". Operator-declared open entries win and are skipped.
 */
export async function syncVariantCogs(pool: Pool, store: SyncStore, client: ShopifyAdminClient, o: { backdate?: { from: Date; declaredBy: string }; now?: () => Date } = {}) {
  const T = { tenantId: store.tenantId }; // tenant session: the inbox (provenance) is tenant-only by RLS; rows still carry brand_id explicitly
  const now = (o.now ?? (() => new Date()))();
  const variants = await withScope(pool, T, c => c.query(`SELECT DISTINCT l.variant_ref FROM oge.order_lines l JOIN oge.orders ord ON ord.id=l.order_id WHERE ord.store_id=$1 AND l.variant_ref IS NOT NULL ORDER BY 1`, [store.id]).then(r => r.rows.map(x => x.variant_ref as string)));
  const costs = (await fetchVariantUnitCosts(client, variants.map(v => `gid://shopify/ProductVariant/${v}`))).filter(x => x.unitCost);
  const list = costs.map(x => ({ variant_id: gidTail(x.variantGid), amount: x.unitCost!.amount, currency: x.unitCost!.currencyCode })).sort((a, b) => a.variant_id.localeCompare(b.variant_id));
  const out = { variants: variants.length, withCost: list.length, inserted: 0, changed: 0, skippedOperatorDeclared: 0, unchanged: 0 };
  if (!list.length) return out;
  const raw = Buffer.from(JSON.stringify({ variants: list }));
  const ing = await ingest(pool, { tenantId: store.tenantId }, { provider: 'shopify-admin', providerAccountRef: store.shopDomain, eventId: `admin:cogs:${crypto.createHash('sha256').update(raw).digest('hex')}`, topic: 'variants/unit_cost', body: raw });
  if (ing.status === 'CONFLICT' || ing.status === 'QUARANTINED') throw new Error(`unit-cost event rejected: ${ing.status}`);
  await withScope(pool, T, async c => {
    for (const v of list) {
      const minor = toMinor(v.amount, v.currency);
      const cur = (await c.query(`SELECT id, amount_minor::text AS a, currency, provenance, valid_from FROM oge.cost_entries WHERE store_id=$1 AND kind='product_cogs' AND variant_ref=$2 AND valid_until IS NULL ORDER BY valid_from DESC LIMIT 1`, [store.id, v.variant_id])).rows[0];
      if (cur?.provenance === 'operator_declared') { out.skippedOperatorDeclared++; continue; }
      if (cur && BigInt(cur.a) === BigInt(minor) && String(cur.currency).trim() === v.currency) { out.unchanged++; continue; }
      let from = now;
      if (cur) { const closeAt = now > cur.valid_from ? now : new Date(cur.valid_from.getTime() + 1); await c.query(`UPDATE oge.cost_entries SET valid_until=$2 WHERE id=$1`, [cur.id, closeAt]); from = closeAt; out.changed++; } else out.inserted++;
      if (!cur && o.backdate && o.backdate.from < now) await c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, store_id, kind, variant_ref, amount_minor, currency, valid_from, valid_until, provenance, declared_by, source_ref)
        VALUES ($1,$2,$3,'product_cogs',$4,$5,$6,$7,$8,'operator_declared',$9,$10) ON CONFLICT DO NOTHING`, [store.tenantId, store.brandId, store.id, v.variant_id, minor, v.currency, o.backdate.from, now, o.backdate.declaredBy, `cogs-backdate:${v.variant_id}:${minor}:${v.currency}:${o.backdate.from.toISOString()}`]);
      await c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, store_id, kind, variant_ref, amount_minor, currency, valid_from, provenance, source_inbox_id, source_ref)
        VALUES ($1,$2,$3,'product_cogs',$4,$5,$6,$7,'shopify_admin',$8,$9) ON CONFLICT DO NOTHING`, [store.tenantId, store.brandId, store.id, v.variant_id, minor, v.currency, from, ing.inboxId, `cogs:${v.variant_id}:${minor}:${v.currency}:${from.toISOString()}`]);
    }
  });
  return out;
}
