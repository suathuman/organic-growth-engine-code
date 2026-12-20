-- Review closure (2026-11-28 adversarial review, findings #9, #10, #13, #14b). Forward-only; 0001–0003 untouched.
-- FKs are added NOT VALID and then VALIDATEd (legacy rows on oge_test must pass or the migration aborts — no silent skip).
SET search_path = oge, public;

-- ===================== #9 composite tenant/brand foreign keys =====================
-- Parent keys that include the brand, so a child can only point at a parent of the SAME tenant AND brand.
ALTER TABLE oge.products              ADD CONSTRAINT products_tbi_key              UNIQUE (tenant_id, brand_id, id);
ALTER TABLE oge.account_registry      ADD CONSTRAINT account_registry_tbi_key      UNIQUE (tenant_id, brand_id, id);
ALTER TABLE oge.publication_manifests ADD CONSTRAINT publication_manifests_tbi_key UNIQUE (tenant_id, brand_id, id);
ALTER TABLE oge.permission_scopes     ADD CONSTRAINT permission_scopes_tbi_key     UNIQUE (tenant_id, brand_id, id);
-- Tenant-composite parent keys for tables that had id-only FKs (cross-tenant existence oracle).
ALTER TABLE oge.budget_accounts       ADD CONSTRAINT budget_accounts_ti_key        UNIQUE (tenant_id, id);
ALTER TABLE oge.budget_reservations   ADD CONSTRAINT budget_reservations_ti_key    UNIQUE (tenant_id, id);
ALTER TABLE oge.actor_registry        ADD CONSTRAINT actor_registry_ti_key         UNIQUE (tenant_id, id);
ALTER TABLE oge.actor_runs            ADD CONSTRAINT actor_runs_ti_key             UNIQUE (tenant_id, id);
ALTER TABLE oge.research_inventory    ADD CONSTRAINT research_inventory_ti_key     UNIQUE (tenant_id, id);

ALTER TABLE oge.product_claims      ADD CONSTRAINT product_claims_product_tb_fk FOREIGN KEY (tenant_id, brand_id, product_id) REFERENCES oge.products(tenant_id, brand_id, id) NOT VALID;
ALTER TABLE oge.capability_registry ADD CONSTRAINT capability_account_tb_fk     FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id) NOT VALID;
ALTER TABLE oge.approvals           ADD CONSTRAINT approvals_manifest_tb_fk     FOREIGN KEY (tenant_id, brand_id, manifest_id) REFERENCES oge.publication_manifests(tenant_id, brand_id, id) NOT VALID;
ALTER TABLE oge.approvals           ADD CONSTRAINT approvals_scope_tb_fk        FOREIGN KEY (tenant_id, brand_id, scope_id) REFERENCES oge.permission_scopes(tenant_id, brand_id, id) NOT VALID;
ALTER TABLE oge.publications        ADD CONSTRAINT publications_manifest_tb_fk  FOREIGN KEY (tenant_id, brand_id, manifest_id) REFERENCES oge.publication_manifests(tenant_id, brand_id, id) NOT VALID;
ALTER TABLE oge.jobs                ADD CONSTRAINT jobs_brand_tb_fk             FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id) NOT VALID;
ALTER TABLE oge.outbox              ADD CONSTRAINT outbox_brand_tb_fk           FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id) NOT VALID;
ALTER TABLE oge.outbox              ADD CONSTRAINT outbox_reservation_t_fk      FOREIGN KEY (tenant_id, budget_reservation_id) REFERENCES oge.budget_reservations(tenant_id, id) NOT VALID;
ALTER TABLE oge.actor_runs          ADD CONSTRAINT actor_runs_brand_tb_fk       FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id) NOT VALID;
ALTER TABLE oge.actor_runs          ADD CONSTRAINT actor_runs_registry_t_fk     FOREIGN KEY (tenant_id, actor_registry_id) REFERENCES oge.actor_registry(tenant_id, id) NOT VALID;
ALTER TABLE oge.actor_runs          ADD CONSTRAINT actor_runs_reservation_t_fk  FOREIGN KEY (tenant_id, budget_reservation_id) REFERENCES oge.budget_reservations(tenant_id, id) NOT VALID;
ALTER TABLE oge.research_inventory  ADD CONSTRAINT research_inventory_brand_tb_fk FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id) NOT VALID;
ALTER TABLE oge.budget_accounts     ADD CONSTRAINT budget_accounts_parent_t_fk  FOREIGN KEY (tenant_id, parent_id) REFERENCES oge.budget_accounts(tenant_id, id) NOT VALID;
ALTER TABLE oge.budget_reservations ADD CONSTRAINT budget_reservations_leaf_t_fk FOREIGN KEY (tenant_id, leaf_account_id) REFERENCES oge.budget_accounts(tenant_id, id) NOT VALID;
ALTER TABLE oge.budget_ledger       ADD CONSTRAINT budget_ledger_reservation_t_fk FOREIGN KEY (tenant_id, reservation_id) REFERENCES oge.budget_reservations(tenant_id, id) NOT VALID;
ALTER TABLE oge.raw_records         ADD CONSTRAINT raw_records_run_t_fk         FOREIGN KEY (tenant_id, actor_run_id) REFERENCES oge.actor_runs(tenant_id, id) NOT VALID;
ALTER TABLE oge.post_snapshots      ADD CONSTRAINT post_snapshots_run_t_fk      FOREIGN KEY (tenant_id, actor_run_id) REFERENCES oge.actor_runs(tenant_id, id) NOT VALID;
ALTER TABLE oge.research_segments   ADD CONSTRAINT research_segments_inv_t_fk   FOREIGN KEY (tenant_id, inventory_id) REFERENCES oge.research_inventory(tenant_id, id) NOT VALID;

DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT conrelid::regclass AS t, conname FROM pg_constraint WHERE connamespace = 'oge'::regnamespace AND contype = 'f' AND NOT convalidated LOOP
    EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.t, r.conname);
  END LOOP;
END $$;

-- product_claims.evidence_ids: every id must be a product_claim evidence record of the SAME tenant AND brand.
-- Explicit tenant+brand comparison: a tenant-wide session can see every brand's evidence, so "visible" is not enough.
CREATE FUNCTION oge.check_claim_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad int;
BEGIN
  SELECT count(*) INTO bad FROM unnest(NEW.evidence_ids) AS e(id)
   WHERE NOT EXISTS (SELECT 1 FROM oge.evidence_records r WHERE r.id = e.id AND r.tenant_id = NEW.tenant_id AND r.brand_id = NEW.brand_id AND r.kind = 'product_claim');
  IF bad > 0 THEN RAISE EXCEPTION 'product_claims.evidence_ids: % id(s) not product_claim evidence of this brand', bad USING ERRCODE = 'foreign_key_violation'; END IF;
  IF cardinality(NEW.evidence_ids) <> (SELECT count(DISTINCT x) FROM unnest(NEW.evidence_ids) x) THEN RAISE EXCEPTION 'duplicate evidence id' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_claim_evidence BEFORE INSERT OR UPDATE OF evidence_ids, tenant_id, brand_id ON oge.product_claims FOR EACH ROW EXECUTE FUNCTION oge.check_claim_evidence();

-- ===================== #14b strict brand scoping =====================
-- scope_ok() is kept (tenant-only tables call it with NULL). New strict predicate: a brand-narrowed session sees and
-- writes ONLY rows of its own brand — tenant-wide (NULL-brand) rows are invisible/unwritable to it.
CREATE FUNCTION oge.scope_strict(t uuid, b uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT t IS NOT NULL AND t = oge.app_tenant() AND (oge.app_brand() IS NULL OR b = oge.app_brand()) $$;
GRANT EXECUTE ON FUNCTION oge.scope_strict(uuid, uuid) TO oge_app;

DO $$ DECLARE t text; col text; BEGIN
  FOREACH t IN ARRAY ARRAY['brands','brand_markets','products','product_claims','media_assets','account_registry','capability_registry',
    'permission_scopes','jobs','outbox','publication_manifests','approvals','publications','actor_runs','research_inventory','audit_events','api_tokens']
  LOOP
    col := CASE WHEN t = 'brands' THEN 'id' ELSE 'brand_id' END;
    EXECUTE format('DROP POLICY p_scope ON oge.%I', t);
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_strict(tenant_id, %s)) WITH CHECK (oge.scope_strict(tenant_id, %s))', t, col, col);
  END LOOP;
END $$;
-- Evidence: tenant-wide reference evidence stays READABLE by brand sessions (preflight still rejects it for brand rights),
-- but a brand session can no longer create tenant-wide or foreign-brand evidence.
DROP POLICY p_scope ON oge.evidence_records;
CREATE POLICY p_read  ON oge.evidence_records FOR SELECT USING (oge.scope_ok(tenant_id, brand_id));
CREATE POLICY p_write ON oge.evidence_records FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id));

