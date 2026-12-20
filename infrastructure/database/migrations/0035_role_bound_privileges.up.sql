-- WP-1 (DIRECTIVE-004 item 2; security review 2026-11-30 H2, M1, M2).
-- H2: `tenant_session()` is GUC-only (app.tenant_id / app.brand_id). The app role can set its own GUCs, so the function is scoping,
--     never a privilege. Every act that must not be done by a production process is bound to a ROLE instead:
--       stops UPDATE (clearing a stop), tenants UPDATE, policy_versions INSERT/UPDATE, store_connections INSERT → operator_session().
--     operator_session() = tenant_session() AND membership of oge_operator: the role is the boundary, the GUC is only the scope.
--     Routine worker writes (prompt lab, fx, disclosure verifier, actor discovery/evaluation) keep tenant_session() as SCOPING;
--     the actor adoption/approval paths are already role/trigger-bound (0023 t_adoption, 0027 actor_decision_guard).
-- M1: create_tenant is a bootstrap act → no longer executable by oge_app (owner + operator only).
-- M2: post_owner_account returned another brand's account UUID (an id oracle inside the tenant). Replaced by
--     post_ownership(platform, ref, my_account) → 'mine' | 'other' | 'unknown'. VOLATILE (it writes a GUC); malformed manifests are
--     skipped (no cast error can break the lookup for the whole tenant).
SET search_path = oge, public;

-- ---- H2: role-bound privileged policies ----
DROP POLICY p_update ON oge.stops;
CREATE POLICY p_update ON oge.stops FOR UPDATE
  USING (tenant_id IS NOT NULL AND tenant_id = oge.app_tenant() AND oge.operator_session())
  WITH CHECK (tenant_id IS NOT NULL AND tenant_id = oge.app_tenant() AND oge.operator_session());

DROP POLICY p_update ON oge.tenants;
CREATE POLICY p_update ON oge.tenants FOR UPDATE
  USING (oge.scope_ok(id, NULL::uuid) AND oge.operator_session())
  WITH CHECK (oge.scope_ok(id, NULL::uuid) AND oge.operator_session());

DROP POLICY p_insert ON oge.policy_versions;
CREATE POLICY p_insert ON oge.policy_versions FOR INSERT WITH CHECK (oge.scope_ok(tenant_id, NULL::uuid) AND oge.operator_session());
DROP POLICY p_update ON oge.policy_versions;
CREATE POLICY p_update ON oge.policy_versions FOR UPDATE
  USING (oge.scope_ok(tenant_id, NULL::uuid) AND oge.operator_session())
  WITH CHECK (oge.scope_ok(tenant_id, NULL::uuid) AND oge.operator_session());

DROP POLICY p_scope ON oge.store_connections;
CREATE POLICY p_scope ON oge.store_connections
  USING (oge.scope_strict(tenant_id, brand_id))
  WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND oge.operator_session());

-- the operator role needs the table rights the policies now demand of it
GRANT SELECT, UPDATE ON oge.stops TO oge_operator;
GRANT SELECT, UPDATE ON oge.tenants TO oge_operator;
GRANT SELECT, INSERT, UPDATE ON oge.policy_versions TO oge_operator;
GRANT SELECT, INSERT ON oge.store_connections TO oge_operator;
REVOKE UPDATE ON oge.stops FROM oge_app;
REVOKE UPDATE ON oge.tenants FROM oge_app;
REVOKE INSERT, UPDATE ON oge.policy_versions FROM oge_app;
REVOKE INSERT ON oge.store_connections FROM oge_app;

-- ---- M1: tenant creation is a bootstrap act ----
REVOKE EXECUTE ON FUNCTION oge.create_tenant(text) FROM oge_app;
GRANT EXECUTE ON FUNCTION oge.create_tenant(text) TO oge_operator;

-- ---- M2: ownership answer without an id ----
CREATE FUNCTION oge.post_ownership(p_platform text, p_ref text, p_account uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = oge, pg_temp AS $$
DECLARE prev text := current_setting('app.brand_id', true); t uuid := oge.app_tenant(); r uuid;
BEGIN
  IF t IS NULL OR p_ref IS NULL OR p_account IS NULL OR length(p_ref) > 256 THEN RETURN 'unknown'; END IF;
  -- the account asked about must be the CALLER's: same tenant and, for a brand session, the session's brand. This check is explicit:
  -- inside a SECURITY DEFINER function RLS does not narrow the owner's view (a test proved brand A could ask on behalf of brand B).
  IF NOT EXISTS (SELECT 1 FROM oge.account_registry WHERE id = p_account AND tenant_id = t AND (oge.app_brand() IS NULL OR brand_id = oge.app_brand())) THEN RETURN 'unknown'; END IF;
  PERFORM set_config('app.brand_id', '', true);
  BEGIN
    SELECT a.id INTO r FROM oge.publications p
      JOIN oge.publication_manifests m ON m.id = p.manifest_id AND m.tenant_id = p.tenant_id
      JOIN oge.account_registry a ON a.tenant_id = p.tenant_id
        AND (m.canonical::jsonb->>'accountId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND a.id = (m.canonical::jsonb->>'accountId')::uuid
     WHERE p.tenant_id = t AND p.remote_id = p_ref AND a.platform = p_platform
       AND p.state IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED','ACKNOWLEDGED','QUARANTINED') LIMIT 1;
    IF r IS NULL THEN SELECT s.account_id INTO r FROM oge.community_poll_state s JOIN oge.account_registry a ON a.id = s.account_id
       WHERE s.tenant_id = t AND s.scope_ref = p_ref AND a.platform = p_platform LIMIT 1; END IF;
  EXCEPTION WHEN OTHERS THEN PERFORM set_config('app.brand_id', coalesce(prev, ''), true); RAISE; END;
  PERFORM set_config('app.brand_id', coalesce(prev, ''), true);
  RETURN CASE WHEN r IS NULL THEN 'unknown' WHEN r = p_account THEN 'mine' ELSE 'other' END;
END $$;
REVOKE ALL ON FUNCTION oge.post_ownership(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oge.post_ownership(text, text, uuid) TO oge_app;
REVOKE ALL ON FUNCTION oge.post_owner_account(text, text) FROM oge_app;   -- kept (not dropped: nothing is deleted), no longer callable by the app
