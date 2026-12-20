DROP TRIGGER IF EXISTS t_provenance ON oge.media_assets; DROP FUNCTION IF EXISTS oge.media_provenance_guard();
ALTER TABLE oge.generation_jobs DROP CONSTRAINT IF EXISTS generation_actual_nonneg;
DROP TRIGGER IF EXISTS t_guard ON oge.disclosure_checks; DROP TRIGGER IF EXISTS t_guard ON oge.disclosure_routes; DROP FUNCTION IF EXISTS oge.disclosure_guard();
DROP POLICY IF EXISTS p_insert ON oge.brief_approvals;
CREATE POLICY p_insert ON oge.brief_approvals FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND (mode = 'auto' OR oge.tenant_session()));
-- oge.operator_session() is kept on down: the hardened guard bodies reference it
-- note: onboarding/generation guard functions keep their hardened bodies on down (re-run 0019/0021 bodies manually if needed)
DO $$ BEGIN EXECUTE replace(pg_get_functiondef('oge.brief_guard()'::regprocedure), 'oge.operator_session()', 'oge.tenant_session()'); END $$;