-- Budget: accounts get a brand column. overall/provider rows are tenant-wide (NULL) and MUST stay visible to brand
-- sessions because reserve() locks the chain root-first; other brands' subtrees become invisible. A brand session may only
-- move reserved/settled amounts — never limits, hierarchy, scope or period (trigger). Residual (documented, ADR-014):
-- brand sessions can read tenant-wide overall/provider totals and the tenant-only budget_ledger.
ALTER TABLE oge.budget_accounts ADD COLUMN brand_id uuid;
ALTER TABLE oge.budget_accounts ADD CONSTRAINT budget_accounts_brand_tb_fk FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id);
ALTER TABLE oge.budget_accounts ADD CONSTRAINT budget_accounts_brand_kind CHECK (brand_id IS NULL OR scope_kind IN ('brand','campaign','job'));
ALTER TABLE oge.budget_reservations ADD COLUMN brand_id uuid;
ALTER TABLE oge.budget_reservations ADD CONSTRAINT budget_reservations_brand_tb_fk FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id);

CREATE FUNCTION oge.budget_account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pb uuid; pfound boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.parent_id IS NOT NULL THEN
      SELECT brand_id, true INTO pb, pfound FROM oge.budget_accounts WHERE id = NEW.parent_id;
      IF pb IS NOT NULL AND NEW.brand_id IS DISTINCT FROM pb THEN RAISE EXCEPTION 'child budget account must inherit parent brand' USING ERRCODE = 'check_violation'; END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.parent_id IS DISTINCT FROM OLD.parent_id OR NEW.brand_id IS DISTINCT FROM OLD.brand_id
     OR NEW.scope_kind <> OLD.scope_kind OR NEW.scope_ref <> OLD.scope_ref OR NEW.currency <> OLD.currency THEN
    RAISE EXCEPTION 'budget account identity is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF oge.app_brand() IS NOT NULL AND (NEW.limit_minor <> OLD.limit_minor OR NEW.period_start <> OLD.period_start OR NEW.period_end <> OLD.period_end) THEN
    RAISE EXCEPTION 'brand-scoped session cannot change budget limits or periods' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_budget_guard BEFORE INSERT OR UPDATE ON oge.budget_accounts FOR EACH ROW EXECUTE FUNCTION oge.budget_account_guard();

-- Reservation brand = leaf account brand (set by trigger, never by caller).
CREATE FUNCTION oge.reservation_brand() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.brand_id := (SELECT brand_id FROM oge.budget_accounts WHERE id = NEW.leaf_account_id);
  ELSIF NEW.brand_id IS DISTINCT FROM OLD.brand_id OR NEW.leaf_account_id <> OLD.leaf_account_id OR NEW.amount_minor <> OLD.amount_minor OR NEW.currency <> OLD.currency THEN
    RAISE EXCEPTION 'reservation identity is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_reservation_brand BEFORE INSERT OR UPDATE ON oge.budget_reservations FOR EACH ROW EXECUTE FUNCTION oge.reservation_brand();

DROP POLICY p_scope ON oge.budget_accounts;
CREATE POLICY p_read   ON oge.budget_accounts FOR SELECT USING (oge.scope_ok(tenant_id, brand_id));
CREATE POLICY p_insert ON oge.budget_accounts FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id));
CREATE POLICY p_update ON oge.budget_accounts FOR UPDATE USING (oge.scope_ok(tenant_id, brand_id)) WITH CHECK (oge.scope_ok(tenant_id, brand_id));
DROP POLICY p_scope ON oge.budget_reservations;
CREATE POLICY p_scope ON oge.budget_reservations USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));

-- ===================== #10 publish gate inputs =====================
ALTER TABLE oge.capability_registry ADD COLUMN paid_partnership_label_supported text NOT NULL DEFAULT 'unknown'
  CHECK (paid_partnership_label_supported IN ('true','false','unknown'));
ALTER TABLE oge.publications ADD COLUMN dispatched_at timestamptz;   -- set when IN_FLIGHT; counted by rate limits
CREATE INDEX publications_dispatched ON oge.publications (tenant_id, dispatched_at) WHERE dispatched_at IS NOT NULL;
-- One reservation backs at most one external effect.
CREATE UNIQUE INDEX outbox_one_effect_per_reservation ON oge.outbox (tenant_id, budget_reservation_id) WHERE budget_reservation_id IS NOT NULL;

-- ===================== #13 persisted API idempotency =====================
CREATE TABLE oge.api_idempotency (
  tenant_id uuid NOT NULL,
  brand_id uuid,
  token_id uuid NOT NULL REFERENCES oge.api_tokens(id),
  idem_key text NOT NULL CHECK (idem_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  route text NOT NULL,
  request_sha256 char(64) NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  status_code int,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (token_id, idem_key),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
ALTER TABLE oge.api_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE oge.api_idempotency FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.api_idempotency USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));
GRANT SELECT, INSERT ON oge.api_idempotency TO oge_app;
GRANT UPDATE (status_code, response, completed_at) ON oge.api_idempotency TO oge_app;
