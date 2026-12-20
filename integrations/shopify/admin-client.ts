/**
 * Shopify Admin GraphQL client (read-only queries) — orders since a watermark with cursor pagination, order refunds, order
 * transactions with fees, ProductVariant → InventoryItem.unitCost.
 *
 * DOC STATUS: SCHEMA-VERIFIED 2026-11-28 (lead, via Shopify's official Admin GraphQL schema introspection + shopify.dev docs search;
 * read-only, no store data touched). Verified exactly as used: Order{id name createdAt updatedAt cancelledAt test displayFinancialStatus
 * currencyCode presentmentCurrencyCode totalPriceSet totalRefundedSet totalTaxSet totalShippingPriceSet discountCodes:[String!]!
 * customerJourneySummary.lastVisit.{landingPage referrerUrl utmParameters{source medium campaign content term}} lineItems refunds:[Refund!]!
 * transactions(first:Int):[OrderTransaction!]!}; OrderTransaction{kind status gateway processedAt amountSet fees:[TransactionFee!]!};
 * TransactionFee{type:String! amount:MoneyV2!}; Refund{id createdAt totalRefundedSet}; LineItem.originalUnitPriceSet:MoneyBag!;
 * InventoryItem.unitCost:MoneyV2 (needs "View product costs" permission); OrderDisplayFinancialStatus = AUTHORIZED|EXPIRED|PAID|
 * PARTIALLY_PAID|PARTIALLY_REFUNDED|PENDING|REFUNDED|VOIDED (all mapped in admin-sync.ts); orders(first after query sortKey) with
 * `updated_at` search filter; throttle = extensions.cost.{requestedQueryCost actualQueryCost throttleStatus{maximumAvailable
 * currentlyAvailable restoreRate}} and errors[].extensions.code THROTTLED (https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits,
 * https://shopify.dev/docs/api/admin-graphql/2026-10). STILL UNVERIFIED (needs a live store, B5): fee data presence without Shopify
 * Payments, customer-journey availability per plan/scope, real throttle timings. Exercised in tests against tests/fakes/fake-shopify-admin.ts.
 *
 * Safety: endpoint is always https://<shop>.myshopify.com/admin/api/<version>/graphql.json; a plain-http loopback endpoint exists only
 * when `loopbackEndpointForTests` is passed. The access token comes from a callback (Keychain), is sent in X-Shopify-Access-Token and is
 * never placed in errors, URLs or logs.
 */
export class AdminApiError extends Error { constructor(public readonly code: string, m: string, public readonly status?: number) { super(m); this.name = 'AdminApiError'; } }

export interface ThrottleStatus { maximumAvailable: number; currentlyAvailable: number; restoreRate: number }
export interface AdminClientOptions {
  shopDomain: string; apiVersion: string; token: () => string;
  loopbackEndpointForTests?: string;           // e.g. http://127.0.0.1:PORT (fake server)
  fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number; maxWaitMs?: number;
}
export interface GraphqlResult<T> { data: T; throttle: ThrottleStatus | null; attempts: number }

const SHOP = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

