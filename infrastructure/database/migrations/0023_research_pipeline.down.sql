SET search_path = oge, public;
-- restore the 0014 brief_guard (without 'research_insight')
CREATE OR REPLACE FUNCTION oge.brief_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e jsonb; bad int; k text; r text;
BEGIN
  FOR e IN SELECT * FROM jsonb_array_elements(NEW.evidence_refs) LOOP
    IF jsonb_typeof(e) <> 'object' OR NOT (e ? 'kind') OR NOT (e ? 'ref') OR NOT (e->>'kind' IN ('research_inventory','post_snapshot','experiment','corpus_record','evidence_record','prompt_run'))
       OR length(coalesce(e->>'ref','')) = 0 THEN RAISE EXCEPTION 'evidence_refs entries need {kind, ref} with a known kind' USING ERRCODE = 'check_violation'; END IF;
    k := e->>'kind'; r := e->>'ref';
    IF k = 'evidence_record' AND NOT EXISTS (SELECT 1 FROM oge.evidence_records x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id AND (x.brand_id IS NULL OR x.brand_id = NEW.brand_id)) THEN RAISE EXCEPTION 'evidence_record % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'prompt_run' AND NOT EXISTS (SELECT 1 FROM oge.prompt_runs x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'prompt_run % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'research_inventory' AND NOT EXISTS (SELECT 1 FROM oge.research_inventory x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'research_inventory % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'post_snapshot' AND NOT EXISTS (SELECT 1 FROM oge.post_snapshots x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'post_snapshot % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'corpus_record' AND r !~ '^[a-z0-9-]+#[0-9]+$' THEN RAISE EXCEPTION 'corpus_record ref must be <corpus>#<message id>' USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
  SELECT count(*) INTO bad FROM unnest(NEW.geo_markets) g WHERE NOT EXISTS (SELECT 1 FROM oge.markets m WHERE m.id = g);
  IF bad > 0 THEN RAISE EXCEPTION 'unknown market in geo_markets' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'INSERT' AND NEW.status <> 'draft' AND NOT oge.tenant_session() THEN
    RAISE EXCEPTION 'briefs start as draft (approval is an operator or Guardian decision)' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NOT ((OLD.status, NEW.status) IN (('draft','draft'),('draft','approved'),('draft','retired'),('approved','approved'),('approved','produced'),('approved','retired'),('produced','produced'),('produced','retired'),('retired','retired'))) THEN
      RAISE EXCEPTION 'illegal brief status transition % → %', OLD.status, NEW.status USING ERRCODE = 'check_violation'; END IF;
    IF NEW.status = 'approved' AND OLD.status = 'draft' AND NOT oge.tenant_session()
       AND NOT EXISTS (SELECT 1 FROM oge.brief_approvals a WHERE a.brief_id = NEW.id AND a.mode = 'auto' AND a.risk_class = 'low' AND a.content_digest = oge.brief_digest(NEW)) THEN
      RAISE EXCEPTION 'brief approval requires an operator session or a signed low-risk Guardian decision for this exact content' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF OLD.status <> 'draft' AND (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
      RAISE EXCEPTION 'approved brief content is immutable (create a new brief)' USING ERRCODE = 'insufficient_privilege'; END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TABLE IF EXISTS oge.research_insights, oge.trend_signals, oge.research_comments, oge.research_jobs, oge.research_targets,
  oge.actor_decisions, oge.actor_evaluations, oge.actor_candidates CASCADE;
DROP FUNCTION IF EXISTS oge.research_insight_guard();
DROP TRIGGER IF EXISTS t_adoption ON oge.actor_registry;
DROP FUNCTION IF EXISTS oge.actor_registry_adoption_guard();
DROP FUNCTION IF EXISTS oge.actor_decision_guard();
DROP INDEX IF EXISTS oge.actor_runs_cache; DROP INDEX IF EXISTS oge.actor_runs_one_per_research_job;
ALTER TABLE oge.actor_runs DROP COLUMN build, DROP COLUMN remote_status, DROP COLUMN cache_key, DROP COLUMN cache_expires_at, DROP COLUMN usage_usd, DROP COLUMN usage_ref,
  DROP COLUMN error_class, DROP COLUMN dataset_total, DROP COLUMN started_at, DROP COLUMN finished_at, DROP COLUMN research_job_id, DROP COLUMN purpose, DROP COLUMN settle_state;
ALTER TABLE oge.raw_records DROP COLUMN build, DROP COLUMN dataset_item_index, DROP COLUMN fetched_at;
