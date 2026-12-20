-- Reverts 0035 to the 0034 state (policies, grants, function exposure). post_ownership is dropped (it holds no data).
SET search_path = oge, public;
REVOKE ALL ON FUNCTION oge.post_ownership(text, text, uuid) FROM oge_app;
DROP FUNCTION oge.post_ownership(text, text, uuid);
GRANT EXECUTE ON FUNCTION oge.post_owner_account(text, text) TO oge_app;

REVOKE EXECUTE ON FUNCTION oge.create_tenant(text) FROM oge_operator;
GRANT EXECUTE ON FUNCTION oge.create_tenant(text) TO oge_app;

GRANT UPDATE ON oge.stops TO oge_app;
GRANT UPDATE ON oge.tenants TO oge_app;
GRANT INSERT, UPDATE ON oge.policy_versions TO oge_app;
GRANT INSERT ON oge.store_connections TO oge_app;

DROP POLICY p_scope ON oge.store_connections;
CREATE POLICY p_scope ON oge.store_connections USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND oge.tenant_session());
DROP POLICY p_update ON oge.policy_versions;
CREATE POLICY p_update ON oge.policy_versions FOR UPDATE USING (oge.scope_ok(tenant_id, NULL::uuid) AND oge.tenant_session()) WITH CHECK (oge.scope_ok(tenant_id, NULL::uuid) AND oge.tenant_session());
DROP POLICY p_insert ON oge.policy_versions;
CREATE POLICY p_insert ON oge.policy_versions FOR INSERT WITH CHECK (oge.scope_ok(tenant_id, NULL::uuid) AND oge.tenant_session());
DROP POLICY p_update ON oge.tenants;
CREATE POLICY p_update ON oge.tenants FOR UPDATE USING (oge.scope_ok(id, NULL::uuid) AND oge.tenant_session()) WITH CHECK (oge.scope_ok(id, NULL::uuid) AND oge.tenant_session());
DROP POLICY p_update ON oge.stops;
CREATE POLICY p_update ON oge.stops FOR UPDATE USING ((tenant_id IS NOT NULL) AND (tenant_id = oge.app_tenant()) AND oge.tenant_session());
