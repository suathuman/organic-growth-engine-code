-- WP-1 / H4 (security review 2026-11-28; ADR-022 follow-up): a production process (oge_app) could walk a generation job to SUCCEEDED
-- with fabricated outputs and cost. Completion is now a Guardian act: only the oge_guardian role may move a job INTO 'SUCCEEDED'
-- (and therefore write outputs / the success cost). The Guardian does that only after reading the job's remote status from the
-- provider with ITS OWN credentials, downloading the outputs itself and matching their sha256 + size to the assets the worker
-- ingested (guardian/signer/service.ts completeGeneration). Everything else in the state graph (0025) is unchanged.
SET search_path = oge, public;
DO $$ DECLARE def text; anchor text := 'NEW.updated_at := now(); RETURN NEW;'; BEGIN
  def := pg_get_functiondef('oge.generation_guard()'::regprocedure);
  IF position(anchor IN def) = 0 THEN RAISE EXCEPTION 'generation_guard anchor not found'; END IF;
  IF position('guardian_session' IN def) > 0 THEN RAISE EXCEPTION 'generation_guard already patched'; END IF;
  EXECUTE replace(def, anchor,
    'IF NEW.status = ''SUCCEEDED'' AND OLD.status <> ''SUCCEEDED'' AND NOT oge.guardian_session() THEN RAISE EXCEPTION ''generation success is recorded only by the Guardian (oge_guardian role) after provider readback'' USING ERRCODE = ''insufficient_privilege''; END IF;
  ' || anchor);
END $$;
GRANT SELECT, UPDATE ON oge.generation_jobs TO oge_guardian;
