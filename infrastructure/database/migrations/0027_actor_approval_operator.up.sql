-- Re-audit 2026-11-28 (C1 residual): approving a paid / scope-expanding Apify Actor is an operator act → oge_operator ROLE,
-- not the app.brand_id session variable (0023 used tenant_session()). Discovery/evaluation writes stay with the worker.
SET search_path = oge, public;
DO $$ DECLARE def text; BEGIN
  def := pg_get_functiondef('oge.actor_decision_guard()'::regprocedure);
  IF position('IF NOT oge.tenant_session() THEN RAISE EXCEPTION ''approval is an operator' IN def) = 0 THEN RAISE EXCEPTION 'actor_decision_guard anchor not found'; END IF;
  EXECUTE replace(def, 'IF NOT oge.tenant_session() THEN RAISE EXCEPTION ''approval is an operator (tenant session) decision''', 'IF NOT oge.operator_session() THEN RAISE EXCEPTION ''approval is an operator decision (oge_operator role)''');
END $$;
