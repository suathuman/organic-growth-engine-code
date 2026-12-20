/** Test helpers for commerce tests: stores, signed Shopify deliveries (real HMAC), publications, order payload builder. */
import { asOperator } from './db.js';
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { receiveShopifyDelivery } from '../../integrations/shopify/delivery.js';

export interface TestStore { id: string; shop: string; secret: string; currency: string; tenantId: string; brandId: string }
export const NOW = new Date('2026-11-28T12:00:00Z');
const SECRETS = new Map<string, string>();
export const secretFor = (ref: string): string => { for (const [shop, s] of SECRETS) if (ref.includes(shop)) return s; throw new Error('no secret'); };

export async function makeStore(pool: Pool, S: { tenantId: string; brandId: string }, currency = 'USD', label = 'st'): Promise<TestStore> {
  const shop = `${label}-${randomUUID().slice(0, 8)}.myshopify.com`; const secret = crypto.randomBytes(32).toString('hex'); SECRETS.set(shop, secret);
  const id = await asOperator({ tenantId: S.tenantId }, c => c.query(`INSERT INTO oge.store_connections(tenant_id, brand_id, platform, shop_domain, webhook_secret_ref, admin_token_ref, api_version, shop_currency) VALUES ($1,$2,'shopify',$3,$4,$5,'2026-01',$6) RETURNING id`,
    [S.tenantId, S.brandId, shop, `keychain:oge/shopify/${shop}/webhook`, `keychain:oge/shopify/${shop}/admin`, currency]).then(r => r.rows[0].id as string));
  return { id, shop, secret, currency, tenantId: S.tenantId, brandId: S.brandId };
}
export const signedHeaders = (st: { shop: string; secret: string }, topic: string, body: Buffer, o: { eventId?: string; webhookId?: string; at?: Date; secret?: string } = {}) => ({
  'x-shopify-hmac-sha256': crypto.createHmac('sha256', o.secret ?? st.secret).update(body).digest('base64'), 'x-shopify-shop-domain': st.shop, 'x-shopify-topic': topic,
  'x-shopify-triggered-at': (o.at ?? NOW).toISOString(), 'x-shopify-webhook-id': o.webhookId ?? randomUUID(), 'x-shopify-event-id': o.eventId ?? randomUUID(), 'content-type': 'application/json' });
export const deliver = (pool: Pool, st: TestStore, topic: string, payload: object, o: { eventId?: string } = {}) => {
  const body = Buffer.from(JSON.stringify(payload));
  return receiveShopifyDelivery(pool, { rawBody: body, now: () => NOW, secretFor, headers: signedHeaders(st, topic, body, o) });
};
let seq = 5_000_000;
export const nextId = () => ++seq;
export interface OrderOpts { id?: number; createdAt?: string; updatedAt?: string; status?: string; cancelled?: boolean; test?: boolean; total?: string; tax?: string | null; currency?: string;
  lines?: { id?: number; variant: number; qty: number; price?: string }[]; codes?: string[]; landing?: string; refunds?: string[] }
export function orderBody(o: OrderOpts = {}) {
  const id = o.id ?? nextId(); const created = o.createdAt ?? '2026-11-20T10:00:00Z'; const cur = o.currency ?? 'USD'; const total = o.total ?? '100.00';
  return { id, name: `#${id}`, created_at: created, updated_at: o.updatedAt ?? created, financial_status: o.status ?? 'paid', cancelled_at: o.cancelled ? (o.updatedAt ?? created) : null, test: o.test ?? false,
    currency: cur, total_price: total, total_price_set: { shop_money: { amount: total, currency_code: cur } },
    ...(o.tax !== null && { total_tax: o.tax ?? '0.00' }), discount_codes: (o.codes ?? []).map(code => ({ code })), ...(o.landing && { landing_site: o.landing }),
    line_items: (o.lines ?? [{ variant: 111, qty: 1 }]).map((l, i) => ({ id: l.id ?? id * 10 + i, variant_id: l.variant, product_id: 900 + l.variant, quantity: l.qty, price: l.price ?? '50.00', sku: `SKU-${l.variant}` })),
    refunds: (o.refunds ?? []).map(a => ({ transactions: [{ kind: 'refund', status: 'success', amount: a }] })) };
}
export async function makePublication(pool: Pool, S: { tenantId: string; brandId: string }): Promise<string> {
  return withScope(pool, S, async c => {
    const man = await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,'{}',$4) RETURNING id`, [S.tenantId, S.brandId, crypto.randomBytes(32).toString('hex'), crypto.randomBytes(32).toString('hex')]);
    return (await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state) VALUES ($1,$2,$3,'DRAFT') RETURNING id`, [S.tenantId, S.brandId, man.rows[0].id])).rows[0].id as string;
  });
}
export const orderRow = (pool: Pool, S: { tenantId: string; brandId?: string }, ext: number | string) =>
  withScope(pool, S, c => c.query(`SELECT * FROM oge.orders WHERE external_order_id=$1`, [String(ext)]).then(r => r.rows[0]));