export class ShopifyAdminClient {
  private lastThrottle: ThrottleStatus | null = null; private lastCost = 0;
  readonly waits: number[] = [];                       // observable back-off history (tests / ops)
  constructor(private o: AdminClientOptions) {
    if (!SHOP.test(o.shopDomain)) throw new AdminApiError('BAD_SHOP', 'invalid shop domain');
    if (!/^20[0-9]{2}-(01|04|07|10)$/.test(o.apiVersion)) throw new AdminApiError('BAD_VERSION', 'invalid api version');
    if (o.loopbackEndpointForTests && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o.loopbackEndpointForTests)) throw new AdminApiError('BAD_ENDPOINT', 'test endpoint must be loopback http');
  }
  private url() { return `${this.o.loopbackEndpointForTests ?? `https://${this.o.shopDomain}`}/admin/api/${this.o.apiVersion}/graphql.json`; }
  private sleep(ms: number) { this.waits.push(ms); return (this.o.sleep ?? (m => new Promise<void>(r => setTimeout(r, m))))(ms); }

  /** Proactive pacing: if the last response says the bucket cannot pay the last query's cost, wait for the restore. */
  private async pace() {
    const t = this.lastThrottle; if (!t || t.restoreRate <= 0) return;
    const deficit = this.lastCost - t.currentlyAvailable; if (deficit > 0) { await this.sleep(Math.min(this.o.maxWaitMs ?? 30_000, Math.ceil(deficit / t.restoreRate * 1000))); this.lastThrottle = { ...t, currentlyAvailable: this.lastCost }; }
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<GraphqlResult<T>> {
    const max = this.o.maxAttempts ?? 6; const f = this.o.fetchImpl ?? fetch;
    for (let attempt = 1; ; attempt++) {
      await this.pace();
      let res: Response;
      try { res = await f(this.url(), { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopify-access-token': this.o.token() }, body: JSON.stringify({ query, variables }), redirect: 'error' }); }
      catch { if (attempt >= max) throw new AdminApiError('NETWORK', 'network error'); await this.sleep(Math.min(this.o.maxWaitMs ?? 30_000, 250 * 2 ** attempt)); continue; }
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= max) throw new AdminApiError(res.status === 429 ? 'THROTTLED' : 'SERVER', `gave up after ${attempt} attempts (HTTP ${res.status})`, res.status);
        const ra = Number(res.headers.get('retry-after')); await this.sleep(Math.min(this.o.maxWaitMs ?? 30_000, Number.isFinite(ra) && ra > 0 ? Math.ceil(ra * 1000) : 500 * 2 ** attempt)); continue;
      }
      if (res.status === 401 || res.status === 403) throw new AdminApiError('AUTH', `HTTP ${res.status}`, res.status);
      if (res.status !== 200) throw new AdminApiError('HTTP', `unexpected HTTP ${res.status}`, res.status);
      let j: { data?: T; errors?: { message?: string; extensions?: { code?: string } }[]; extensions?: { cost?: { requestedQueryCost?: number; actualQueryCost?: number | null; throttleStatus?: Partial<ThrottleStatus> } } };
      try { j = await res.json() as typeof j; } catch { throw new AdminApiError('BAD_JSON', 'response is not JSON'); }
      const ts = j.extensions?.cost?.throttleStatus; const cost = j.extensions?.cost;
      const throttle: ThrottleStatus | null = ts && typeof ts.currentlyAvailable === 'number' && typeof ts.restoreRate === 'number' && typeof ts.maximumAvailable === 'number'
        ? { maximumAvailable: ts.maximumAvailable, currentlyAvailable: ts.currentlyAvailable, restoreRate: ts.restoreRate } : null;
      if (throttle) { this.lastThrottle = throttle; this.lastCost = cost?.actualQueryCost ?? cost?.requestedQueryCost ?? this.lastCost; }
      const errs = j.errors ?? [];
      if (errs.some(e => e.extensions?.code === 'THROTTLED')) {
        if (attempt >= max) throw new AdminApiError('THROTTLED', `still throttled after ${attempt} attempts`);
        const need = cost?.requestedQueryCost ?? this.lastCost; const rate = throttle?.restoreRate ?? 0;
        const wait = rate > 0 && throttle ? Math.ceil(Math.max(need - throttle.currentlyAvailable, 1) / rate * 1000) : 1000 * attempt;
        await this.sleep(Math.min(this.o.maxWaitMs ?? 30_000, wait)); this.lastThrottle = null; continue; // the wait already restored the bucket: no extra pacing sleep
      }
      if (errs.length) throw new AdminApiError(errs[0]?.extensions?.code ?? 'GRAPHQL', String(errs[0]?.message ?? 'graphql error').slice(0, 200));
      if (j.data === undefined) throw new AdminApiError('NO_DATA', 'response has no data');
      return { data: j.data, throttle, attempts: attempt };
    }
  }
}

// ---------------------------------------------------------------- queries + typed pages
export interface Money { amount: string; currencyCode: string }
export interface AdminTransaction { id: string; kind: string; status: string; gateway: string | null; processedAt: string | null; amountSet: { shopMoney: Money }; fees: { type: string | null; amount: Money }[] }
export interface AdminOrderFull {
  id: string; name: string; createdAt: string; updatedAt: string; cancelledAt: string | null; test: boolean; displayFinancialStatus: string;
  currencyCode: string; presentmentCurrencyCode: string | null;
  totalPriceSet: { shopMoney: Money }; totalRefundedSet: { shopMoney: Money }; totalTaxSet: { shopMoney: Money } | null; totalShippingPriceSet: { shopMoney: Money } | null;
  discountCodes: string[];
  customerJourneySummary: { lastVisit: { landingPage: string | null; referrerUrl: string | null; utmParameters: { source: string | null; medium: string | null; campaign: string | null; content: string | null; term: string | null } | null } | null } | null;
  lineItems: { nodes: { id: string; quantity: number; originalUnitPriceSet?: { shopMoney: Money } | null; variant: { id: string; sku: string | null; product: { id: string } | null } | null }[] };
  refunds: { id: string; createdAt: string; totalRefundedSet: { shopMoney: Money } }[];
  transactions: AdminTransaction[];
}
export const ORDERS_QUERY = `query OrdersSince($first:Int!, $after:String, $query:String) {
  orders(first:$first, after:$after, query:$query, sortKey:UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt cancelledAt test displayFinancialStatus currencyCode presentmentCurrencyCode
      totalPriceSet { shopMoney { amount currencyCode } } totalRefundedSet { shopMoney { amount currencyCode } }
      totalTaxSet { shopMoney { amount currencyCode } } totalShippingPriceSet { shopMoney { amount currencyCode } }
      discountCodes
      customerJourneySummary { lastVisit { landingPage referrerUrl utmParameters { source medium campaign content term } } }
      lineItems(first:100) { nodes { id quantity originalUnitPriceSet { shopMoney { amount currencyCode } } variant { id sku product { id } } } }
      refunds { id createdAt totalRefundedSet { shopMoney { amount currencyCode } } }
      transactions(first:50) { id kind status gateway processedAt amountSet { shopMoney { amount currencyCode } } fees { type amount { amount currencyCode } } }
    }
  }
}`;
export const VARIANT_COST_QUERY = `query VariantCosts($ids:[ID!]!) { nodes(ids:$ids) { ... on ProductVariant { id inventoryItem { id unitCost { amount currencyCode } } } } }`;

export interface OrdersPage { orders: AdminOrderFull[]; hasNextPage: boolean; endCursor: string | null; throttle: ThrottleStatus | null }
export async function fetchOrdersPage(c: ShopifyAdminClient, a: { updatedSince: Date; after?: string | null; first?: number }): Promise<OrdersPage> {
  const r = await c.graphql<{ orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: AdminOrderFull[] } }>(ORDERS_QUERY,
    { first: a.first ?? 50, after: a.after ?? null, query: `updated_at:>='${a.updatedSince.toISOString()}'` });
  return { orders: r.data.orders.nodes, hasNextPage: r.data.orders.pageInfo.hasNextPage, endCursor: r.data.orders.pageInfo.endCursor, throttle: r.throttle };
}
export async function fetchVariantUnitCosts(c: ShopifyAdminClient, variantGids: string[]): Promise<{ variantGid: string; unitCost: Money | null }[]> {
  const out: { variantGid: string; unitCost: Money | null }[] = [];
  for (let i = 0; i < variantGids.length; i += 50) {
    const r = await c.graphql<{ nodes: ({ id: string; inventoryItem: { unitCost: Money | null } | null } | null)[] }>(VARIANT_COST_QUERY, { ids: variantGids.slice(i, i + 50) });
    for (const n of r.data.nodes) if (n) out.push({ variantGid: n.id, unitCost: n.inventoryItem?.unitCost ?? null });
  }
  return out;
}
