/**
 * Shopify Admin GraphQL client + reconciliation job against a LOCAL FAKE server (real HTTP on loopback). The fake is shaped from the
 * author's recollection of the Admin GraphQL docs — UNVERIFIED against shopify.dev (see admin-client.ts header). No real network, no credentials.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { FakeShopifyAdmin } from '../fakes/fake-shopify-admin.js';
import { AdminApiError, ShopifyAdminClient, fetchOrdersPage, type AdminOrderFull } from '../../integrations/shopify/admin-client.js';
import { adminOrderToBody, syncOrdersFromAdmin, syncVariantCogs, type SyncStore } from '../../integrations/shopify/admin-sync.js';
import { deliver, makeStore, orderBody, orderRow, type TestStore } from '../helpers/commerce.js';
import { declareCost } from '../../engines/sales-attribution/costs.js';

const TOKEN = 'shpat_test_' + randomUUID().replace(/-/g, '');
let pool: Pool; let fake: FakeShopifyAdmin; let S: { tenantId: string; brandId: string }; let st: TestStore; let sync: SyncStore;
const money = (a: string, c = 'USD') => ({ shopMoney: { amount: a, currencyCode: c } });
let n = 9_000_000;
function gql(o: Partial<AdminOrderFull> & { num?: number; total?: string; refunded?: string; at?: string; variant?: number; fee?: string } = {}): AdminOrderFull {
  const num = o.num ?? ++n; const at = o.at ?? '2026-11-20T10:00:00Z';
  return { id: `gid://shopify/Order/${num}`, name: `#${num}`, createdAt: '2026-11-20T09:00:00Z', updatedAt: at, cancelledAt: null, test: false, displayFinancialStatus: 'PAID', currencyCode: 'USD', presentmentCurrencyCode: 'USD',
    totalPriceSet: money(o.total ?? '100.00'), totalRefundedSet: money(o.refunded ?? '0.00'), totalTaxSet: money('8.00'), totalShippingPriceSet: money('5.00'), discountCodes: [],
    customerJourneySummary: null, lineItems: { nodes: [{ id: `gid://shopify/LineItem/${num}1`, quantity: 2, originalUnitPriceSet: money('46.00'), variant: { id: `gid://shopify/ProductVariant/${o.variant ?? 777}`, sku: 'S', product: { id: 'gid://shopify/Product/55' } } }] },
    refunds: [], transactions: o.fee ? [{ id: `gid://shopify/OrderTransaction/${num}`, kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', processedAt: at, amountSet: money(o.total ?? '100.00'), fees: [{ type: 'PROCESSING', amount: { amount: o.fee, currencyCode: 'USD' } }] }] : [], ...o } as AdminOrderFull;
}
const client = (o: { maxAttempts?: number; token?: string } = {}) => new ShopifyAdminClient({ shopDomain: st.shop, apiVersion: '2026-01', token: () => o.token ?? TOKEN, loopbackEndpointForTests: fake.url, maxAttempts: o.maxAttempts, sleep: async ms => fake.advance(ms) });

beforeAll(async () => {
  pool = appPool(6); fake = new FakeShopifyAdmin(TOKEN); await fake.start();
  S = await freshBrand(pool, 'admin'); st = await makeStore(pool, S, 'USD', 'adm'); sync = { id: st.id, tenantId: S.tenantId, brandId: S.brandId, shopDomain: st.shop, currency: 'USD' };
});
afterAll(async () => { await fake.stop(); await pool.end(); });
beforeEach(() => { fake.orders = []; fake.faults = {}; fake.requests = []; fake.bucket.available = fake.bucket.max; fake.throttledCount = 0; });

describe('Admin GraphQL client (fake server, real HTTP)', () => {
  it('paginates by cursor in updatedAt order and sends the token only in the header', async () => {
    fake.orders = [5, 3, 1, 4, 2].map(i => gql({ num: 100 + i, at: `2026-11-2${i}T10:00:00Z` }));
    const c = client(); const seen: string[] = []; let after: string | null = null; let pages = 0;
    for (;;) { const p = await fetchOrdersPage(c, { updatedSince: new Date('2026-11-01T00:00:00Z'), after, first: 2 }); pages++; seen.push(...p.orders.map(o => o.id)); if (!p.hasNextPage) break; after = p.endCursor; }
    expect(pages).toBe(3); expect(seen).toEqual([1, 2, 3, 4, 5].map(i => `gid://shopify/Order/10${i}`));
    expect(fake.requests.every(r => r.token === TOKEN)).toBe(true);
  });
  it('THROTTLED (HTTP 200 + extensions.cost) is waited out using restoreRate, then succeeds', async () => {
    fake.orders = [gql()]; fake.faults.throttleNextN = 2; const c = client();
    const p = await fetchOrdersPage(c, { updatedSince: new Date('2026-11-01T00:00:00Z') });
    expect(p.orders).toHaveLength(1); expect(fake.throttledCount).toBe(2); expect(c.waits).toHaveLength(2); expect(c.waits.every(w => w >= 1 && w <= 30_000)).toBe(true);
  });
  it('HTTP 429 honours Retry-After; 503 backs off; both retried', async () => {
    fake.orders = [gql()]; fake.faults.http429Next = 1; fake.faults.http503Next = 1; const c = client();
    expect((await fetchOrdersPage(c, { updatedSince: new Date(0) })).orders).toHaveLength(1);
    expect(c.waits[0]).toBe(2000); expect(c.waits).toHaveLength(2);
  });
  it('persistent throttling gives up with THROTTLED; bad token fails fast (no retry) and never leaks the token', async () => {
    fake.faults.alwaysThrottle = true; const c = client({ maxAttempts: 3 });
    await expect(fetchOrdersPage(c, { updatedSince: new Date(0) })).rejects.toMatchObject({ code: 'THROTTLED' }); expect(fake.requests).toHaveLength(3);
    fake.faults = {}; fake.requests = [];
    const bad = client({ token: 'shpat_wrong_secret_value' });
    const e = await fetchOrdersPage(bad, { updatedSince: new Date(0) }).catch(x => x as AdminApiError);
    expect(e).toBeInstanceOf(AdminApiError); expect((e as AdminApiError).code).toBe('AUTH'); expect(fake.requests).toHaveLength(0); // rejected before the handler recorded it
    expect(JSON.stringify(e) + String((e as Error).message)).not.toContain('shpat_wrong_secret_value');
  });
  it('refuses non-loopback plain-http endpoints and malformed shop domains', () => {
    expect(() => new ShopifyAdminClient({ shopDomain: 'evil.example.com', apiVersion: '2026-01', token: () => 'x' })).toThrow();
    expect(() => new ShopifyAdminClient({ shopDomain: 'a.myshopify.com', apiVersion: '2026-01', token: () => 'x', loopbackEndpointForTests: 'http://10.0.0.1:80' })).toThrow();
  });
});

describe('reconciliation job (provider shopify-admin)', () => {
  it('backfills missing orders through the inbox with lines/extras/fees; second run is idempotent and resumes from the watermark', async () => {
    fake.orders = [gql({ num: 201, at: '2026-11-21T10:00:00Z', fee: '3.20' }), gql({ num: 202, at: '2026-11-22T10:00:00Z' }), gql({ num: 203, at: '2026-11-23T10:00:00Z', displayFinancialStatus: 'PARTIALLY_REFUNDED', refunded: '25.00' })];
    const r1 = await syncOrdersFromAdmin(pool, sync, client(), { since: new Date('2026-11-01T00:00:00Z'), pageSize: 2 });
    expect(r1).toMatchObject({ pages: 2, seen: 3, inserted: 3, corrected: 0, feeEntries: 1, conflicts: 0 }); expect(r1.watermark).toBe('2026-11-23T10:00:00.000Z');
    expect(await orderRow(pool, S, 203)).toMatchObject({ financial_status: 'partially_refunded', refunded_minor: '2500', total_minor: '10000' });
    const prov = await withScope(pool, { tenantId: S.tenantId }, c => c.query(`SELECT i.provider FROM oge.orders o JOIN oge.inbox i ON i.id=o.source_inbox_id WHERE o.external_order_id='201'`).then(r => r.rows[0].provider)); expect(prov).toBe('shopify-admin');
    const parts = await withScope(pool, S, async c => ({ lines: (await c.query(`SELECT l.variant_ref, l.quantity FROM oge.order_lines l JOIN oge.orders o ON o.id=l.order_id WHERE o.external_order_id='201'`)).rows,
      fee: (await c.query(`SELECT amount_minor::int a, provenance FROM oge.cost_entries WHERE kind='payment_fee' AND source_ref LIKE 'fee:%'`)).rows }));
    expect(parts.lines).toEqual([{ variant_ref: '777', quantity: 2 }]); expect(parts.fee).toEqual([{ a: 320, provenance: 'shopify_admin' }]);
    fake.requests = []; const r2 = await syncOrdersFromAdmin(pool, sync, client(), { pageSize: 50 });
    expect(r2).toMatchObject({ inserted: 0, corrected: 0, feeEntries: 0 }); expect(fake.requests[0]!.query).toContain("updated_at:>='2026-11-23T10:00:00.000Z'"); // inclusive overlap, harmless
    const recs = await withScope(pool, S, c => c.query(`SELECT missing_locally, mismatched FROM oge.order_reconciliations WHERE store_id=$1 ORDER BY created_at`, [st.id]).then(r => r.rows)); expect(recs[0]).toEqual({ missing_locally: 3, mismatched: 0 });
  });
  it('corrects drift: webhook-missed refund, DOUBLE-counted refund (goes down), refund that arrived before the order; leaves a newer local state alone', async () => {
    // 301: webhook saw the order paid; the refund webhook was lost
    await deliver(pool, st, 'orders/paid', orderBody({ id: 301, updatedAt: '2026-11-24T10:00:00Z' }));
    // 302: refund webhook delivered twice under different event ids → local over-counts
    await deliver(pool, st, 'orders/paid', orderBody({ id: 302, updatedAt: '2026-11-24T10:00:00Z' }));
    await deliver(pool, st, 'refunds/create', { order_id: 302, transactions: [{ kind: 'refund', status: 'success', amount: '20.00' }] });
    await deliver(pool, st, 'refunds/create', { order_id: 302, transactions: [{ kind: 'refund', status: 'success', amount: '20.00' }, { kind: 'refund', status: 'failure', amount: '1.00' }] });
    expect((await orderRow(pool, S, 302)).refunded_minor).toBe('4000');
    // 303: refund webhook raced ahead of the order webhook (ignored: no order yet), then paid arrived without the refund
    expect(await deliver(pool, st, 'refunds/create', { order_id: 303, transactions: [{ kind: 'refund', status: 'success', amount: '15.00' }] })).toMatchObject({ applied: 'stale_ignored' });
    await deliver(pool, st, 'orders/paid', orderBody({ id: 303, updatedAt: '2026-11-24T10:00:00Z' }));
    // 304: local is NEWER than the Admin read (webhook arrived after our query)
    await deliver(pool, st, 'orders/updated', orderBody({ id: 304, status: 'paid', cancelled: true, updatedAt: '2026-11-26T10:00:00Z' }));
    fake.orders = [gql({ num: 301, at: '2026-11-25T10:00:00Z', displayFinancialStatus: 'PARTIALLY_REFUNDED', refunded: '40.00' }),
      gql({ num: 302, at: '2026-11-25T10:00:00Z', displayFinancialStatus: 'PARTIALLY_REFUNDED', refunded: '20.00' }),
      gql({ num: 303, at: '2026-11-25T10:00:00Z', displayFinancialStatus: 'PARTIALLY_REFUNDED', refunded: '15.00' }),
      gql({ num: 304, at: '2026-11-25T12:00:00Z' })];
    const r = await syncOrdersFromAdmin(pool, sync, client(), { since: new Date('2026-11-24T00:00:00Z') });
    expect(r).toMatchObject({ corrected: 3, localNewer: 1, inserted: 0 });
    expect(await orderRow(pool, S, 301)).toMatchObject({ financial_status: 'partially_refunded', refunded_minor: '4000' });
    expect(await orderRow(pool, S, 302)).toMatchObject({ refunded_minor: '2000' });
    expect(await orderRow(pool, S, 303)).toMatchObject({ refunded_minor: '1500' });
    expect((await orderRow(pool, S, 304)).cancelled_at).not.toBeNull();
    // still provenance-clean: corrected orders now point at an ACCEPTED shopify-admin event
    expect((await withScope(pool, { tenantId: S.tenantId }, c => c.query(`SELECT i.provider FROM oge.orders o JOIN oge.inbox i ON i.id=o.source_inbox_id WHERE o.external_order_id='301'`))).rows[0].provider).toBe('shopify-admin');
  });
  it('orders in another currency than the store, or with an unknown status, are rejected (reported), not guessed', async () => {
    fake.orders = [gql({ num: 401, currencyCode: 'EUR', at: '2026-11-26T10:00:00Z' }), gql({ num: 402, displayFinancialStatus: 'SOMETHING_NEW', at: '2026-11-26T11:00:00Z' }), gql({ num: 403, at: '2026-11-26T12:00:00Z' })];
    const r = await syncOrdersFromAdmin(pool, sync, client(), { since: new Date('2026-11-26T00:00:00Z') });
    expect(r.inserted).toBe(1); expect(r.rejected.map(x => x.reason)).toEqual([expect.stringMatching(/currency/), expect.stringMatching(/displayFinancialStatus/)]);
    expect(await orderRow(pool, S, 401)).toBeUndefined();
  });
  it('a run aborted by throttling resumes from the per-page watermark; nothing is re-applied', async () => {
    fake.orders = [1, 2, 3, 4].map(i => gql({ num: 500 + i, at: `2026-11-27T0${i}:00:00Z` }));
    fake.faults.throttleAfter = 1; // page 1 succeeds, then the bucket stays empty
    await expect(syncOrdersFromAdmin(pool, sync, client({ maxAttempts: 2 }), { since: new Date('2026-11-27T00:00:00Z'), pageSize: 2 })).rejects.toMatchObject({ code: 'THROTTLED' });
    const wm = await withScope(pool, S, c => c.query(`SELECT watermark FROM oge.store_sync_state WHERE store_id=$1`, [st.id]).then(r => r.rows[0].watermark as Date)); expect(wm.toISOString()).toBe('2026-11-27T02:00:00.000Z');
    expect(await orderRow(pool, S, 502)).toBeDefined(); expect(await orderRow(pool, S, 503)).toBeUndefined();
    fake.faults = {}; fake.requests = [];
    const r = await syncOrdersFromAdmin(pool, sync, client(), { pageSize: 2 });
    expect(r).toMatchObject({ inserted: 2, unchanged: 1 }); // 502 is re-read (inclusive watermark) but already applied
    expect(fake.requests[0]!.query).toContain("2026-11-27T02:00:00.000Z");
  });
  it('variant unit costs: first sync creates verified COGS from the sync instant (backdating is an operator assertion); change closes the old window; operator-declared wins; unknown variants stay unknown', async () => {
    fake.orders = [gql({ num: 601, variant: 888, at: '2026-11-27T10:00:00Z' }), gql({ num: 602, variant: 889, at: '2026-11-27T11:00:00Z' }), gql({ num: 603, variant: 890, at: '2026-11-27T12:00:00Z' })];
    await syncOrdersFromAdmin(pool, sync, client(), { since: new Date('2026-11-27T00:00:00Z') });
    await declareCost(pool, S, { brandId: S.brandId, storeId: st.id, kind: 'product_cogs', variantRef: '889', amountMinor: 1500, currency: 'USD', validFrom: new Date('2026-01-01T00:00:00Z'), declaredBy: 'op' });
    fake.variantCosts.set('gid://shopify/ProductVariant/888', { amount: '12.50', currencyCode: 'USD' }); fake.variantCosts.set('gid://shopify/ProductVariant/889', { amount: '9.99', currencyCode: 'USD' }); // 890: no cost known
    const first = new Date('2026-01-01T00:00:00Z'); const t1 = new Date('2026-11-28T00:00:00Z');
    const a = await syncVariantCogs(pool, sync, client(), { backdate: { from: first, declaredBy: 'op-assertion' }, now: () => t1 });
    expect(a).toMatchObject({ withCost: 2, inserted: 1, skippedOperatorDeclared: 1 });
    fake.variantCosts.set('gid://shopify/ProductVariant/888', { amount: '13.00', currencyCode: 'USD' });
    const b = await syncVariantCogs(pool, sync, client(), { now: () => new Date('2026-11-29T00:00:00Z') }); expect(b).toMatchObject({ changed: 1 });
    const rows = await withScope(pool, S, c => c.query(`SELECT variant_ref, amount_minor::int a, provenance, valid_until IS NOT NULL closed FROM oge.cost_entries WHERE kind='product_cogs' AND variant_ref IN ('888','889','890') ORDER BY variant_ref, valid_from`).then(r => r.rows));
    expect(rows).toEqual([{ variant_ref: '888', a: 1250, provenance: 'operator_declared', closed: true }, // backdated span = explicit operator assertion, never 'verified'
      { variant_ref: '888', a: 1250, provenance: 'shopify_admin', closed: true }, { variant_ref: '888', a: 1300, provenance: 'shopify_admin', closed: false }, { variant_ref: '889', a: 1500, provenance: 'operator_declared', closed: false }]);
  });
  it('adminOrderToBody maps statuses explicitly and builds utm landing from customerJourneySummary', () => {
    const b = adminOrderToBody(gql({ displayFinancialStatus: 'PARTIALLY_PAID', customerJourneySummary: { lastVisit: { landingPage: 'https://x.myshopify.com/products/a?ref=1', referrerUrl: 'https://instagram.com/', utmParameters: { source: 'instagram', medium: 'social', campaign: null, content: 'oge-abc', term: null } } } }), 'USD');
    expect(b.financial_status).toBe('partially_paid'); expect(String(b.landing_site)).toContain('utm_content=oge-abc');
  });
});
