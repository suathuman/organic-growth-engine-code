/**
 * Local FAKE of the Shopify Admin GraphQL endpoint (real HTTP on 127.0.0.1) — contract tests only. Shaped after the Admin GraphQL
 * API as recalled by the author; NOT verified against shopify.dev (no network authority in the session) and NOT evidence of live behaviour.
 * Behaviours: header access token check, `orders(first, after, query:"updated_at:>='…'")` sorted by updatedAt with opaque cursors,
 * `nodes(ids:)` for ProductVariant.inventoryItem.unitCost, a leaky-bucket cost model (maximumAvailable/currentlyAvailable/restoreRate)
 * on a VIRTUAL clock (`advance(ms)` — the client's injected sleep calls it), THROTTLED errors (HTTP 200), HTTP 429 + Retry-After, 503.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AdminOrderFull } from '../../integrations/shopify/admin-client.js';

export interface FakeFaults { throttleNextN?: number; http429Next?: number; http503Next?: number; alwaysThrottle?: boolean; throttleAfter?: number; badTokenNext?: number }
export class FakeShopifyAdmin {
  orders: AdminOrderFull[] = []; variantCosts = new Map<string, { amount: string; currencyCode: string } | null>();
  faults: FakeFaults = {}; requests: { kind: 'orders' | 'nodes'; after: string | null; first: number | null; query: string | null; token: string | undefined }[] = [];
  bucket = { max: 1000, available: 1000, restoreRate: 50 }; throttledCount = 0;
  private srv = http.createServer((q, s) => void this.handle(q, s));
  constructor(public token: string) {}
  get url() { return `http://127.0.0.1:${(this.srv.address() as AddressInfo).port}`; }
  start() { return new Promise<void>(r => this.srv.listen(0, '127.0.0.1', r)); }
  stop() { return new Promise<void>(r => this.srv.close(() => r())); }
  advance(ms: number) { this.bucket.available = Math.min(this.bucket.max, this.bucket.available + this.bucket.restoreRate * ms / 1000); }
  private ext(requested: number, actual: number | null) { return { cost: { requestedQueryCost: requested, actualQueryCost: actual, throttleStatus: { maximumAvailable: this.bucket.max, currentlyAvailable: Math.floor(this.bucket.available), restoreRate: this.bucket.restoreRate } } }; }
  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST' || !/^\/admin\/api\/20\d\d-(01|04|07|10)\/graphql\.json$/.test(req.url ?? '')) return send(404, { errors: 'not found' });
    const token = req.headers['x-shopify-access-token'] as string | undefined;
    if (this.faults.badTokenNext) { this.faults.badTokenNext--; return send(401, { errors: '[API] Invalid API key or access token' }); }
    if (token !== this.token) return send(401, { errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' });
    if (this.faults.http429Next) { this.faults.http429Next--; return send(429, { errors: 'Throttled' }, { 'retry-after': '2' }); }
    if (this.faults.http503Next) { this.faults.http503Next--; return send(503, { errors: 'unavailable' }); }
    const { query, variables } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { query: string; variables: Record<string, unknown> };
    const isOrders = /\borders\(/.test(query); const first = isOrders ? Number(variables.first ?? 50) : null;
    this.requests.push({ kind: isOrders ? 'orders' : 'nodes', after: (variables.after as string | null) ?? null, first, query: (variables.query as string | null) ?? null, token });
    const requested = isOrders ? 10 + (first ?? 50) * 8 : 12;
    if (this.faults.alwaysThrottle || (this.faults.throttleAfter !== undefined && this.requests.length > this.faults.throttleAfter) || this.faults.throttleNextN || this.bucket.available < requested) {
      if (this.faults.throttleNextN) { this.faults.throttleNextN--; this.bucket.available = Math.min(this.bucket.available, requested - 1); }
      this.throttledCount++;
      return send(200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED', documentation: 'https://shopify.dev/api/usage/rate-limits' } }], extensions: this.ext(requested, null) });
    }
    this.bucket.available -= requested;
    if (isOrders) {
      const m = /updated_at:>='([^']+)'/.exec(String(variables.query ?? '')); const since = m ? Date.parse(m[1]!) : 0;
      const sorted = this.orders.filter(o => Date.parse(o.updatedAt) >= since).sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || a.id.localeCompare(b.id));
      const start = variables.after ? Number(Buffer.from(String(variables.after), 'base64').toString('utf8')) + 1 : 0;
      const slice = sorted.slice(start, start + (first ?? 50)); const end = start + slice.length;
      return send(200, { data: { orders: { pageInfo: { hasNextPage: end < sorted.length, endCursor: slice.length ? Buffer.from(String(end - 1)).toString('base64') : null }, nodes: slice } }, extensions: this.ext(requested, requested - 4) });
    }
    const ids = (variables.ids as string[]) ?? [];
    return send(200, { data: { nodes: ids.map(id => (this.variantCosts.has(id) ? { id, inventoryItem: { id: `gid://shopify/InventoryItem/${id.split('/').pop()}`, unitCost: this.variantCosts.get(id) } } : null)) }, extensions: this.ext(requested, 8) });
  }
}
