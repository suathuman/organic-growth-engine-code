/**
 * Shopify webhook → orders pipeline (Directive 003 §6, audit M-5) on real PG with fixture payloads shaped like Shopify's REST
 * webhooks. NOT live: field names must be re-verified against a real store (B5).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, asOperator } from '../helpers/db.js';
import { receiveShopifyOrderWebhook, reconcile, toMinor } from '../../integrations/shopify/orders.js';
import { kpis } from '../../engines/sales-attribution/kpi.js';

let pool: Pool; let S: { tenantId: string; brandId: string }; let storeId = '';
const SHOP = `oge-test-${randomUUID().slice(0, 8)}.myshopify.com`, OTHER = `other-${randomUUID().slice(0, 8)}.myshopify.com`;
const SECRETS: Record<string, string> = {}; const T = () => ({ tenantId: S.tenantId });
const NOW = new Date();
const send = (shop: string, topic: string, payload: object, o: { secretShop?: string; eventId?: string } = {}) => {
  const body = Buffer.from(JSON.stringify(payload));
  const hmac = crypto.createHmac('sha256', SECRETS[o.secretShop ?? shop] ?? 'nope').update(body).digest('base64');
  return receiveShopifyOrderWebhook(pool, { rawBody: body, now: () => NOW, secretFor: ref => { const s = Object.entries(SECRETS).find(([k]) => ref.includes(k)); if (!s) throw new Error('no secret'); return s[1]; },
    headers: { 'x-shopify-hmac-sha256': hmac, 'x-shopify-shop-domain': shop, 'x-shopify-topic': topic, 'x-shopify-triggered-at': NOW.toISOString(), 'x-shopify-webhook-id': randomUUID(), 'x-shopify-event-id': o.eventId ?? randomUUID() } });
};
const order = (id: number, over: Record<string, unknown> = {}) => ({ id, name: `#${id}`, created_at: new Date(NOW.getTime() - 3600_000).toISOString(), updated_at: new Date(NOW.getTime() - 3000_000).toISOString(),
  financial_status: 'paid', cancelled_at: null, test: false, currency: 'USD', total_price: '59.00', total_price_set: { shop_money: { amount: '59.00', currency_code: 'USD' } }, refunds: [], ...over });
const row = (id: number) => withScope(pool, T(), c => c.query(`SELECT financial_status, total_minor::int, refunded_minor::int, cancelled_at IS NOT NULL AS cancelled, is_test, attributed_publication_id FROM oge.orders WHERE external_order_id=$1`, [String(id)]).then(r => r.rows[0]));

beforeAll(async () => {
  pool = appPool(4); S = await freshBrand(pool, 'shop');
  SECRETS[SHOP] = crypto.randomBytes(32).toString('hex'); SECRETS[OTHER] = crypto.randomBytes(32).toString('hex');
  storeId = await asOperator(T(), c => c.query(`INSERT INTO oge.store_connections(tenant_id, brand_id, platform, shop_domain, webhook_secret_ref, api_version, shop_currency) VALUES ($1,$2,'shopify',$3,$4,'2026-01','USD') RETURNING id`,
    [S.tenantId, S.brandId, SHOP, `keychain:oge/shopify/${SHOP}/webhook`]).then(r => r.rows[0].id));
  const o = await freshBrand(pool, 'shop-o');
  await asOperator({ tenantId: o.tenantId }, c => c.query(`INSERT INTO oge.store_connections(tenant_id, brand_id, platform, shop_domain, webhook_secret_ref, api_version, shop_currency) VALUES ($1,$2,'shopify',$3,$4,'2026-01','USD')`,
    [o.tenantId, o.brandId, OTHER, `keychain:oge/shopify/${OTHER}/webhook`]));
});
afterAll(async () => { await pool.end(); });

describe('authentication + store binding (M-5)', () => {
  it('unknown shop refused before any verification; brand sessions cannot register stores', async () => {
    expect(await send('nobody-x.myshopify.com', 'orders/paid', order(1))).toEqual({ stage: 'resolve', ok: false, reason: 'UNKNOWN_SHOP' });
    await expect(withScope(pool, S, c => c.query(`INSERT INTO oge.store_connections(tenant_id, brand_id, platform, shop_domain, webhook_secret_ref, api_version, shop_currency) VALUES ($1,$2,'shopify','x1.myshopify.com','keychain:oge/shopify/x1.myshopify.com/webhook','2026-01','USD')`, [S.tenantId, S.brandId]))).rejects.toThrow(/permission denied/);   // 0035: store registration is an operator act
  });
  it('a body signed with ANOTHER shop’s secret but claiming our domain is rejected', async () => {
    expect(await send(SHOP, 'orders/paid', order(2), { secretShop: OTHER })).toMatchObject({ stage: 'verify', ok: false, reason: 'BAD_SIGNATURE' });
  });
});

describe('order lifecycle', () => {
  it('paid order inserted once; redelivery is a DUPLICATE (never re-applied)', async () => {
    const ev = randomUUID();
    expect(await send(SHOP, 'orders/paid', order(1001), { eventId: ev })).toMatchObject({ ok: true, ingest: 'ACCEPTED', applied: 'inserted' });
    expect(await send(SHOP, 'orders/paid', order(1001), { eventId: ev })).toMatchObject({ ok: true, ingest: 'DUPLICATE' });
    expect(await row(1001)).toMatchObject({ financial_status: 'paid', total_minor: 5900, refunded_minor: 0, cancelled: false });
  });
  it('out-of-order: an older state arriving after a newer one is ignored', async () => {
    await send(SHOP, 'orders/create', order(1002, { financial_status: 'paid', updated_at: new Date(NOW.getTime() - 1000_000).toISOString() }));
    expect(await send(SHOP, 'orders/updated', order(1002, { financial_status: 'pending', updated_at: new Date(NOW.getTime() - 2000_000).toISOString() }))).toMatchObject({ applied: 'stale_ignored' });
    expect((await row(1002)).financial_status).toBe('paid');
  });
  it('refunds: partial then full; cancellation and test orders recorded; KPIs exclude them', async () => {
    await send(SHOP, 'orders/paid', order(1003));
    expect(await send(SHOP, 'refunds/create', { order_id: 1003, transactions: [{ kind: 'refund', status: 'success', amount: '10.00' }, { kind: 'refund', status: 'failure', amount: '49.00' }] })).toMatchObject({ applied: 'refund_applied' });
    expect(await row(1003)).toMatchObject({ financial_status: 'partially_refunded', refunded_minor: 1000 });
    await send(SHOP, 'refunds/create', { order_id: 1003, transactions: [{ kind: 'refund', status: 'success', amount: '49.00' }] });
    expect(await row(1003)).toMatchObject({ financial_status: 'refunded', refunded_minor: 5900 });
    await send(SHOP, 'orders/cancelled', order(1004, { cancelled_at: NOW.toISOString(), updated_at: NOW.toISOString() }));
    await send(SHOP, 'orders/paid', order(1005, { test: true }));
    expect((await row(1004)).cancelled).toBe(true); expect((await row(1005)).is_test).toBe(true);
    const d1 = (await kpis(pool, T(), new Date(NOW.getTime() + 1000))).windows.find(w => w.window === '1d')!;
    expect(d1.genuinePaidOrders).toBe(2); // 1001, 1002 — not the refunded 1003, cancelled 1004 or test 1005
  });
  it('attribution only from OGE tracking of THIS brand; currency and precision are strict', async () => {
    const pub = randomUUID();
    await send(SHOP, 'orders/paid', order(1006, { landing_site: `/products/x?utm_source=instagram&utm_content=oge-${pub}` }));
    expect((await row(1006)).attributed_publication_id).toBeNull(); // unknown publication id → not attributed
    expect(await send(SHOP, 'orders/paid', order(1007, { currency: 'EUR' }))).toMatchObject({ ok: true, parseError: expect.stringMatching(/currency/) });
    expect(await row(1007)).toBeUndefined();
    expect(toMinor('59.90', 'USD')).toBe(5990); expect(toMinor('1000', 'JPY')).toBe(1000); expect(toMinor('1.234', 'KWD')).toBe(1234);
    expect(() => toMinor('10.005', 'USD')).toThrow(/precision/); expect(() => toMinor('1e3', 'USD')).toThrow(/malformed/);
  });
});

describe('reconciliation against authoritative Admin records', () => {
  it('missing orders are backfilled through the inbox (verified provenance); mismatches and extras recorded', async () => {
    const adm = (id: number, status: string, total: string, refunded = '0.00') => ({ id: `gid://shopify/Order/${id}`, name: `#${id}`, createdAt: new Date(NOW.getTime() - 3600_000).toISOString(), updatedAt: NOW.toISOString(),
      displayFinancialStatus: status.toUpperCase(), cancelledAt: null, test: false, totalPriceSet: { shopMoney: { amount: total, currencyCode: 'USD' } }, totalRefundedSet: { shopMoney: { amount: refunded } } });
    const r = await reconcile(pool, { id: storeId, tenantId: S.tenantId, brandId: S.brandId, shopDomain: SHOP, currency: 'USD' }, { from: new Date(NOW.getTime() - 86_400_000), to: new Date(NOW.getTime() + 1000) },
      [adm(1001, 'paid', '59.00'), adm(1002, 'paid', '59.00'), adm(1003, 'partially_refunded', '59.00', '10.00'), adm(2001, 'paid', '120.00')]);
    expect(r.missing).toBe(1); expect(r.mismatched).toBe(1); // 1003 is fully refunded locally vs partial at Shopify
    expect(r.extra).toBeGreaterThanOrEqual(1);              // 1004/1005/1006 not in the authoritative list given
    expect(await row(2001)).toMatchObject({ financial_status: 'paid', total_minor: 12000 });
    const prov = await withScope(pool, T(), c => c.query(`SELECT i.provider FROM oge.orders o JOIN oge.inbox i ON i.id=o.source_inbox_id WHERE o.external_order_id='2001'`).then(x => x.rows[0].provider));
    expect(prov).toBe('shopify-admin');
  });
});
