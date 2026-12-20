/**
 * Order lines + commerce extras (tax, shipping charged, discount codes, landing/referring site) parsed from the SAME verified
 * order payload (REST webhook shape; the Admin sync converts GraphQL into this shape before ingesting). Written only after the
 * order itself was applied from that payload, and only when the payload is not older than what is stored.
 */
import type { Client } from '../../infrastructure/database/db.js';
import { toMinor } from './orders.js';

export interface ParsedExtras {
  lines: { lineRef: string; variantRef: string | null; productRef: string | null; sku: string | null; quantity: number; unitPriceMinor: number | null }[];
  taxMinor: number | null; shippingChargedMinor: number | null; discountCodes: string[]; landingSite: string | null; referringSite: string | null;
}
const shopAmount = (set: unknown, plain: unknown): unknown => (set as { shop_money?: { amount?: unknown } } | undefined)?.shop_money?.amount ?? plain;
const ref = (v: unknown): string | null => (typeof v === 'string' || typeof v === 'number') && String(v).length > 0 && String(v).length <= 64 ? String(v) : null;

export function parseExtras(o: Record<string, unknown>, currency: string): ParsedExtras {
  const lines: ParsedExtras['lines'] = [];
  for (const l of (Array.isArray(o.line_items) ? o.line_items : []) as Record<string, unknown>[]) {
    const lineRef = ref(l.id); const q = l.quantity;
    if (!lineRef || typeof q !== 'number' || !Number.isInteger(q) || q < 0) throw new Error('malformed line item');
    const price = shopAmount(l.price_set, l.price);
    lines.push({ lineRef, variantRef: ref(l.variant_id), productRef: ref(l.product_id), sku: typeof l.sku === 'string' ? l.sku.slice(0, 120) : null, quantity: q, unitPriceMinor: price === undefined ? null : toMinor(price, currency) });
  }
  const tax = shopAmount(o.total_tax_set, o.total_tax);
  let ship: number | null = null;
  const ts = (o.total_shipping_price_set as { shop_money?: { amount?: unknown } } | undefined)?.shop_money?.amount;
  if (ts !== undefined) ship = toMinor(ts, currency);
  else if (Array.isArray(o.shipping_lines)) { ship = 0; for (const s of o.shipping_lines as Record<string, unknown>[]) ship += toMinor(shopAmount(s.price_set, s.price), currency); }
  const codes = (Array.isArray(o.discount_codes) ? o.discount_codes : []).map(d => String((d as { code?: unknown }).code ?? d).trim().toUpperCase()).filter(Boolean);
  return { lines, taxMinor: tax === undefined || tax === null ? null : toMinor(tax, currency), shippingChargedMinor: ship, discountCodes: [...new Set(codes)],
    landingSite: typeof o.landing_site === 'string' ? o.landing_site.slice(0, 2000) : null, referringSite: typeof o.referring_site === 'string' ? o.referring_site.slice(0, 2000) : null };
}

/** Upserts lines/extras for an order whose currently stored state came from `inboxId`/`updatedAt`. Returns the order uuid. */
export async function applyExtras(c: Client, store: { tenantId: string; shopDomain: string }, externalOrderId: string, x: ParsedExtras, inboxId: number, updatedAt: string): Promise<string | null> {
  const ord = (await c.query(`SELECT id, brand_id FROM oge.orders WHERE tenant_id=$1 AND store_ref=$2 AND external_order_id=$3`, [store.tenantId, store.shopDomain, externalOrderId])).rows[0];
  if (!ord) return null;
  for (const l of x.lines)
    await c.query(`INSERT INTO oge.order_lines(tenant_id, brand_id, order_id, line_ref, variant_ref, product_ref, sku, quantity, unit_price_minor, source_inbox_id, source_updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (tenant_id, order_id, line_ref) DO UPDATE SET variant_ref=EXCLUDED.variant_ref, product_ref=EXCLUDED.product_ref, sku=EXCLUDED.sku, quantity=EXCLUDED.quantity,
        unit_price_minor=EXCLUDED.unit_price_minor, source_inbox_id=EXCLUDED.source_inbox_id, source_updated_at=EXCLUDED.source_updated_at
      WHERE oge.order_lines.source_updated_at <= EXCLUDED.source_updated_at`, [store.tenantId, ord.brand_id, ord.id, l.lineRef, l.variantRef, l.productRef, l.sku, l.quantity, l.unitPriceMinor, inboxId, updatedAt]);
  // lines absent from a newer full payload were removed from the order (no DELETE privilege: quantity 0)
  await c.query(`UPDATE oge.order_lines SET quantity=0, source_inbox_id=$4, source_updated_at=$3 WHERE tenant_id=$1 AND order_id=$2 AND source_updated_at < $3 AND NOT (line_ref = ANY($5::text[]))`,
    [store.tenantId, ord.id, updatedAt, inboxId, x.lines.map(l => l.lineRef)]);
  await c.query(`INSERT INTO oge.order_extras(tenant_id, brand_id, order_id, tax_minor, shipping_charged_minor, discount_codes, landing_site, referring_site, source_inbox_id, source_updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (tenant_id, order_id) DO UPDATE SET tax_minor=EXCLUDED.tax_minor, shipping_charged_minor=EXCLUDED.shipping_charged_minor, discount_codes=EXCLUDED.discount_codes,
      landing_site=EXCLUDED.landing_site, referring_site=EXCLUDED.referring_site, source_inbox_id=EXCLUDED.source_inbox_id, source_updated_at=EXCLUDED.source_updated_at
    WHERE oge.order_extras.source_updated_at <= EXCLUDED.source_updated_at`, [store.tenantId, ord.brand_id, ord.id, x.taxMinor, x.shippingChargedMinor, x.discountCodes, x.landingSite, x.referringSite, inboxId, updatedAt]);
  return ord.id as string;
}
