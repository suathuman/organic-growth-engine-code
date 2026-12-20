SET search_path = oge, public;
DROP TRIGGER t_account_guard ON oge.account_registry; DROP FUNCTION oge.account_guard();
DROP TRIGGER t_capability_guard ON oge.capability_registry; DROP FUNCTION oge.capability_guard();
DROP TRIGGER t_scope_guard ON oge.permission_scopes; DROP FUNCTION oge.scope_guard();
DROP TRIGGER t_brand_guard ON oge.brands; DROP FUNCTION oge.brand_guard();
DROP POLICY p_write ON oge.stops; DROP POLICY p_update ON oge.stops;
CREATE POLICY p_write ON oge.stops FOR INSERT WITH CHECK (tenant_id IS NOT NULL AND tenant_id = oge.app_tenant());
CREATE POLICY p_update ON oge.stops FOR UPDATE USING (tenant_id IS NOT NULL AND tenant_id = oge.app_tenant());
DROP POLICY p_read ON oge.post_snapshots; DROP POLICY p_insert ON oge.post_snapshots;
DROP POLICY p_read ON oge.tenants; DROP POLICY p_update ON oge.tenants;
CREATE POLICY p_scope ON oge.tenants USING (oge.scope_ok(id, NULL)) WITH CHECK (oge.scope_ok(id, NULL));
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['policy_versions','actor_registry'] LOOP
    EXECUTE format('DROP POLICY p_read ON oge.%I', t); EXECUTE format('DROP POLICY p_insert ON oge.%I', t); EXECUTE format('DROP POLICY p_update ON oge.%I', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['job_attempts','budget_ledger','inbox','raw_records','research_segments'] LOOP
    EXECUTE format('DROP POLICY p_scope ON oge.%I', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['policy_versions','actor_registry','job_attempts','budget_ledger','inbox','raw_records','research_segments','post_snapshots'] LOOP
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_ok(tenant_id, NULL)) WITH CHECK (oge.scope_ok(tenant_id, NULL))', t);
  END LOOP;
END $$;
-- restore 0004's budget guard body (without the visibility + ledger_op checks)
CREATE OR REPLACE FUNCTION oge.budget_account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
DROP FUNCTION oge.tenant_session();
