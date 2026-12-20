-- Independent audit 2026-11-28 (docs/acceptance/audit-2026-11-28-ext001-raw.md): H1, H2, H4.
-- Threat model (ADR-018): RLS + triggers defend against APPLICATION BUGS in a correctly scoped session. A compromised oge_app
-- SQL connection can set app.tenant_id itself — that is a full tenant compromise and is out of scope for RLS by design.
SET search_path = oge, public;
CREATE FUNCTION oge.tenant_session() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT oge.app_tenant() IS NOT NULL AND oge.app_brand() IS NULL $$;
GRANT EXECUTE ON FUNCTION oge.tenant_session() TO oge_app;

-- ---------- H1: a budget account may only hang under a parent VISIBLE in this scope ----------
CREATE OR REPLACE FUNCTION oge.budget_account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pb uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.parent_id IS NOT NULL THEN
      SELECT brand_id INTO pb FROM oge.budget_accounts WHERE id = NEW.parent_id;   -- under the caller's RLS
      IF NOT FOUND THEN RAISE EXCEPTION 'parent budget account not visible in this scope' USING ERRCODE = 'insufficient_privilege'; END IF;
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
  -- H4: amounts move only inside a ledger operation (reserve/settle/release set app.ledger_op for their transaction).
  IF (NEW.reserved_minor <> OLD.reserved_minor OR NEW.settled_minor <> OLD.settled_minor) AND coalesce(current_setting('app.ledger_op', true), '') <> '1' THEN
    RAISE EXCEPTION 'budget amounts change only through the ledger' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

-- ---------- H4: tenant-only tables — brand sessions see only rows tied to visible parents; writes need a tenant session ----------
DROP POLICY p_scope ON oge.job_attempts;
CREATE POLICY p_scope ON oge.job_attempts USING (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR EXISTS (SELECT 1 FROM oge.jobs j WHERE j.id = job_id)))
  WITH CHECK (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR EXISTS (SELECT 1 FROM oge.jobs j WHERE j.id = job_id)));
DROP POLICY p_scope ON oge.budget_ledger;
CREATE POLICY p_scope ON oge.budget_ledger USING (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR EXISTS (SELECT 1 FROM oge.budget_reservations r WHERE r.id = reservation_id)))
  WITH CHECK (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR EXISTS (SELECT 1 FROM oge.budget_reservations r WHERE r.id = reservation_id)));
DROP POLICY p_scope ON oge.inbox;
CREATE POLICY p_scope ON oge.inbox USING (oge.scope_ok(tenant_id, NULL) AND oge.app_brand() IS NULL) WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.app_brand() IS NULL);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['policy_versions','actor_registry'] LOOP
    EXECUTE format('DROP POLICY p_scope ON oge.%I', t);
    EXECUTE format('CREATE POLICY p_read ON oge.%I FOR SELECT USING (oge.scope_ok(tenant_id, NULL))', t);
    EXECUTE format('CREATE POLICY p_insert ON oge.%I FOR INSERT WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session())', t);
    EXECUTE format('CREATE POLICY p_update ON oge.%I FOR UPDATE USING (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session()) WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session())', t);
  END LOOP;
END $$;
DROP POLICY p_scope ON oge.tenants;
CREATE POLICY p_read ON oge.tenants FOR SELECT USING (oge.scope_ok(id, NULL));
CREATE POLICY p_update ON oge.tenants FOR UPDATE USING (oge.scope_ok(id, NULL) AND oge.tenant_session()) WITH CHECK (oge.scope_ok(id, NULL) AND oge.tenant_session());
DROP POLICY p_scope ON oge.raw_records;
CREATE POLICY p_scope ON oge.raw_records USING (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR EXISTS (SELECT 1 FROM oge.actor_runs a WHERE a.id = actor_run_id)))
  WITH CHECK (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR EXISTS (SELECT 1 FROM oge.actor_runs a WHERE a.id = actor_run_id)));
