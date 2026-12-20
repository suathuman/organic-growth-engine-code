-- Five-brand simulation findings (docs/acceptance/e2e-simulation-2026-11-28.md):
--  gap 6: a brief could cite an experiment id that does not exist → experiment refs must exist for the same tenant + brand;
--  gap 1: Australia was not a registered market.
SET search_path = oge, public;
DO $$ DECLARE def text; anchor text := 'IF k = ''corpus_record'' AND'; BEGIN
  def := pg_get_functiondef('oge.brief_guard()'::regprocedure);
  IF position(anchor IN def) = 0 THEN RAISE EXCEPTION 'brief_guard anchor not found'; END IF;
  IF position('experiment % not found' IN def) > 0 THEN RETURN; END IF;
  EXECUTE replace(def, anchor, 'IF k = ''experiment'' AND NOT EXISTS (SELECT 1 FROM oge.experiments x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id AND x.brand_id = NEW.brand_id) THEN RAISE EXCEPTION ''experiment % not found for this brand'', r USING ERRCODE = ''foreign_key_violation''; END IF;
    ' || anchor);
END $$;
INSERT INTO oge.markets(id, name, locales, currency, timezones) VALUES ('AU', 'Australia', '{en-AU}', 'AUD', '{Australia/Sydney,Australia/Melbourne,Australia/Brisbane,Australia/Perth,Australia/Adelaide}') ON CONFLICT (id) DO NOTHING;
