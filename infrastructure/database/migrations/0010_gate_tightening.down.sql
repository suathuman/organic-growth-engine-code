SET search_path = oge, public;
CREATE OR REPLACE FUNCTION oge.brief_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e jsonb; bad int;
BEGIN
  FOR e IN SELECT * FROM jsonb_array_elements(NEW.evidence_refs) LOOP
    IF jsonb_typeof(e) <> 'object' OR NOT (e ? 'kind') OR NOT (e ? 'ref') OR NOT (e->>'kind' IN ('research_inventory','post_snapshot','experiment','corpus_record','evidence_record','prompt_run'))
       OR length(coalesce(e->>'ref','')) = 0 THEN RAISE EXCEPTION 'evidence_refs entries need {kind, ref} with a known kind' USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
  SELECT count(*) INTO bad FROM unnest(NEW.geo_markets) g WHERE NOT EXISTS (SELECT 1 FROM oge.markets m WHERE m.id = g);
  IF bad > 0 THEN RAISE EXCEPTION 'unknown market in geo_markets' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('approved','produced') AND (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
    RAISE EXCEPTION 'approved brief content is immutable (create a new brief)' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