DROP POLICY p_scope ON oge.research_segments;
CREATE POLICY p_scope ON oge.research_segments USING (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR EXISTS (SELECT 1 FROM oge.research_inventory i WHERE i.id = inventory_id)))
  WITH CHECK (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR EXISTS (SELECT 1 FROM oge.research_inventory i WHERE i.id = inventory_id)));
DROP POLICY p_scope ON oge.post_snapshots;
CREATE POLICY p_read ON oge.post_snapshots FOR SELECT USING (oge.scope_ok(tenant_id, NULL));
CREATE POLICY p_insert ON oge.post_snapshots FOR INSERT WITH CHECK (oge.scope_ok(tenant_id, NULL) AND (oge.app_brand() IS NULL OR (actor_run_id IS NOT NULL AND EXISTS (SELECT 1 FROM oge.actor_runs a WHERE a.id = actor_run_id))));
-- Stops: a brand session may raise brand/account/campaign/task stops (targets are scope-checked in code) but never a tenant
-- stop, and only a tenant session can clear a stop (kill switches are not removable from inside a brand).
DROP POLICY p_write ON oge.stops; DROP POLICY p_update ON oge.stops;
CREATE POLICY p_write ON oge.stops FOR INSERT WITH CHECK (tenant_id IS NOT NULL AND tenant_id = oge.app_tenant() AND (oge.app_brand() IS NULL OR level <> 'tenant'));
CREATE POLICY p_update ON oge.stops FOR UPDATE USING (tenant_id IS NOT NULL AND tenant_id = oge.app_tenant() AND oge.tenant_session());
-- Brands: identity and gate-relevant state are tenant decisions.
CREATE FUNCTION oge.brand_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id THEN RAISE EXCEPTION 'brand identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF oge.app_brand() IS NOT NULL AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.is_reference IS DISTINCT FROM OLD.is_reference OR NEW.slug <> OLD.slug) THEN
    RAISE EXCEPTION 'brand-scoped session cannot change brand status, reference flag or slug' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_brand_guard BEFORE UPDATE ON oge.brands FOR EACH ROW EXECUTE FUNCTION oge.brand_guard();

-- ---------- H2: rows an approval relies on cannot be changed after the fact ----------
-- permission_scopes: immutable except a one-way revoke. A changed scope is a NEW row → needs a new approval.
CREATE FUNCTION oge.scope_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'revoked_at') IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at') THEN RAISE EXCEPTION 'permission scope is immutable (create a new scope)' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN RAISE EXCEPTION 'scope revocation is permanent' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_scope_guard BEFORE UPDATE ON oge.permission_scopes FOR EACH ROW EXECUTE FUNCTION oge.scope_guard();
-- capability_registry: immutable except downgrades (status → BLOCKED, valid_until earlier). New facts = new revision row.
CREATE FUNCTION oge.capability_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'status' - 'valid_until') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'valid_until')
     OR (NEW.status <> OLD.status AND NEW.status <> 'BLOCKED') OR NEW.valid_until > OLD.valid_until THEN
    RAISE EXCEPTION 'capability rows only downgrade in place (insert a new revision for new facts)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_capability_guard BEFORE UPDATE ON oge.capability_registry FOR EACH ROW EXECUTE FUNCTION oge.capability_guard();
-- account_registry: identity immutable; epoch only increases; "connected/active" states require verified ownership.
CREATE FUNCTION oge.account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id <> OLD.tenant_id OR NEW.brand_id <> OLD.brand_id OR NEW.platform <> OLD.platform OR NEW.provider_subject_id <> OLD.provider_subject_id THEN
      RAISE EXCEPTION 'account identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF NEW.permission_epoch < OLD.permission_epoch THEN RAISE EXCEPTION 'permission epoch never decreases' USING ERRCODE = 'insufficient_privilege'; END IF;
  END IF;
  IF NEW.status IN ('OAUTH_CONNECTED','PROFILE_VERIFIED','READY_FOR_PILOT','ACTIVE') AND NEW.ownership_verified_at IS NULL THEN
    RAISE EXCEPTION 'account state % requires verified ownership', NEW.status USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_account_guard BEFORE INSERT OR UPDATE ON oge.account_registry FOR EACH ROW EXECUTE FUNCTION oge.account_guard();
