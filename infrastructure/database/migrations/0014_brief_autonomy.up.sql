-- Directive 003 §3: staged, risk-based brief approval. Human approval stays (tenant/operator session); LOW-risk briefs inside an
-- explicit 'approve_brief' scope may be approved automatically by the Guardian with a signed decision bound to the brief content.
SET search_path = oge, public;
-- The digest includes the brief id: a review/decision is valid only for that one brief, never for an identical copy.
CREATE FUNCTION oge.brief_digest(b oge.creative_briefs) RETURNS char(64) LANGUAGE sql IMMUTABLE AS
$$ SELECT encode(sha256(convert_to(jsonb_build_array(b.id, b.tenant_id, b.brand_id, b.product_id, b.hypothesis, b.evidence_refs, b.target_audience, b.product_relevance,
     b.geo_markets, b.hook_strategy, b.retention_strategy, b.conversion_objective, b.platforms)::text, 'UTF8')), 'hex') $$;
CREATE TABLE oge.brief_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, brief_id uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('human','auto')),
  risk_class text NOT NULL CHECK (risk_class IN ('low','medium','high')),
  content_digest char(64) NOT NULL, checks jsonb NOT NULL DEFAULT '{}', decided_by text NOT NULL,
  signature char(64),                                     -- Guardian HMAC for mode=auto (verified again by the publish gate)
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (mode = 'human' OR (signature IS NOT NULL AND risk_class = 'low')),
  FOREIGN KEY (tenant_id, brand_id, brief_id) REFERENCES oge.creative_briefs(tenant_id, brand_id, id)
);
ALTER TABLE oge.brief_approvals ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.brief_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY p_read ON oge.brief_approvals FOR SELECT USING (oge.scope_strict(tenant_id, brand_id));
CREATE POLICY p_insert ON oge.brief_approvals FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND (mode = 'auto' OR oge.tenant_session()));
GRANT SELECT, INSERT ON oge.brief_approvals TO oge_app;
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.brief_approvals FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();
-- brief_guard: approval needs EITHER a tenant (operator) session OR a matching signed low-risk auto decision for this exact content.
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
-- scopes may now grant brief approval
ALTER TABLE oge.permission_scopes DROP CONSTRAINT IF EXISTS permission_scopes_operation_check;
