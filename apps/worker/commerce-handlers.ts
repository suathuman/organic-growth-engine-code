/**
 * `commerce_reconcile` (tenant job, scheduled): authoritative Shopify Admin reconciliation per active store connection
 * (integrations/shopify/admin-sync.ts → orders enter the inbox as provider 'shopify-admin', attribution + fee entries follow). One store failing
 * (auth, throttling, outage) never blocks the others; the circuit breaker (provider 'shopify') stops hammering an outage; an AUTH failure opens a human task
 * (the admin token must be re-issued — not an OAuth account). Tokens come from the injectable secret store (Keychain `admin_token_ref`).
 * `kpi_snapshot` (daily) stays in handlers.ts.
 */
import { withScope } from '../../infrastructure/database/db.js';
import { ShopifyAdminClient, AdminApiError } from '../../integrations/shopify/admin-client.js';
import { syncOrdersFromAdmin, type SyncStore } from '../../integrations/shopify/admin-sync.js';
import type { SecretStore } from './publish-routing.js';
import { humanTask, type CircuitBreaker } from './diagnosis.js';
import type { Handler, Schedule } from './runner.js';

export interface CommerceDeps {
  secrets: SecretStore; breaker?: CircuitBreaker; clock?: () => Date;
  /** test seam: build the client (default: real ShopifyAdminClient with the store's Keychain token). */
  clientFor?: (store: SyncStore & { apiVersion: string; token: string }) => ShopifyAdminClient;
  maxPages?: number;
}
export function commerceHandlers(d: CommerceDeps): { handlers: Record<string, Handler>; schedules: Schedule[] } {
  const commerce_reconcile: Handler = async ({ pool, lease }) => {
    const stores = (await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`SELECT s.id, s.brand_id, s.shop_domain, s.shop_currency, s.api_version, s.admin_token_ref FROM oge.store_connections s JOIN oge.brands b ON b.id=s.brand_id
        WHERE s.status='active' AND s.admin_token_ref IS NOT NULL AND b.status NOT IN ('ARCHIVED','PAUSED') AND NOT b.is_reference ORDER BY s.id`))).rows;
    const out: Record<string, unknown> = {}; let failed = 0;
    for (const s of stores) {
      const key = String(s.shop_domain);
      try {
        if (d.breaker) { const a = await d.breaker.admit('shopify'); if (!a.allow) { out[key] = { skipped: 'circuit_open' }; continue; } }
        const token = await d.secrets.read(s.admin_token_ref);
        const store = { id: s.id, tenantId: lease.tenantId, brandId: s.brand_id, shopDomain: s.shop_domain, currency: String(s.shop_currency).trim() };
        const client = d.clientFor ? d.clientFor({ ...store, apiVersion: s.api_version, token }) : new ShopifyAdminClient({ shopDomain: s.shop_domain, apiVersion: s.api_version, token: () => token });
        const r = await syncOrdersFromAdmin(pool, store, client, { ...(d.maxPages && { maxPages: d.maxPages }), ...(d.clock && { now: d.clock }) });
        out[key] = { seen: r.seen, inserted: r.inserted, corrected: r.corrected, conflicts: r.conflicts, rejected: r.rejected.length, watermark: r.watermark };
        if (d.breaker) await d.breaker.recordSuccess('shopify');
      } catch (e) {
        failed++; const code = e instanceof AdminApiError ? e.code : 'ERROR'; out[key] = { error: code };
        if (code === 'AUTH') await humanTask(pool, lease.tenantId, s.brand_id, { type: 'shopify_token_invalid', subject: s.id, detail: { shop: s.shop_domain, note: 'admin token rejected: re-issue the token and store it in the Keychain' } });
        else if (d.breaker && ['THROTTLED', 'HTTP_5XX', 'NETWORK', 'ERROR'].includes(code)) await d.breaker.recordFailure('shopify', `reconcile ${code}`);
      }
    }
    return { ok: true, result: { stores: stores.length, failed, detail: out } };
  };
  commerce_reconcile.tenantOnly = true;
  return { handlers: { commerce_reconcile }, schedules: [{ name: 'commerce-30m', everyMs: 30 * 60_000, kind: 'commerce_reconcile', operation: 'commerce.reconcile', autonomyClass: 'A1' }] };
}
