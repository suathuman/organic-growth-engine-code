-- Commercial intelligence (Ext 003; master §14.1/§14.2; audit §17 + §3 item 5): order lines/extras, cost entries, FX rates,
-- attribution links, store sessions, sync watermarks, pre-auth Meta account resolver.
-- Conventions: tenant_id + brand_id, ENABLE+FORCE RLS (scope policies), tenant-composite FKs, money = integer minor units + ISO 4217,
-- no DELETE for oge_app. Provenance is enforced by triggers: a cost/attribution row is either tied to a verified inbox event
-- (shopify HMAC webhook / shopify-admin read), a SETTLED budget reservation, or explicitly 'operator_declared' (never "verified").
SET search_path = oge, public;

ALTER TABLE oge.orders ADD CONSTRAINT orders_tbi_key UNIQUE (tenant_id, brand_id, id);
ALTER TABLE oge.publications ADD CONSTRAINT publications_tbi_key UNIQUE (tenant_id, brand_id, id);

-- ============ order lines + commerce extras (from the SAME verified delivery that created/updated the order) ============
CREATE TABLE oge.order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, order_id uuid NOT NULL,
  line_ref text NOT NULL CHECK (length(line_ref) BETWEEN 1 AND 64),
  variant_ref text CHECK (variant_ref IS NULL OR length(variant_ref) BETWEEN 1 AND 64),
  product_ref text, sku text,
  quantity int NOT NULL CHECK (quantity >= 0),
  unit_price_minor bigint CHECK (unit_price_minor IS NULL OR unit_price_minor >= 0),
  source_inbox_id bigint NOT NULL, source_updated_at timestamptz NOT NULL,
  UNIQUE (tenant_id, order_id, line_ref),
  FOREIGN KEY (tenant_id, brand_id, order_id) REFERENCES oge.orders(tenant_id, brand_id, id)
);
CREATE TABLE oge.order_extras (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, order_id uuid NOT NULL,
  tax_minor bigint CHECK (tax_minor IS NULL OR tax_minor >= 0),                    -- NULL = unknown (never 0)
  shipping_charged_minor bigint CHECK (shipping_charged_minor IS NULL OR shipping_charged_minor >= 0),
  discount_codes text[] NOT NULL DEFAULT '{}',
  landing_site text, referring_site text,
  source_inbox_id bigint NOT NULL, source_updated_at timestamptz NOT NULL,
  UNIQUE (tenant_id, order_id),
  FOREIGN KEY (tenant_id, brand_id, order_id) REFERENCES oge.orders(tenant_id, brand_id, id)
);
CREATE FUNCTION oge.order_child_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM oge.inbox i WHERE i.id = NEW.source_inbox_id AND i.tenant_id = NEW.tenant_id AND i.status = 'ACCEPTED' AND i.provider IN ('shopify','shopify-admin')) THEN
    RAISE EXCEPTION 'order detail must originate from an accepted, verified shopify/shopify-admin inbox event' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.order_id <> OLD.order_id OR NEW.brand_id <> OLD.brand_id) THEN
    RAISE EXCEPTION 'identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_order_lines_guard BEFORE INSERT OR UPDATE ON oge.order_lines FOR EACH ROW EXECUTE FUNCTION oge.order_child_guard();
CREATE TRIGGER t_order_extras_guard BEFORE INSERT OR UPDATE ON oge.order_extras FOR EACH ROW EXECUTE FUNCTION oge.order_child_guard();

-- ============ FX rates: inputs with recorded source + as-of; never fetched by code ============
-- rate: 1 unit of base_currency = rate units of quote_currency (exact decimal, never float). Valid from as_of until the next as_of.
CREATE TABLE oge.fx_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  base_currency char(3) NOT NULL CHECK (base_currency ~ '^[A-Z]{3}$'),
  quote_currency char(3) NOT NULL CHECK (quote_currency ~ '^[A-Z]{3}$'),
  rate numeric(24,12) NOT NULL CHECK (rate > 0),
  as_of timestamptz NOT NULL,
  source text NOT NULL CHECK (length(btrim(source)) >= 3),                        -- e.g. 'ECB reference rates', 'operator'
  source_ref text,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (base_currency <> quote_currency),
  UNIQUE (tenant_id, base_currency, quote_currency, as_of)
);

