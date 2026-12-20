-- Second-review tightening (2026-11-28): briefs are approved once, by a tenant (operator) session, with resolvable evidence.
SET search_path = oge, public;
CREATE OR REPLACE FUNCTION oge.brief_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e jsonb; bad int; k text; r text;
BEGIN
  FOR e IN SELECT * FROM jsonb_array_elements(NEW.evidence_refs) LOOP
    IF jsonb_typeof(e) <> 'object' OR NOT (e ? 'kind') OR NOT (e ? 'ref') OR NOT (e->>'kind' IN ('research_inventory','post_snapshot','experiment','corpus_record','evidence_record','prompt_run'))
       OR length(coalesce(e->>'ref','')) = 0 THEN RAISE EXCEPTION 'evidence_refs entries need {kind, ref} with a known kind' USING ERRCODE = 'check_violation'; END IF;
    k := e->>'kind'; r := e->>'ref';
    -- DB-backed kinds must resolve to a visible row of this tenant; free-form kinds must follow their reference format.
    IF k = 'evidence_record' AND NOT EXISTS (SELECT 1 FROM oge.evidence_records x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id AND (x.brand_id IS NULL OR x.brand_id = NEW.brand_id)) THEN RAISE EXCEPTION 'evidence_record % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'prompt_run' AND NOT EXISTS (SELECT 1 FROM oge.prompt_runs x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'prompt_run % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'research_inventory' AND NOT EXISTS (SELECT 1 FROM oge.research_inventory x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'research_inventory % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'post_snapshot' AND NOT EXISTS (SELECT 1 FROM oge.post_snapshots x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'post_snapshot % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'corpus_record' AND r !~ '^[a-z0-9-]+#[0-9]+$' THEN RAISE EXCEPTION 'corpus_record ref must be <corpus>#<message id>' USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
  SELECT count(*) INTO bad FROM unnest(NEW.geo_markets) g WHERE NOT EXISTS (SELECT 1 FROM oge.markets m WHERE m.id = g);
  IF bad > 0 THEN RAISE EXCEPTION 'unknown market in geo_markets' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'INSERT' AND NEW.status <> 'draft' AND NOT oge.tenant_session() THEN
    RAISE EXCEPTION 'briefs start as draft (approval is an operator decision)' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NOT ((OLD.status, NEW.status) IN (('draft','draft'),('draft','approved'),('draft','retired'),('approved','approved'),('approved','produced'),('approved','retired'),('produced','produced'),('produced','retired'),('retired','retired'))) THEN
      RAISE EXCEPTION 'illegal brief status transition % → %', OLD.status, NEW.status USING ERRCODE = 'check_violation'; END IF;
    IF NEW.status = 'approved' AND OLD.status = 'draft' AND NOT oge.tenant_session() THEN
      RAISE EXCEPTION 'brief approval requires a tenant (operator) session' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF OLD.status <> 'draft' AND (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
      RAISE EXCEPTION 'approved brief content is immutable (create a new brief)' USING ERRCODE = 'insufficient_privilege'; END IF;
  END IF;
  RETURN NEW;
END $$;
