-- Acceptance G9: `production_tick` used to re-scan EVERY approved/produced brief of the last 30 days (>= 8 queries each) on every tick.
-- This side table (NOT a column on creative_briefs: oge.brief_digest(b) hashes the row, approvals bind to it) is the tick's work list:
--   * a trigger registers a brief when it becomes approved/produced and settles the row when it leaves those states;
--   * the tick picks at most N rows per brand through a partial index (never-examined first, then least recently examined = fair cursor)
--     and marks a brief `settled` once every passing asset has a released publication on every active target account;
--   * rows older than the 30-day window are settled by one index-driven UPDATE.
SET search_path = oge, public;
CREATE TABLE oge.production_cursor (
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, brief_id uuid NOT NULL,
  created_at timestamptz NOT NULL,                 -- the brief's created_at (30-day window)
  examined_at timestamptz,                         -- NULL = never examined: first in line
  settled boolean NOT NULL DEFAULT false, settled_reason text CHECK (settled_reason IS NULL OR settled_reason IN ('released','expired','status')),
  CHECK (settled = (settled_reason IS NOT NULL)),
  PRIMARY KEY (tenant_id, brief_id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE INDEX production_cursor_pick ON oge.production_cursor (brand_id, examined_at NULLS FIRST, created_at, brief_id) WHERE NOT settled;
CREATE INDEX production_cursor_expiry ON oge.production_cursor (created_at) WHERE NOT settled;
ALTER TABLE oge.production_cursor ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.production_cursor FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.production_cursor USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));
GRANT SELECT, INSERT, UPDATE ON oge.production_cursor TO oge_app;

CREATE FUNCTION oge.production_cursor_sync() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = oge, pg_temp AS $$
BEGIN
  IF NEW.status IN ('approved','produced') THEN
    INSERT INTO oge.production_cursor(tenant_id, brand_id, brief_id, created_at) VALUES (NEW.tenant_id, NEW.brand_id, NEW.id, NEW.created_at) ON CONFLICT (tenant_id, brief_id) DO NOTHING;
  ELSE
    UPDATE oge.production_cursor SET settled = true, settled_reason = 'status' WHERE tenant_id = NEW.tenant_id AND brief_id = NEW.id AND NOT settled;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION oge.production_cursor_sync() FROM PUBLIC;
CREATE TRIGGER t_production_cursor AFTER INSERT OR UPDATE OF status ON oge.creative_briefs FOR EACH ROW EXECUTE FUNCTION oge.production_cursor_sync();

-- backfill (the migration role bypasses nothing: this runs as the owner with FORCE RLS off for DDL-time statements via SECURITY DEFINER-less INSERT; tenant GUCs are not set, so do it per tenant)
DO $$ DECLARE t uuid; BEGIN
  FOR t IN SELECT id FROM oge.tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true); PERFORM set_config('app.brand_id', '', true);
    INSERT INTO oge.production_cursor(tenant_id, brand_id, brief_id, created_at, settled, settled_reason)
      SELECT b.tenant_id, b.brand_id, b.id, b.created_at, b.created_at < now() - interval '30 days', CASE WHEN b.created_at < now() - interval '30 days' THEN 'expired' END
        FROM oge.creative_briefs b WHERE b.tenant_id = t AND b.status IN ('approved','produced') ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