-- ============ cost entries ============
CREATE TABLE oge.cost_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  store_id uuid,
  kind text NOT NULL CHECK (kind IN ('product_cogs','shipping','payment_fee','platform_fee','fulfillment_support','return_cost','chargeback','production_expense','fixed_operating')),
  variant_ref text CHECK (variant_ref IS NULL OR length(variant_ref) BETWEEN 1 AND 64),   -- product_cogs: unit cost per variant
  order_id uuid,                                                                          -- order-level kinds
  budget_reservation_id uuid,                                                             -- production_expense
  provider text,                                                                          -- e.g. higgsfield / apify
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  valid_from timestamptz NOT NULL,                                                        -- COGS/fixed: validity start; others: incurred_at
  valid_until timestamptz,                                                                -- NULL = open-ended (COGS) ; required for fixed_operating
  provenance text NOT NULL CHECK (provenance IN ('operator_declared','shopify_admin','shopify_webhook','budget_ledger')),
  source_inbox_id bigint, source_ref text, declared_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_until IS NULL OR valid_until > valid_from),
  CHECK ((kind = 'product_cogs') = (variant_ref IS NOT NULL)),
  CHECK ((kind IN ('shipping','payment_fee','platform_fee','fulfillment_support','return_cost','chargeback')) = (order_id IS NOT NULL)),
  CHECK ((kind = 'production_expense') = (budget_reservation_id IS NOT NULL)),
  CHECK (kind NOT IN ('product_cogs','shipping','payment_fee','platform_fee','fulfillment_support','return_cost','chargeback') OR store_id IS NOT NULL),
  CHECK (kind <> 'fixed_operating' OR valid_until IS NOT NULL),
  CHECK ((provenance = 'budget_ledger') = (kind = 'production_expense')),
  CHECK ((provenance IN ('shopify_admin','shopify_webhook')) = (source_inbox_id IS NOT NULL)),
  CHECK ((provenance = 'operator_declared') = (declared_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id, store_id) REFERENCES oge.store_connections(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, order_id) REFERENCES oge.orders(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, budget_reservation_id) REFERENCES oge.budget_reservations(tenant_id, id)
);
CREATE UNIQUE INDEX cost_entries_cogs_start ON oge.cost_entries (tenant_id, store_id, variant_ref, valid_from) WHERE kind = 'product_cogs';
CREATE UNIQUE INDEX cost_entries_source_ref ON oge.cost_entries (tenant_id, provenance, source_ref) WHERE source_ref IS NOT NULL;
CREATE UNIQUE INDEX cost_entries_one_reservation ON oge.cost_entries (tenant_id, budget_reservation_id) WHERE kind = 'production_expense';
CREATE INDEX cost_entries_order ON oge.cost_entries (tenant_id, order_id) WHERE order_id IS NOT NULL;
CREATE FUNCTION oge.cost_entry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  IF TG_OP = 'UPDATE' THEN   -- append-only except closing an open COGS validity window once
    IF (to_jsonb(NEW) - 'valid_until') IS DISTINCT FROM (to_jsonb(OLD) - 'valid_until') OR OLD.valid_until IS NOT NULL OR NEW.valid_until IS NULL OR NEW.kind <> 'product_cogs' THEN
      RAISE EXCEPTION 'cost entries are append-only (only an open product_cogs validity may be closed once)' USING ERRCODE = 'insufficient_privilege'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.provenance IN ('shopify_admin','shopify_webhook') THEN
    IF NOT EXISTS (SELECT 1 FROM oge.inbox i WHERE i.id = NEW.source_inbox_id AND i.tenant_id = NEW.tenant_id AND i.status = 'ACCEPTED'
        AND i.provider = CASE NEW.provenance WHEN 'shopify_admin' THEN 'shopify-admin' ELSE 'shopify' END) THEN
      RAISE EXCEPTION 'verified cost needs an accepted inbox event of the matching provider' USING ERRCODE = 'check_violation'; END IF;
  ELSIF NEW.provenance = 'budget_ledger' THEN
    SELECT state, brand_id, settled_minor, currency INTO r FROM oge.budget_reservations WHERE tenant_id = NEW.tenant_id AND id = NEW.budget_reservation_id;
    IF NOT FOUND OR r.state <> 'SETTLED' OR r.brand_id IS DISTINCT FROM NEW.brand_id OR r.settled_minor IS DISTINCT FROM NEW.amount_minor OR btrim(r.currency) <> NEW.currency THEN
      RAISE EXCEPTION 'production expense must equal a SETTLED reservation of the same brand and currency' USING ERRCODE = 'check_violation'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_cost_entry_guard BEFORE INSERT OR UPDATE ON oge.cost_entries FOR EACH ROW EXECUTE FUNCTION oge.cost_entry_guard();

