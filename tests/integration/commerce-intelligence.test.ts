/**
 * Commercial intelligence on real PostgreSQL: FX, cost/margin model, attribution classes, daily/weekly/monthly reports (DST),
 * brand isolation, provenance. Fixtures are synthetic (not live store data); every order enters through the HMAC-verified webhook pipeline.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { deliver, makeStore, makePublication, orderBody, orderRow, type TestStore } from '../helpers/commerce.js';
import { RateBook, recordRate, loadRates, parseRate } from '../../engines/sales-attribution/fx.js';
import { CogsBook, declareCost, orderMargin, syncProductionExpenses, type CostEntry } from '../../engines/sales-attribution/costs.js';
import { registerAttributionCode, creditedOutcomesByPublication } from '../../engines/sales-attribution/attribution.js';
import { commerceReport, localDate, bucketStart, type CommerceReport, type ReportBucket } from '../../engines/sales-attribution/kpi.js';
import { createAccount, newIdempotencyKey, reserve, settle } from '../../guardian/budgets/ledger.js';

let pool: Pool;
beforeAll(() => { pool = appPool(8); });
afterAll(async () => { await pool.end(); });

const T0 = new Date('2026-11-01T00:00:00Z');
const rate = (base: string, quote: string, r: string, asOf = T0) => ({ base, quote, rate: r, asOf, source: 'test-feed' });
const bucket = (rep: CommerceReport, period: string, i = 0): ReportBucket => rep.brands[i]!.buckets.find(b => b.period === period)!;
const dayReport = (S: { tenantId: string; brandId?: string | null }, fromDate: string, toDate: string, extra: object = {}) => commerceReport(pool, S, { granularity: 'day', fromDate, toDate, ...extra });
async function addBrand(tenantId: string, currency = 'USD', tz = 'America/New_York') {
  const id = randomUUID(); await withScope(pool, { tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'x',$4,$5)`, [id, tenantId, `b-${id.slice(0, 8)}`, currency, tz])); return id;
}
const entry = (kind: string, amount: number, currency = 'USD', p: CostEntry['provenance'] = 'operator_declared', at = new Date('2026-11-10T00:00:00Z')): CostEntry => ({ kind, amount: BigInt(amount), currency, at, provenance: p });

describe('FX: exact, valid-at-order-time, UNKNOWN when missing', () => {
  const book = new RateBook([{ ...rate('EUR', 'USD', '1.10'), asOf: new Date('2026-11-01T00:00:00Z') }, { ...rate('EUR', 'USD', '1.20'), asOf: new Date('2026-11-15T00:00:00Z') },
    { ...rate('USD', 'JPY', '150.5'), asOf: T0 }, { ...rate('KWD', 'USD', '3.25'), asOf: T0 }]);
  it('uses the rate valid at the instant, never a later one; exponents differ per currency', () => {
    expect(book.convert(10000n, 'EUR', 'USD', new Date('2026-11-10T00:00:00Z'))).toMatchObject({ known: true, minor: 11000n });
    expect(book.convert(10000n, 'EUR', 'USD', new Date('2026-11-20T00:00:00Z'))).toMatchObject({ known: true, minor: 12000n });
    expect(book.convert(10000n, 'USD', 'JPY', new Date('2026-11-02T00:00:00Z'))).toMatchObject({ known: true, minor: 15050n }); // $100.00 → ¥15,050 (JPY has no minor unit)
    expect(book.convert(1000n, 'KWD', 'USD', new Date('2026-11-02T00:00:00Z'))).toMatchObject({ known: true, minor: 325n }); // 1.000 KWD → $3.25
    const inv = book.convert(11000n, 'USD', 'EUR', new Date('2026-11-10T00:00:00Z')); expect(inv).toMatchObject({ known: true, minor: 10000n, rate: { inverse: true } }); // inverse of EUR>USD
  });
  it('before the first rate, absent pair and stale rate are UNKNOWN (not 0, not the latest)', () => {
    expect(book.convert(100n, 'EUR', 'USD', new Date('2026-10-31T23:59:59Z'))).toEqual({ known: false, reason: 'NO_RATE' });
    expect(book.convert(100n, 'CHF', 'USD', T0)).toEqual({ known: false, reason: 'NO_RATE' });
    expect(book.convert(100n, 'EUR', 'USD', new Date('2026-12-30T00:00:00Z'))).toEqual({ known: false, reason: 'STALE_RATE' });
    expect(book.convert(5n, 'USD', 'USD', T0)).toMatchObject({ known: true, minor: 5n });
  });
  it('rates are recorded with source + as-of by tenant sessions only; conflicting restatement and malformed values are refused', async () => {
    const S = await freshBrand(pool, 'fx');
    await recordRate(pool, { tenantId: S.tenantId }, rate('EUR', 'USD', '1.1000')); await recordRate(pool, { tenantId: S.tenantId }, rate('EUR', 'USD', '1.10')); // same value: idempotent
    await expect(recordRate(pool, { tenantId: S.tenantId }, rate('EUR', 'USD', '1.11'))).rejects.toThrow(/different value/);
    await expect(recordRate(pool, { tenantId: S.tenantId }, rate('EUR', 'USD', '1e3'))).rejects.toThrow(/malformed/);
    await expect(recordRate(pool, S, rate('GBP', 'USD', '1.3'))).rejects.toThrow(/row-level security/); // brand session
    await expect(withScope(pool, { tenantId: S.tenantId }, c => c.query(`INSERT INTO oge.fx_rates(tenant_id, base_currency, quote_currency, rate, as_of, source) VALUES ($1,'GBP','USD',1.3,now(),'  ')`, [S.tenantId]))).rejects.toThrow(/check/);
    const b = await withScope(pool, { tenantId: S.tenantId }, c => loadRates(c)); expect(b.convert(100n, 'EUR', 'USD', new Date('2026-11-05T00:00:00Z'))).toMatchObject({ minor: 110n });
    expect(parseRate('0.0067')).toEqual({ num: 67n, den: 10000n });
  });
});

describe('per-order margin (pure): unknown propagates, never 0', () => {
  const cogs = new CogsBook([{ storeId: 's1', variantRef: 'V', amount: 1000n, currency: 'USD', validFrom: new Date('2026-11-05T00:00:00Z'), validUntil: null, provenance: 'operator_declared' }]);
  const fx = new RateBook([{ ...rate('EUR', 'USD', '1.10'), asOf: T0 }]);
  const base = { storeId: 's1', currency: 'USD', orderedAt: new Date('2026-11-10T00:00:00Z'), totalMinor: 10000n, refundedMinor: 0n, taxMinor: 800n, lines: [{ variantRef: 'V', quantity: 2 }] };
  const full = [entry('shipping', 600), entry('payment_fee', 320), entry('fulfillment_support', 0)];
  it('paid order with every cost known: contribution = net sales − COGS − shipping − fees', () => {
    const m = orderMargin(base, full, cogs, fx); // 100.00 − 8.00 tax − 20.00 COGS − 6.00 − 3.20
    expect(m).toMatchObject({ known: true, contributionMinor: 6280n, netSalesMinor: 9200n, basis: 'includes_declared_inputs' });
  });
  it('platform fees add to fees; verified-only inputs give basis "verified"', () => {
    const v = new CogsBook([{ storeId: 's1', variantRef: 'V', amount: 1000n, currency: 'USD', validFrom: new Date('2026-01-01T00:00:00Z'), validUntil: null, provenance: 'shopify_admin' }]);
    const m = orderMargin(base, [entry('shipping', 600, 'USD', 'shopify_admin'), entry('payment_fee', 320, 'USD', 'shopify_admin'), entry('platform_fee', 100, 'USD', 'shopify_admin'), entry('fulfillment_support', 0, 'USD', 'shopify_admin')], v, fx);
    expect(m).toMatchObject({ known: true, contributionMinor: 6180n, basis: 'verified' });
  });
  it('partial refund removes revenue and the tax on it; full refund keeps COGS as incurred; chargeback and return cost reduce contribution', () => {
    expect(orderMargin({ ...base, refundedMinor: 3000n }, full, cogs, fx)).toMatchObject({ known: true, netSalesMinor: 6440n, contributionMinor: 6440n - 2000n - 600n - 320n });
    expect(orderMargin({ ...base, refundedMinor: 10000n }, full, cogs, fx)).toMatchObject({ known: true, netSalesMinor: 0n, contributionMinor: -2920n });
    expect(orderMargin(base, [...full, entry('chargeback', 1000), entry('return_cost', 250)], cogs, fx)).toMatchObject({ known: true, contributionMinor: 6280n - 1000n - 250n });
  });
  it('missing COGS / shipping / payment fee / tax / fulfilment ⇒ UNKNOWN with the reason (never 0)', () => {
    expect(orderMargin(base, full, new CogsBook([]), fx)).toMatchObject({ known: false, missing: [expect.stringMatching(/cogs_unknown:variant V/)] });
    expect(orderMargin({ ...base, orderedAt: new Date('2026-11-04T00:00:00Z') }, full, cogs, fx)).toMatchObject({ known: false }); // before COGS validity
    expect(orderMargin(base, [entry('payment_fee', 320), entry('fulfillment_support', 0)], cogs, fx)).toMatchObject({ known: false, missing: ['shipping_unknown'] });
    expect(orderMargin(base, [entry('shipping', 600), entry('fulfillment_support', 0)], cogs, fx)).toMatchObject({ known: false, missing: ['payment_fee_unknown'] });
    expect(orderMargin({ ...base, taxMinor: null }, full, cogs, fx)).toMatchObject({ known: false, missing: ['sales_tax_unknown'] });
    expect(orderMargin(base, full.slice(0, 2), cogs, fx)).toMatchObject({ known: false, missing: ['fulfillment_support_unknown'] });
    expect(orderMargin(base, full.slice(0, 2), cogs, fx, { fulfillmentSupportZeroDeclared: true })).toMatchObject({ known: true, contributionMinor: 6280n }); // explicit, reported assumption
    expect(orderMargin({ ...base, lines: [] }, full, cogs, fx)).toMatchObject({ known: false, missing: ['cogs_unknown:no_order_lines'] });
  });
  it('costs in another currency convert at ORDER time; a missing rate makes the margin UNKNOWN', () => {
    expect(orderMargin(base, [entry('shipping', 500, 'EUR'), entry('payment_fee', 320), entry('fulfillment_support', 0)], cogs, fx)).toMatchObject({ known: true, contributionMinor: 9200n - 2000n - 550n - 320n });
    expect(orderMargin(base, [entry('shipping', 500, 'CHF'), entry('payment_fee', 320), entry('fulfillment_support', 0)], cogs, fx)).toMatchObject({ known: false, missing: [expect.stringMatching(/fx_no_rate:CHF>USD/)] });
  });
});

describe('reports: paid / refunds / cancellations / duplicates / out-of-order / costs / two currencies', () => {
  let S: { tenantId: string; brandId: string }; let us: TestStore; let eu: TestStore;
  beforeAll(async () => {
    S = await freshBrand(pool, 'rep'); us = await makeStore(pool, S, 'USD', 'us'); eu = await makeStore(pool, S, 'EUR', 'eu');
    await recordRate(pool, { tenantId: S.tenantId }, { ...rate('EUR', 'USD', '1.10'), asOf: new Date('2026-10-01T00:00:00Z') });
    await recordRate(pool, { tenantId: S.tenantId }, { ...rate('EUR', 'USD', '1.20'), asOf: new Date('2026-10-15T00:00:00Z') });
    const d = (day: string, h = 15) => `2026-10-${day}T${String(h).padStart(2, '0')}:00:00Z`;
    // 10th: US paid 100, US partial refund (30), US full refund, US cancelled, US test, duplicate delivery of the paid one, EUR paid 50 (rate 1.10)
    await deliver(pool, us, 'orders/paid', orderBody({ id: 1, createdAt: d('10') }), { eventId: 'ev-1' }); await deliver(pool, us, 'orders/paid', orderBody({ id: 1, createdAt: d('10') }), { eventId: 'ev-1' });
    await deliver(pool, us, 'orders/paid', orderBody({ id: 2, createdAt: d('10') })); await deliver(pool, us, 'refunds/create', { order_id: 2, transactions: [{ kind: 'refund', status: 'success', amount: '30.00' }] });
    await deliver(pool, us, 'orders/paid', orderBody({ id: 3, createdAt: d('10') })); await deliver(pool, us, 'refunds/create', { order_id: 3, transactions: [{ kind: 'refund', status: 'success', amount: '100.00' }] });
    await deliver(pool, us, 'orders/cancelled', orderBody({ id: 4, createdAt: d('10'), cancelled: true })); await deliver(pool, us, 'orders/paid', orderBody({ id: 5, createdAt: d('10'), test: true }));
    await deliver(pool, eu, 'orders/paid', orderBody({ id: 6, createdAt: d('10'), currency: 'EUR', total: '50.00', tax: '0.00' }));
    // 20th: EUR paid 50 at the later rate 1.20; out-of-order: older "pending" update arrives after "paid"
    await deliver(pool, eu, 'orders/paid', orderBody({ id: 7, createdAt: d('20'), currency: 'EUR', total: '50.00', tax: '0.00', updatedAt: d('20', 16) }));
    await deliver(pool, eu, 'orders/updated', orderBody({ id: 7, createdAt: d('20'), currency: 'EUR', total: '50.00', status: 'pending', updatedAt: d('20', 15) }));
  });
  it('genuine paid orders exclude test, cancelled and fully refunded; refunds reduce net; duplicates count once', async () => {
    const rep = await dayReport(S, '2026-10-10', '2026-10-11'); const t = bucket(rep, '2026-10-10').totals;
    expect(t).toMatchObject({ paidOrders: 3, cancelledOrders: 1, fullyRefundedOrders: 1, partiallyRefundedOrders: 1, testOrdersExcluded: 1 }); // 1 paid + 2 partial(paid class) + EUR 6; order 3 is fully refunded
    // paid = orders 1, 2 (partially refunded), 6 → 3
    expect(t.byCurrency).toEqual({ USD: { grossMinor: '30000', refundsMinor: '13000', netMinor: '17000' }, EUR: { grossMinor: '5000', refundsMinor: '0', netMinor: '5000' } });
    expect(t.netRevenueMinor).toBe(String(17000 + 5500)); // EUR 50.00 × 1.10 at order time
    expect(rep.assumptions.join(' ')).toMatch(/ORDER time/); expect(rep.note).toMatch(/not a forecast or a guarantee/);
  });
  it('out-of-order update ignored; a later order converts at the LATER rate; both stores appear as separate store rows', async () => {
    expect((await orderRow(pool, S, 7)).financial_status).toBe('paid');
    const rep = await dayReport(S, '2026-10-20', '2026-10-21'); const b = bucket(rep, '2026-10-20');
    expect(b.totals.netRevenueMinor).toBe('6000'); expect(b.stores.map(s => [s.currency, s.paidOrders])).toEqual(expect.arrayContaining([['USD', 0], ['EUR', 1]]));
  });
  it('without an FX rate the reporting-currency totals are UNKNOWN (null) while counts and native sums stay known', async () => {
    const rep = await dayReport(S, '2026-10-10', '2026-10-11', { reportingCurrency: 'CHF' }); const t = bucket(rep, '2026-10-10').totals;
    expect(t.netRevenueMinor).toBeNull(); expect(t.grossMinor).toBeNull(); expect(t.paidOrders).toBe(3); expect(t.byCurrency.USD!.netMinor).toBe('17000'); expect(t.unknownReasons.join()).toMatch(/fx_no_rate:USD>CHF/);
  });
  it('margin is UNKNOWN without COGS; operating profit is null (not 0); adding declared costs makes it known and flags declared inputs', async () => {
    let rep = await dayReport(S, '2026-10-10', '2026-10-11'); let t = bucket(rep, '2026-10-10').totals;
    expect(t).toMatchObject({ ordersWithKnownMargin: 0, contributionMinor: null, operatingProfitMinor: null, contributionKnownSubtotalMinor: '0' }); expect(t.unknownReasons.join()).toMatch(/cogs_unknown/);
    const from = new Date('2026-01-01T00:00:00Z'); const decl = { brandId: S.brandId, declaredBy: 'ops', validFrom: from };
    await declareCost(pool, S, { ...decl, storeId: us.id, kind: 'product_cogs', variantRef: '111', amountMinor: 1000, currency: 'USD' });
    await declareCost(pool, S, { ...decl, storeId: eu.id, kind: 'product_cogs', variantRef: '111', amountMinor: 900, currency: 'EUR' });
    for (const [ext, st] of [[1, us], [2, us], [3, us], [6, eu]] as const) {
      await declareCost(pool, S, { ...decl, storeId: st.id, kind: 'shipping', externalOrderId: String(ext), amountMinor: 400, currency: st.currency, validFrom: new Date('2026-10-12T00:00:00Z') });
      await declareCost(pool, S, { ...decl, storeId: st.id, kind: 'payment_fee', externalOrderId: String(ext), amountMinor: 250, currency: st.currency, validFrom: new Date('2026-10-12T00:00:00Z') });
    }
    rep = await dayReport(S, '2026-10-10', '2026-10-11', { policy: { fulfillmentSupportZeroDeclared: true } }); expect(bucket(rep, '2026-10-10').totals).toMatchObject({ contributionMinor: String(8350 + 5350 - 1650 + 3795), operatingProfitMinor: null }); // contribution known, but no fixed-cost declaration ⇒ operating profit UNKNOWN
    rep = await dayReport(S, '2026-10-10', '2026-10-11', { policy: { fulfillmentSupportZeroDeclared: true }, fixedOperatingZeroDeclared: true }); t = bucket(rep, '2026-10-10').totals;
    // order 1: 10000−0 tax −1000 cogs −400 −250 = 8350 (tax default 0.00); order 2 (refund 3000): 7000−1000−650 = 5350; order 3 (full refund): 0−1000−650 = −1650; order 6 (EUR 50.00): 5000−900−650 = 3450 EUR → 3795 USD
    expect(t).toMatchObject({ ordersWithKnownMargin: 4, ordersWithUnknownMargin: 0, contributionMinor: String(8350 + 5350 - 1650 + 3795), operatingProfitMinor: String(8350 + 5350 - 1650 + 3795) });
    rep = await dayReport(S, '2026-10-10', '2026-10-11'); expect(bucket(rep, '2026-10-10').totals.contributionMinor).toBeNull(); // fulfilment/support policy not declared ⇒ unknown again
  });
  it('closing a COGS window does not rewrite history; a later unit cost applies only to later orders', async () => {
    const S2 = await freshBrand(pool, 'cogs-hist'); const st = await makeStore(pool, S2, 'USD', 'hist');
    await deliver(pool, st, 'orders/paid', orderBody({ id: 801, createdAt: '2026-10-05T12:00:00Z', total: '50.00' })); await deliver(pool, st, 'orders/paid', orderBody({ id: 802, createdAt: '2026-10-25T12:00:00Z', total: '50.00' }));
    const base = { brandId: S2.brandId, storeId: st.id, declaredBy: 'ops' };
    const first = await declareCost(pool, S2, { ...base, kind: 'product_cogs', variantRef: '111', amountMinor: 1000, currency: 'USD', validFrom: new Date('2026-10-01T00:00:00Z') });
    await declareCost(pool, S2, { ...base, kind: 'product_cogs', variantRef: '111', amountMinor: 2500, currency: 'USD', validFrom: new Date('2026-10-20T00:00:00Z') });
    await withScope(pool, S2, c => c.query(`UPDATE oge.cost_entries SET valid_until='2026-10-20T00:00:00Z' WHERE id=$1`, [first]));
    for (const e of ['801', '802']) { await declareCost(pool, S2, { ...base, kind: 'shipping', externalOrderId: e, amountMinor: 0, currency: 'USD', validFrom: new Date('2026-10-26T00:00:00Z') }); await declareCost(pool, S2, { ...base, kind: 'payment_fee', externalOrderId: e, amountMinor: 0, currency: 'USD', validFrom: new Date('2026-10-26T00:00:00Z') }); }
    const rep = await dayReport(S2, '2026-10-01', '2026-10-31', { policy: { fulfillmentSupportZeroDeclared: true } });
    expect(bucket(rep, '2026-10-05').totals.contributionMinor).toBe('4000'); // 5000 − 1000 (old cost, qty 1)
    expect(bucket(rep, '2026-10-25').totals.contributionMinor).toBe('2500'); // 5000 − 2500
    await expect(withScope(pool, S2, c => c.query(`UPDATE oge.cost_entries SET amount_minor=1 WHERE id=$1`, [first]))).rejects.toThrow(/permission denied|append-only/);
  });
  it('production expense = SETTLED brand budget spend, allocated to the brand only; tenant-wide spend is reported unallocated; FX missing ⇒ unknown', async () => {
    const A = await freshBrand(pool, 'prod'); const B2 = await addBrand(A.tenantId);
    const past = new Date(Date.now() - 86_400_000), future = new Date(Date.now() + 30 * 86_400_000); const TS = { tenantId: A.tenantId };
    const root = await createAccount(pool, TS, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 1_000_000, periodStart: past, periodEnd: future });
    const prov = await createAccount(pool, TS, { parentId: root, scopeKind: 'provider', scopeRef: 'higgsfield', currency: 'USD', limitMinor: 500_000, periodStart: past, periodEnd: future });
    const bA = await createAccount(pool, TS, { parentId: prov, scopeKind: 'brand', scopeRef: A.brandId, currency: 'USD', limitMinor: 100_000, periodStart: past, periodEnd: future, brandId: A.brandId });
    const bB = await createAccount(pool, TS, { parentId: prov, scopeKind: 'brand', scopeRef: B2, currency: 'USD', limitMinor: 100_000, periodStart: past, periodEnd: future, brandId: B2 });
    const spend = async (leaf: string, scope: { tenantId: string; brandId?: string | null }, amt: number, actual: number) => { const r = await reserve(pool, scope, { leafAccountId: leaf, idempotencyKey: newIdempotencyKey(), amountMinor: amt, currency: 'USD' }); if (r.status !== 'RESERVED') throw new Error(r.status); await settle(pool, scope, r.reservationId!, actual, `usage-${randomUUID()}`); return r.reservationId!; };
    const resA = await spend(bA, { tenantId: A.tenantId, brandId: A.brandId }, 5000, 4200); await spend(bA, { tenantId: A.tenantId, brandId: A.brandId }, 2000, 2000); await spend(bB, { tenantId: A.tenantId, brandId: B2 }, 9000, 9000); await spend(prov, TS, 700, 650);
    expect(await syncProductionExpenses(pool, { tenantId: A.tenantId, brandId: A.brandId }, A.brandId)).toBe(2); expect(await syncProductionExpenses(pool, { tenantId: A.tenantId, brandId: A.brandId }, A.brandId)).toBe(0); // idempotent
    const row = await withScope(pool, A, c => c.query(`SELECT amount_minor::int a, provider, provenance FROM oge.cost_entries WHERE budget_reservation_id=$1`, [resA]).then(r => r.rows[0])); expect(row).toEqual({ a: 4200, provider: 'higgsfield', provenance: 'budget_ledger' });
    const today = localDate(new Date(), 'America/New_York'); const from = bucketStart(new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10), 'day'), to = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const rep = await dayReport(A, from, to, { fixedOperatingZeroDeclared: true }); const tot = rep.brands[0]!.buckets.reduce((s, b) => s + BigInt(b.totals.productionExpenseMinor ?? '0'), 0n);
    expect(tot).toBe(6200n); expect(rep.assumptions.join(' ')).toMatch(/explicitly treated as 0 fixed cost/);
    expect(rep.brands[0]!.buckets.find(b => b.period === today)!.totals.operatingProfitMinor).not.toBeNull();
    const strict = await dayReport(A, from, to); const sb = strict.brands[0]!.buckets.find(b => b.period === today)!.totals; expect(sb.operatingProfitMinor).toBeNull(); expect(sb.unknownReasons).toContain('fixed_operating_not_declared'); // no fixed-cost declaration ⇒ UNKNOWN, not 0 expect(rep.brands[0]!.buckets.find(b => b.period === today)!.totals.operatingProfitMinor).toBe('-6200'); // no orders: contribution 0, profit = −production
    const tenantRep = await dayReport(TS, from, to, { fixedOperatingZeroDeclared: true }); expect(tenantRep.unallocatedSharedProduction).toEqual({ USD: '650' }); expect(tenantRep.brands).toHaveLength(2);
    expect(tenantRep.brands.find(b => b.brandId === B2)!.buckets.reduce((s, b) => s + BigInt(b.totals.productionExpenseMinor ?? '0'), 0n)).toBe(9000n); // never-synced settled spend is pulled in by the report itself (not silently 0)
    expect((await dayReport(TS, '2020-01-01', '2020-01-03')).unallocatedSharedProduction).toEqual({}); // bounded to the report window
    // the DB refuses a production cost that does not equal a settled reservation of the same brand
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, kind, budget_reservation_id, amount_minor, currency, valid_from, provenance) VALUES ($1,$2,'production_expense',$3,1,'USD',now(),'budget_ledger')`, [A.tenantId, A.brandId, resA]))).rejects.toThrow(/duplicate|SETTLED reservation/);
    expect((await dayReport(A, from, to, { reportingCurrency: 'CHF' })).brands[0]!.buckets.find(b => b.period === today)!.totals.productionExpenseMinor).toBeNull();
  });
});

describe('fixed operating costs: prorated by time across DST, UNKNOWN when undeclared', () => {
  it('73 h declared over a 25 h fall-back day is split by real elapsed time; uncovered periods are unknown unless zero is declared', async () => {
    const S = await freshBrand(pool, 'fixed'); const st = await makeStore(pool, S, 'USD', 'fixed');
    await declareCost(pool, S, { brandId: S.brandId, storeId: st.id, kind: 'fixed_operating', amountMinor: 7300, currency: 'USD', validFrom: new Date('2026-10-31T04:00:00Z'), validUntil: new Date('2026-11-03T05:00:00Z'), declaredBy: 'ops' });
    const rep = await dayReport(S, '2026-10-30', '2026-11-04', { policy: { fulfillmentSupportZeroDeclared: true } }); const f = (d: string) => bucket(rep, d).totals;
    expect([f('2026-10-31').fixedOperatingMinor, f('2026-11-01').fixedOperatingMinor, f('2026-11-02').fixedOperatingMinor]).toEqual(['2400', '2500', '2400']); // 100 per hour
    expect(f('2026-11-01').operatingProfitMinor).toBe('-2500');
    expect(f('2026-10-30').fixedOperatingMinor).toBeNull(); expect(f('2026-10-30').operatingProfitMinor).toBeNull(); expect(f('2026-11-03').fixedOperatingMinor).toBeNull(); // partially/not covered
    expect(bucket(await dayReport(S, '2026-10-30', '2026-10-31', { fixedOperatingZeroDeclared: true }), '2026-10-30').totals.operatingProfitMinor).toBe('0');
  });
});

describe('attribution: attributed / ambiguous / unattributed, single credit, brand-checked', () => {
  let S: { tenantId: string; brandId: string }; let st: TestStore; let pA: string, pB: string, pOther: string; let O: { tenantId: string; brandId: string };
  const links = (ext: number) => withScope(pool, S, c => c.query(`SELECT l.method, l.attribution_class cls, l.credited, l.confidence_bp, l.publication_id FROM oge.attribution_links l JOIN oge.orders o ON o.id=l.order_id WHERE o.external_order_id=$1 ORDER BY l.method, l.attribution_class`, [String(ext)]).then(r => r.rows));
  beforeAll(async () => {
    S = await freshBrand(pool, 'attr'); st = await makeStore(pool, S, 'USD', 'attr'); O = await freshBrand(pool, 'attr-o');
    pA = await makePublication(pool, S); pB = await makePublication(pool, S); pOther = await makePublication(pool, O);
    await registerAttributionCode(pool, S, { brandId: S.brandId, kind: 'discount_code', value: 'reelB10', publicationId: pB, createdBy: 'ops' });
    await registerAttributionCode(pool, S, { brandId: S.brandId, kind: 'discount_code', value: 'REELA5', publicationId: pA, createdBy: 'ops' });
    await registerAttributionCode(pool, S, { brandId: S.brandId, kind: 'landing_path', value: 'https://shop.example/pages/reel-a?x=1', publicationId: pA, createdBy: 'ops' });
    const mk = (id: number, o: Parameters<typeof orderBody>[0] = {}) => deliver(pool, st, 'orders/paid', orderBody({ id, createdAt: '2026-10-12T15:00:00Z', total: '100.00', ...o }));
    await mk(1, { landing: `/products/x?utm_source=instagram&utm_content=oge-${pA}` });                 // direct
    await mk(2, { codes: ['reelb10'] });                                                                  // assisted by discount code
    await mk(3, { landing: `/p?utm_content=oge-${pA}`, codes: ['REELB10'] });                              // conflicting → ambiguous
    await mk(4, {});                                                                                      // nothing
    await mk(5, { landing: `/p?utm_content=oge-${pOther}` });                                              // foreign brand's publication → ignored
    await mk(6, { landing: `/p?utm_content=oge-${pA}`, codes: ['REELA5'] });                              // agreeing signals → one credit
    await mk(7, { landing: '/pages/reel-a/?utm_source=x' });                                              // landing path only
  });
  it('classes: DIRECT_VERIFIED / ASSISTED_SIGNAL / AMBIGUOUS / UNATTRIBUTED, with confidence', async () => {
    expect(await links(1)).toEqual([{ method: 'utm_content', cls: 'DIRECT_VERIFIED', credited: true, confidence_bp: 9000, publication_id: pA }]);
    expect(await links(2)).toEqual([{ method: 'discount_code', cls: 'ASSISTED_SIGNAL', credited: true, confidence_bp: 6000, publication_id: pB }]);
    expect(await links(3)).toEqual([{ method: 'discount_code', cls: 'AMBIGUOUS', credited: false, confidence_bp: 6000, publication_id: pB }, { method: 'utm_content', cls: 'AMBIGUOUS', credited: false, confidence_bp: 9000, publication_id: pA }]);
    expect(await links(4)).toEqual([{ method: 'none', cls: 'UNATTRIBUTED', credited: false, confidence_bp: 10000, publication_id: null }]);
    expect(await links(5)).toEqual([{ method: 'none', cls: 'UNATTRIBUTED', credited: false, confidence_bp: 10000, publication_id: null }]);
    expect((await links(6)).filter(l => l.credited)).toEqual([{ method: 'utm_content', cls: 'DIRECT_VERIFIED', credited: true, confidence_bp: 9000, publication_id: pA }]); expect(await links(6)).toHaveLength(2);
    expect(await links(7)).toEqual([{ method: 'landing_path', cls: 'ASSISTED_SIGNAL', credited: true, confidence_bp: 4000, publication_id: pA }]);
  });
  it('a later verified update re-attributes: stale rows are SUPERSEDED, never double credited (DB unique index)', async () => {
    await deliver(pool, st, 'orders/updated', orderBody({ id: 4, createdAt: '2026-10-12T15:00:00Z', updatedAt: '2026-10-12T16:00:00Z', codes: ['REELB10'] }));
    expect((await links(4)).map(l => [l.method, l.cls, l.credited])).toEqual([['discount_code', 'ASSISTED_SIGNAL', true], ['none', 'SUPERSEDED', false]]);
    await expect(withScope(pool, { tenantId: S.tenantId }, async c => { const o = (await c.query(`SELECT id, source_inbox_id FROM oge.orders WHERE external_order_id='1'`)).rows[0];
      await c.query(`INSERT INTO oge.attribution_links(tenant_id, brand_id, order_id, publication_id, method, attribution_class, confidence_bp, credited, source_inbox_id) VALUES ($1,$2,$3,$4,'landing_path','ASSISTED_SIGNAL',4000,true,$5)`, [S.tenantId, S.brandId, o.id, pB, o.source_inbox_id]); })).rejects.toThrow(/duplicate key/);
  });
  it('a code cannot bind another brand’s publication; the report separates attributed share, ambiguous and unattributed', async () => {
    await expect(registerAttributionCode(pool, S, { brandId: S.brandId, kind: 'discount_code', value: 'EVIL', publicationId: pOther, createdBy: 'ops' })).rejects.toThrow(/foreign key/);
    const t = bucket(await dayReport(S, '2026-10-12', '2026-10-13'), '2026-10-12').totals;
    expect(t).toMatchObject({ paidOrders: 7, attributedOrders: 5, ambiguousOrders: 1, unattributedOrders: 1 }); // 1,2,4(now),6,7 credited; 3 ambiguous; 5 unattributed
    expect(t.attributedNetRevenueMinor).toBe('50000'); expect(t.netRevenueMinor).toBe('70000'); expect(t.attributedShareBp).toBe(7142);
  });
  it('learning input = credited, verified outcomes only (direct-only by default); ambiguous/unattributed/test orders contribute nothing', async () => {
    await deliver(pool, st, 'orders/paid', orderBody({ id: 8, createdAt: '2026-10-12T15:00:00Z', test: true, landing: `/p?utm_content=oge-${pA}` }));
    const direct = await creditedOutcomesByPublication(pool, S); expect(direct).toEqual([{ brandId: S.brandId, publicationId: pA, currency: 'USD', orders: 2, netMinor: '20000' }]);
    const all = await creditedOutcomesByPublication(pool, S, { directOnly: false }); expect(all.reduce((s, r) => s + r.orders, 0)).toBe(5);
    expect((await creditedOutcomesByPublication(pool, O))).toEqual([]); // other brand sees nothing
  });
});

describe('periods across DST (America/New_York), weekly/monthly roll-ups, milestone', () => {
  let S: { tenantId: string; brandId: string };
  beforeAll(async () => {
    S = await freshBrand(pool, 'dst'); const st = await makeStore(pool, S, 'USD', 'dst'); let id = 20_000;
    for (const at of ['2026-11-01T03:59:00Z', '2026-11-01T04:30:00Z', '2026-11-02T04:59:00Z', '2026-11-02T05:00:00Z',        // fall back (25 h day on 2026-11-01)
      '2026-03-08T04:59:00Z', '2026-03-08T05:00:00Z', '2026-03-09T03:59:00Z', '2026-03-09T04:00:00Z'])                          // spring forward (23 h day on 2026-03-08)
      await deliver(pool, st, 'orders/paid', orderBody({ id: ++id, createdAt: at }));
  });
  it('a 25-hour and a 23-hour day are each ONE day; UTC midnight is not the boundary', async () => {
    const fall = await dayReport(S, '2026-10-31', '2026-11-03'); const p = (d: string) => bucket(fall, d);
    expect([p('2026-10-31'), p('2026-11-01'), p('2026-11-02')].map(b => b.totals.paidOrders)).toEqual([1, 2, 1]);
    expect((Date.parse(p('2026-11-01').endUtc) - Date.parse(p('2026-11-01').startUtc)) / 3_600_000).toBe(25); expect(p('2026-11-01').startUtc).toBe('2026-11-01T04:00:00.000Z');
    const spring = await dayReport(S, '2026-03-07', '2026-03-10'); const q = (d: string) => bucket(spring, d);
    expect([q('2026-03-07'), q('2026-03-08'), q('2026-03-09')].map(b => b.totals.paidOrders)).toEqual([1, 2, 1]);
    expect((Date.parse(q('2026-03-08').endUtc) - Date.parse(q('2026-03-08').startUtc)) / 3_600_000).toBe(23);
  });
  it('weekly (ISO Monday) and monthly buckets follow local dates; the week containing the transition is 167/169 h long', async () => {
    const wk = await commerceReport(pool, S, { granularity: 'week', fromDate: '2026-10-26', toDate: '2026-11-09' }); const b = (d: string) => bucket(wk, d);
    expect([b('2026-10-26').totals.paidOrders, b('2026-11-02').totals.paidOrders]).toEqual([3, 1]); // Sun 11-01 orders belong to the week of Mon 10-26
    expect((Date.parse(b('2026-10-26').endUtc) - Date.parse(b('2026-10-26').startUtc)) / 3_600_000).toBe(169);
    const sp = await commerceReport(pool, S, { granularity: 'week', fromDate: '2026-03-02', toDate: '2026-03-09' }); expect((Date.parse(bucket(sp, '2026-03-02').endUtc) - Date.parse(bucket(sp, '2026-03-02').startUtc)) / 3_600_000).toBe(167);
    const mo = await commerceReport(pool, S, { granularity: 'month', fromDate: '2026-10-01', toDate: '2026-12-01' });
    expect([bucket(mo, '2026-10-01').totals.paidOrders, bucket(mo, '2026-11-01').totals.paidOrders]).toEqual([1, 3]); // 2026-11-01T03:59Z is still October locally
    expect(bucket(mo, '2026-11-01').daysInPeriod).toBe(30);
  });
  it('milestone progress: 100 paid orders in a local day meets it; weekly average is reported as a measurement, not a promise', async () => {
    const S2 = await freshBrand(pool, 'mile'); const st = await makeStore(pool, S2, 'USD', 'mile'); let id = 90_000;
    for (let i = 0; i < 100; i++) await deliver(pool, st, 'orders/paid', orderBody({ id: ++id, createdAt: '2026-09-15T14:00:00Z', total: '10.00' }));
    for (let i = 0; i < 3; i++) await deliver(pool, st, 'orders/paid', orderBody({ id: ++id, createdAt: '2026-09-16T14:00:00Z', total: '10.00' }));
    const d = await dayReport(S2, '2026-09-14', '2026-09-18');
    expect(bucket(d, '2026-09-15').milestone).toMatchObject({ met: true, progressBp: 10000, avgDailyPaidOrders: '100.00' }); expect(bucket(d, '2026-09-16').milestone).toMatchObject({ met: false, progressBp: 300 }); expect(bucket(d, '2026-09-14').milestone).toMatchObject({ met: false, progressBp: 0 });
    const w = await commerceReport(pool, S2, { granularity: 'week', fromDate: '2026-09-14', toDate: '2026-09-21' });
    expect(bucket(w, '2026-09-14').milestone).toMatchObject({ met: false, avgDailyPaidOrders: '14.71', progressBp: 1471 });
  });
  it('store conversion: sessions only when provided for every day; otherwise UNKNOWN with the reason', async () => {
    const S3 = await freshBrand(pool, 'conv'); const st = await makeStore(pool, S3, 'USD', 'conv');
    for (let i = 0; i < 4; i++) await deliver(pool, st, 'orders/paid', orderBody({ id: 70_000 + i, createdAt: '2026-10-05T15:00:00Z' }));
    const none = bucket(await dayReport(S3, '2026-10-05', '2026-10-06'), '2026-10-05').stores[0]!; expect(none.conversion).toMatchObject({ sessions: null, conversionBp: null, reason: 'sessions_not_provided' });
    await withScope(pool, S3, c => c.query(`INSERT INTO oge.store_sessions(tenant_id, brand_id, store_id, day, sessions, source) VALUES ($1,$2,$3,'2026-10-05',200,'operator import')`, [S3.tenantId, S3.brandId, st.id]));
    expect(bucket(await dayReport(S3, '2026-10-05', '2026-10-06'), '2026-10-05').stores[0]!.conversion).toMatchObject({ sessions: '200', conversionBp: 200, reason: null }); // 4/200 = 2.00 %
    const partial = bucket(await commerceReport(pool, S3, { granularity: 'week', fromDate: '2026-10-05', toDate: '2026-10-12' }), '2026-10-05').stores[0]!; expect(partial.conversion).toMatchObject({ sessions: null, conversionBp: null, reason: 'sessions_partially_provided', sessionDaysCovered: 1, sessionDaysTotal: 7 });
  });
});

describe('brand isolation and provenance', () => {
  it('another brand (same tenant) and another tenant see no orders, lines, costs, links or report rows; cross-brand references are refused', async () => {
    const A = await freshBrand(pool, 'iso-a'); const B2 = await addBrand(A.tenantId); const Bs = { tenantId: A.tenantId, brandId: B2 }; const X = await freshBrand(pool, 'iso-x');
    const st = await makeStore(pool, A, 'USD', 'iso'); const pub = await makePublication(pool, A);
    await deliver(pool, st, 'orders/paid', orderBody({ id: 61, createdAt: '2026-10-12T15:00:00Z', landing: `/p?utm_content=oge-${pub}` }));
    await declareCost(pool, A, { brandId: A.brandId, storeId: st.id, kind: 'shipping', externalOrderId: '61', amountMinor: 100, currency: 'USD', validFrom: new Date(), declaredBy: 'ops' });
    for (const [who, S] of [['brand B', Bs], ['other tenant', { tenantId: X.tenantId, brandId: X.brandId }]] as const) {
      for (const t of ['orders', 'order_lines', 'order_extras', 'cost_entries', 'attribution_links', 'attribution_codes', 'store_sessions']) {
        const n = await withScope(pool, S, c => c.query(`SELECT count(*)::int n FROM oge.${t}`).then(r => r.rows[0].n)); expect(`${who}:${t}:${n}`).toBe(`${who}:${t}:0`);
      }
      const rep = await dayReport(S, '2026-10-12', '2026-10-13'); expect(rep.brands.every(b => b.buckets.every(k => k.totals.paidOrders === 0 && (k.totals.netRevenueMinor ?? '0') === '0'))).toBe(true);
    }
    await expect(declareCost(pool, Bs, { brandId: B2, storeId: st.id, kind: 'shipping', externalOrderId: '61', amountMinor: 1, currency: 'USD', validFrom: new Date(), declaredBy: 'x' })).rejects.toThrow(/order not found|foreign key|row-level/);
    await expect(withScope(pool, Bs, c => c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, store_id, kind, variant_ref, amount_minor, currency, valid_from, provenance, declared_by) VALUES ($1,$2,$3,'product_cogs','1',1,'USD',now(),'operator_declared','x')`, [A.tenantId, B2, st.id]))).rejects.toThrow(/foreign key/); // A's store under B's brand
    const a = await dayReport(A, '2026-10-12', '2026-10-13'); expect(a.brands).toHaveLength(1); expect(bucket(a, '2026-10-12').totals.paidOrders).toBe(1);
    // tenant-wide view: both brands; portfolio only with a single reporting currency (never silently mixed)
    const eur = await addBrand(A.tenantId, 'EUR'); void eur;
    const mixed = await dayReport({ tenantId: A.tenantId }, '2026-10-12', '2026-10-13'); expect(mixed.portfolio).toBeNull(); expect(mixed.portfolioNote).toMatch(/different reporting currencies/);
    const usd = await dayReport({ tenantId: A.tenantId }, '2026-10-12', '2026-10-13', { reportingCurrency: 'USD' }); expect(usd.portfolio!.buckets.find(b => b.period === '2026-10-12')!.totals.paidOrders).toBe(1);
  });
  it('nothing unverified can enter: orders/lines/costs/links need an ACCEPTED inbox event of the right provider, production costs a SETTLED reservation', async () => {
    const S = await freshBrand(pool, 'prov'); const st = await makeStore(pool, S, 'USD', 'prov'); const T = { tenantId: S.tenantId };
    await expect(withScope(pool, T, c => c.query(`INSERT INTO oge.orders(tenant_id, brand_id, store_id, store_ref, external_order_id, ordered_at, financial_status, is_test, currency, total_minor, source_inbox_id) VALUES ($1,$2,$3,'x','1',now(),'paid',false,'USD',100,999999999)`, [S.tenantId, S.brandId, st.id]))).rejects.toThrow(/verified inbox/);
    await deliver(pool, st, 'orders/paid', orderBody({ id: 51 })); const o = await orderRow(pool, S, 51);
    const inbox = (provider: string) => withScope(pool, T, c => c.query(`INSERT INTO oge.inbox(tenant_id, provider, provider_account_ref, event_id, topic, body_sha256, body, status) VALUES ($1,$2,'x',$3,'t',$4,'{}','ACCEPTED') RETURNING id`, [S.tenantId, provider, randomUUID(), randomUUID().replace(/-/g, '').padEnd(64, '0')]).then(r => Number(r.rows[0].id)));
    const meta = await inbox('facebook');   // an accepted event, but not a Shopify one
    const cost = (prov: string, inboxId: number | null, scope: { tenantId: string; brandId?: string | null }) => withScope(pool, scope, c => c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, store_id, kind, order_id, amount_minor, currency, valid_from, provenance, source_inbox_id) VALUES ($1,$2,$3,'shipping',$4,100,'USD',now(),$5,$6)`, [S.tenantId, S.brandId, st.id, o.id, prov, inboxId]));
    await expect(cost('shopify_admin', meta, T)).rejects.toThrow(/matching provider/); await expect(cost('shopify_admin', 999999999, T)).rejects.toThrow(/matching provider/);
    await expect(cost('shopify_admin', null, T)).rejects.toThrow(/matching provider|check/); await expect(cost('shopify_admin', await inbox('shopify-admin'), S)).rejects.toThrow(/matching provider/); // brand sessions cannot even see the inbox
    await expect(cost('shopify_admin', await inbox('shopify-admin'), T)).resolves.toBeDefined();
    await expect(withScope(pool, T, c => c.query(`INSERT INTO oge.order_lines(tenant_id, brand_id, order_id, line_ref, quantity, source_inbox_id, source_updated_at) VALUES ($1,$2,$3,'zz',1,$4,now())`, [S.tenantId, S.brandId, o.id, meta]))).rejects.toThrow(/verified shopify/);
    await expect(withScope(pool, T, c => c.query(`INSERT INTO oge.attribution_links(tenant_id, brand_id, order_id, method, attribution_class, confidence_bp, source_inbox_id) VALUES ($1,$2,$3,'none','UNATTRIBUTED',1,$4)`, [S.tenantId, S.brandId, o.id, meta]))).rejects.toThrow(/verified shopify/);
    await expect(withScope(pool, T, c => c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, kind, budget_reservation_id, amount_minor, currency, valid_from, provenance) VALUES ($1,$2,'production_expense',$3,5,'USD',now(),'budget_ledger')`, [S.tenantId, S.brandId, randomUUID()]))).rejects.toThrow(/SETTLED reservation|foreign key/);
    await expect(withScope(pool, S, c => c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, store_id, kind, order_id, amount_minor, currency, valid_from, provenance, declared_by) VALUES ($1,$2,$3,'shipping',$4,-5,'USD',now(),'operator_declared','x')`, [S.tenantId, S.brandId, st.id, o.id]))).rejects.toThrow(/check/); // no negative money
  });
});
