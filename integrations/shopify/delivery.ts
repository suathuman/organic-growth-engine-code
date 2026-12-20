/**
 * One verified Shopify delivery end to end: existing pipeline (resolve → HMAC → inbox → order) + order lines/extras + attribution.
 * Idempotent: duplicates/replays never reach the apply steps; stale (out-of-order) states change nothing.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { attributeOrder } from '../../engines/sales-attribution/attribution.js';
import { receiveShopifyOrderWebhook, type PipelineResult } from './orders.js';
import { applyExtras, parseExtras } from './order-extras.js';

export async function receiveShopifyDelivery(pool: Pool, o: Parameters<typeof receiveShopifyOrderWebhook>[1]): Promise<PipelineResult & { extras?: 'applied' | 'skipped' | 'error' }> {
  const r = await receiveShopifyOrderWebhook(pool, o);
  if (!r.ok || (r.applied !== 'inserted' && r.applied !== 'updated')) return r;
  const shop = String(Object.entries(o.headers).find(([k]) => k.toLowerCase() === 'x-shopify-shop-domain')?.[1]).toLowerCase();
  const st = (await pool.query(`SELECT * FROM oge.resolve_store($1)`, [shop])).rows[0];
  if (!st) return { ...r, extras: 'skipped' };
  try {
    const body = JSON.parse(o.rawBody.toString('utf8')) as Record<string, unknown>;
    const parsed = parseExtras(body, String(st.shop_currency).trim());
    await withScope(pool, { tenantId: st.tenant_id }, async c => {
      const cur = (await c.query(`SELECT source_inbox_id, source_updated_at FROM oge.orders WHERE tenant_id=$1 AND store_ref=$2 AND external_order_id=$3`, [st.tenant_id, shop, String(body.id)])).rows[0];
      if (!cur) return;
      const id = await applyExtras(c, { tenantId: st.tenant_id, shopDomain: shop }, String(body.id), parsed, Number(cur.source_inbox_id), (cur.source_updated_at as Date).toISOString());
      if (id) await attributeOrder(c, id);
    });
    return { ...r, extras: 'applied' };
  } catch { return { ...r, extras: 'error' }; }
}