-- ============ attribution ============
CREATE TABLE oge.attribution_codes (            -- operator-registered bindings: discount code / landing path -> publication
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('discount_code','landing_path')),
  value text NOT NULL CHECK (length(value) BETWEEN 1 AND 200),   -- discount codes stored upper-case; landing paths without query
  publication_id uuid NOT NULL,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, kind, value),
  FOREIGN KEY (tenant_id, brand_id, publication_id) REFERENCES oge.publications(tenant_id, brand_id, id)
);
CREATE TABLE oge.attribution_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, order_id uuid NOT NULL,
  publication_id uuid,
  method text NOT NULL CHECK (method IN ('utm_content','discount_code','landing_path','none')),
  attribution_class text NOT NULL CHECK (attribution_class IN ('DIRECT_VERIFIED','ASSISTED_SIGNAL','AMBIGUOUS','UNATTRIBUTED','SUPERSEDED')),
  confidence_bp int NOT NULL CHECK (confidence_bp BETWEEN 0 AND 10000),
  credited boolean NOT NULL DEFAULT false,
  evidence jsonb NOT NULL DEFAULT '{}',
  source_inbox_id bigint NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  CHECK (publication_id IS NOT NULL OR attribution_class IN ('UNATTRIBUTED','SUPERSEDED')),
  CHECK (NOT credited OR (attribution_class IN ('DIRECT_VERIFIED','ASSISTED_SIGNAL') AND publication_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, brand_id, order_id) REFERENCES oge.orders(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, publication_id) REFERENCES oge.publications(tenant_id, brand_id, id)
);
CREATE UNIQUE INDEX attribution_links_one_credit ON oge.attribution_links (tenant_id, order_id) WHERE credited;   -- no double credit
CREATE UNIQUE INDEX attribution_links_signal ON oge.attribution_links (tenant_id, order_id, method, coalesce(publication_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE TRIGGER t_attribution_guard BEFORE INSERT OR UPDATE ON oge.attribution_links FOR EACH ROW EXECUTE FUNCTION oge.order_child_guard();

-- ============ store sessions (conversion denominator; absent = unknown, never 0) + sync watermarks ============
CREATE TABLE oge.store_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, store_id uuid NOT NULL,
  day date NOT NULL,                                   -- store/brand-local calendar day
  sessions bigint NOT NULL CHECK (sessions >= 0),
  source text NOT NULL CHECK (length(btrim(source)) >= 3), recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, store_id, day),
  FOREIGN KEY (tenant_id, brand_id, store_id) REFERENCES oge.store_connections(tenant_id, brand_id, id)
);
CREATE TABLE oge.store_sync_state (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, store_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('orders_admin')),
  watermark timestamptz,                               -- max Order.updatedAt fully applied
  last_run_at timestamptz, last_status text, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, store_id, kind),
  FOREIGN KEY (tenant_id, brand_id, store_id) REFERENCES oge.store_connections(tenant_id, brand_id, id)
);

-- ============ RLS + grants ============
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['order_lines','order_extras','cost_entries','attribution_codes','attribution_links','store_sessions','store_sync_state'] LOOP
    EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id))', t);
  END LOOP;
END $$;
ALTER TABLE oge.fx_rates ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.fx_rates FORCE ROW LEVEL SECURITY;
CREATE POLICY p_read ON oge.fx_rates FOR SELECT USING (oge.scope_ok(tenant_id, NULL));
CREATE POLICY p_insert ON oge.fx_rates FOR INSERT WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session());
GRANT SELECT, INSERT ON oge.fx_rates, oge.cost_entries, oge.attribution_codes TO oge_app;
GRANT UPDATE (valid_until) ON oge.cost_entries TO oge_app;
GRANT SELECT, INSERT, UPDATE ON oge.order_lines, oge.order_extras, oge.attribution_links, oge.store_sessions, oge.store_sync_state TO oge_app;

-- ============ pre-auth Meta account resolver (unsigned Page/IG id -> tenant; the HMAC + bound-account check then authenticates) ============
-- Returns ONLY ids (no secrets). Callers must refuse unless exactly one row comes back (provider_subject_id is unique per tenant only).
CREATE FUNCTION oge.resolve_meta_account(p_platform text, p_subject text) RETURNS TABLE(account_id uuid, tenant_id uuid, brand_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = oge, pg_temp AS
$$ SELECT id, tenant_id, brand_id FROM oge.account_registry
   WHERE platform = p_platform AND provider_subject_id = p_subject AND p_platform IN ('facebook','instagram')
     AND ownership_verified_at IS NOT NULL AND status IN ('OAUTH_CONNECTED','PROFILE_VERIFIED','READY_FOR_PILOT','ACTIVE') $$;
CREATE POLICY p_owner_resolve ON oge.account_registry FOR SELECT TO oge_owner USING (true);
REVOKE ALL ON FUNCTION oge.resolve_meta_account(text, text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION oge.resolve_meta_account(text, text) TO oge_app;
