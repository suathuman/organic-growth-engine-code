-- Directive 003 §6 + audit M-5: store-specific credentials, webhook → order persistence, lifecycle ordering, reconciliation.
SET search_path = oge, public;
CREATE TABLE oge.store_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('shopify')),
  shop_domain text NOT NULL UNIQUE CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$'),   -- one shop ↔ one brand, globally
  webhook_secret_ref text NOT NULL CHECK (webhook_secret_ref ~ '^keychain:oge/shopify/[a-z0-9.-]+/webhook$'),
  admin_token_ref text CHECK (admin_token_ref IS NULL OR admin_token_ref ~ '^keychain:oge/shopify/[a-z0-9.-]+/admin$'),
  api_version text NOT NULL CHECK (api_version ~ '^20[0-9]{2}-(01|04|07|10)$'),
  shop_currency char(3) NOT NULL CHECK (shop_currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
ALTER TABLE oge.store_connections ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.store_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.store_connections USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND oge.tenant_session());
GRANT SELECT, INSERT ON oge.store_connections TO oge_app; GRANT UPDATE (status) ON oge.store_connections TO oge_app;
-- Pre-auth lookup by the (unauthenticated) shop-domain header: returns only the SECRET REFERENCE (never a value). The webhook is
-- then verified with THAT shop's secret, so claiming another shop's domain requires that shop's secret (M-5).
CREATE FUNCTION oge.resolve_store(p_shop text) RETURNS TABLE(store_id uuid, tenant_id uuid, brand_id uuid, webhook_secret_ref text, api_version text, shop_currency char(3))
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = oge, pg_temp AS
$$ SELECT id, tenant_id, brand_id, webhook_secret_ref, api_version, shop_currency FROM oge.store_connections WHERE shop_domain = lower(p_shop) AND status = 'active' $$;
CREATE POLICY p_owner_resolve ON oge.store_connections FOR SELECT TO oge_owner USING (true);
REVOKE ALL ON FUNCTION oge.resolve_store(text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION oge.resolve_store(text) TO oge_app;

ALTER TABLE oge.orders
  ADD COLUMN store_id uuid,
  ADD COLUMN order_name text,
  ADD COLUMN source_updated_at timestamptz,             -- Shopify updated_at of the applied state (out-of-order guard)
  ADD COLUMN presentment_currency char(3),
  ADD COLUMN attribution_source text,
  ADD COLUMN reconciled_at timestamptz,
  ADD CONSTRAINT orders_store_tb_fk FOREIGN KEY (tenant_id, brand_id, store_id) REFERENCES oge.store_connections(tenant_id, brand_id, id);
CREATE TABLE oge.order_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, store_id uuid NOT NULL,
  window_from timestamptz NOT NULL, window_to timestamptz NOT NULL,
  authoritative_count int NOT NULL, local_count int NOT NULL,
  missing_locally int NOT NULL, mismatched int NOT NULL, extra_locally int NOT NULL,
  details jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, brand_id, store_id) REFERENCES oge.store_connections(tenant_id, brand_id, id)
);
ALTER TABLE oge.order_reconciliations ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.order_reconciliations FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.order_reconciliations USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));
GRANT SELECT, INSERT ON oge.order_reconciliations TO oge_app;
-- Orders must still come from an ACCEPTED inbox event; authenticated Admin-API reconciliation rows enter the inbox as provider
-- 'shopify-admin' events (our own authenticated read), so the provenance rule stays single and strict.
