-- Reverts 0036: removes the Guardian-only completion check (restores the 0025 function body) and the Guardian's generation grants.
SET search_path = oge, public;
DO $$ DECLARE def text; patch text := 'IF NEW.status = ''SUCCEEDED'' AND OLD.status <> ''SUCCEEDED'' AND NOT oge.guardian_session() THEN RAISE EXCEPTION ''generation success is recorded only by the Guardian (oge_guardian role) after provider readback'' USING ERRCODE = ''insufficient_privilege''; END IF;
  '; BEGIN
  def := pg_get_functiondef('oge.generation_guard()'::regprocedure);
  IF position(patch IN def) = 0 THEN RAISE EXCEPTION 'generation_guard patch not found'; END IF;
  EXECUTE replace(def, patch, '');
END $$;
REVOKE SELECT, UPDATE ON oge.generation_jobs FROM oge_guardian;
