-- H4 remainder (DIRECTIVE-004 WP-1; ADR-026). 0036 made generation SUCCESS a Guardian act. Two links of the chain were still open:
--  1. a generation job could be planned without an approved creative brief (creative_brief_id NULL or pointing at a draft brief);
--  2. the published asset is usually an EDIT (origin 'edited') whose sources existed only as worker-written ledger JSON, so preflight
--     could not tell a provider-proven edit from a fabricated one.
-- (1) brief gate: a generation job is created only for an APPROVED (or produced) brief of the SAME tenant+brand; the brief and prompt
--     binding is immutable afterwards. Brief approval itself is an operator act or a signed Guardian decision (brief_guard), so the
--     app role cannot open this gate on its own.
-- (2) asset_lineage: insert-only edges derived → source, written in the same transaction as the edited asset. A derived asset must be
--     'edited'; it cannot be non-synthetic when any source is synthetic (disclosure cannot be laundered through an edit).
--     Preflight (engines/publishing-engine/preflight.ts) walks the edges to the leaves and requires a Guardian-SUCCEEDED generation
--     job of the same brand for every ai_generated leaf.
SET search_path = oge, public;

CREATE FUNCTION oge.generation_brief_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.creative_brief_id IS NULL OR NOT EXISTS (SELECT 1 FROM oge.creative_briefs b WHERE b.id = NEW.creative_brief_id
         AND b.tenant_id = NEW.tenant_id AND b.brand_id = NEW.brand_id AND b.status IN ('approved','produced')) THEN
      RAISE EXCEPTION 'generation requires an approved creative brief of this brand' USING ERRCODE = 'insufficient_privilege'; END IF;
  ELSIF NEW.creative_brief_id IS DISTINCT FROM OLD.creative_brief_id OR NEW.prompt_version_id IS DISTINCT FROM OLD.prompt_version_id THEN
    RAISE EXCEPTION 'generation brief/prompt binding is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_brief_gate BEFORE INSERT OR UPDATE ON oge.generation_jobs FOR EACH ROW EXECUTE FUNCTION oge.generation_brief_gate();

CREATE TABLE oge.asset_lineage (
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  derived_sha256 char(64) NOT NULL,
  source_sha256 char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, brand_id, derived_sha256, source_sha256),
  CHECK (derived_sha256 <> source_sha256),
  FOREIGN KEY (tenant_id, brand_id, derived_sha256) REFERENCES oge.media_assets(tenant_id, brand_id, sha256),
  FOREIGN KEY (tenant_id, brand_id, source_sha256) REFERENCES oge.media_assets(tenant_id, brand_id, sha256)
);
ALTER TABLE oge.asset_lineage ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.asset_lineage FORCE ROW LEVEL SECURITY;
CREATE POLICY p_read ON oge.asset_lineage FOR SELECT USING (oge.scope_strict(tenant_id, brand_id));
CREATE POLICY p_insert ON oge.asset_lineage FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id));
GRANT SELECT, INSERT ON oge.asset_lineage TO oge_app;          -- no UPDATE / DELETE: lineage is append-only evidence

CREATE FUNCTION oge.asset_lineage_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record; s record;
BEGIN
  SELECT origin, synthetic INTO d FROM oge.media_assets WHERE tenant_id = NEW.tenant_id AND brand_id = NEW.brand_id AND sha256 = NEW.derived_sha256;
  SELECT origin, synthetic INTO s FROM oge.media_assets WHERE tenant_id = NEW.tenant_id AND brand_id = NEW.brand_id AND sha256 = NEW.source_sha256;
  IF d.origin <> 'edited' THEN RAISE EXCEPTION 'only an edited asset has sources' USING ERRCODE = 'check_violation'; END IF;
  IF (s.synthetic OR s.origin = 'ai_generated') AND NOT d.synthetic THEN
    RAISE EXCEPTION 'an edit of synthetic material must itself be registered synthetic' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_lineage_guard BEFORE INSERT ON oge.asset_lineage FOR EACH ROW EXECUTE FUNCTION oge.asset_lineage_guard();
