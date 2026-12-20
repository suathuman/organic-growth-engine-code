-- Extensions 002–004: Product Asset Factory, creative briefs (evidence-backed hypotheses), Prompt Learning Lab, orders + KPI base.
-- Same security model as everything else: tenant/brand RLS (scope_strict for brand rows), composite FKs, no DELETE for oge_app.
SET search_path = oge, public;
ALTER TABLE oge.media_assets ADD CONSTRAINT media_assets_tbi_key UNIQUE (tenant_id, brand_id, id);

-- ============ Product Asset Factory (Ext 002 §4) ============
CREATE TABLE oge.product_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  product_id uuid NOT NULL, product_revision int NOT NULL CHECK (product_revision > 0),
  media_asset_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('original_evidence','synthetic_derivative')),
  view text NOT NULL CHECK (view IN ('front','back','side','three_quarter','flatlay_front','flatlay_back','ghost_front','ghost_back',
    'macro_material','macro_stitching','macro_logo','macro_construction','on_model','lifestyle','demo','packaging','other')),
  derived_from uuid[] NOT NULL DEFAULT '{}',          -- product_assets this derivative was generated from
  generator text,                                      -- route/model id for synthetic derivatives
  prompt_version_id uuid,
  fidelity_verdict text NOT NULL DEFAULT 'unreviewed' CHECK (fidelity_verdict IN ('unreviewed','pass','fail')),
  fidelity_evidence_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, id),
  CHECK ((role = 'synthetic_derivative') = (cardinality(derived_from) > 0 AND generator IS NOT NULL)),
  CHECK ((fidelity_verdict = 'unreviewed') = (fidelity_evidence_id IS NULL)),
  FOREIGN KEY (tenant_id, brand_id, product_id) REFERENCES oge.products(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, media_asset_id) REFERENCES oge.media_assets(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, fidelity_evidence_id) REFERENCES oge.evidence_records(tenant_id, brand_id, id)
);
CREATE FUNCTION oge.product_asset_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ma record; ev record; n int;
BEGIN
  SELECT synthetic, origin INTO ma FROM oge.media_assets WHERE id = NEW.media_asset_id;
  IF NEW.role = 'original_evidence' AND (ma.synthetic OR ma.origin NOT IN ('owned_footage','licensed')) THEN
    RAISE EXCEPTION 'original product evidence must be real (owned/licensed, non-synthetic) media' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.role = 'synthetic_derivative' AND NOT ma.synthetic THEN
    RAISE EXCEPTION 'synthetic derivative must point at media flagged synthetic' USING ERRCODE = 'check_violation'; END IF;
  SELECT count(*) INTO n FROM unnest(NEW.derived_from) d(id) WHERE NOT EXISTS
    (SELECT 1 FROM oge.product_assets p WHERE p.id = d.id AND p.product_id = NEW.product_id AND p.brand_id = NEW.brand_id);
  IF n > 0 THEN RAISE EXCEPTION 'derived_from must reference assets of the same product' USING ERRCODE = 'foreign_key_violation'; END IF;
  IF NEW.fidelity_evidence_id IS NOT NULL THEN
    SELECT kind, verdict INTO ev FROM oge.evidence_records WHERE id = NEW.fidelity_evidence_id;
    IF ev.kind <> 'quality_independent' OR (NEW.fidelity_verdict = 'pass') <> (ev.verdict = 'PASS') THEN
      RAISE EXCEPTION 'fidelity verdict needs matching independent QA evidence' USING ERRCODE = 'check_violation'; END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.media_asset_id <> OLD.media_asset_id OR NEW.role <> OLD.role OR NEW.product_id <> OLD.product_id OR NEW.derived_from <> OLD.derived_from) THEN
    RAISE EXCEPTION 'product asset identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_product_asset_guard BEFORE INSERT OR UPDATE ON oge.product_assets FOR EACH ROW EXECUTE FUNCTION oge.product_asset_guard();
-- "Never treat generated product details as verified product facts": product-claim evidence cannot be about synthetic bytes.
CREATE FUNCTION oge.claim_evidence_not_synthetic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'product_claim' AND EXISTS (SELECT 1 FROM oge.media_assets m WHERE m.tenant_id = NEW.tenant_id AND m.sha256 = NEW.subject_ref AND m.synthetic) THEN
    RAISE EXCEPTION 'synthetic media cannot be evidence for a product claim' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_claim_evidence_not_synthetic BEFORE INSERT ON oge.evidence_records FOR EACH ROW EXECUTE FUNCTION oge.claim_evidence_not_synthetic();

-- ============ Creative briefs (Ext 004) ============
CREATE TABLE oge.creative_briefs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, product_id uuid NOT NULL,
  hypothesis text NOT NULL CHECK (length(btrim(hypothesis)) >= 20),
  evidence_refs jsonb NOT NULL CHECK (jsonb_typeof(evidence_refs) = 'array' AND jsonb_array_length(evidence_refs) >= 1),
  target_audience text NOT NULL CHECK (length(btrim(target_audience)) >= 5),
  product_relevance text NOT NULL CHECK (length(btrim(product_relevance)) >= 5),
  geo_markets text[] NOT NULL CHECK (cardinality(geo_markets) >= 1),
  hook_strategy text NOT NULL CHECK (length(btrim(hook_strategy)) >= 5),
  retention_strategy text NOT NULL CHECK (length(btrim(retention_strategy)) >= 5),
  conversion_objective text NOT NULL CHECK (length(btrim(conversion_objective)) >= 5),
  platforms text[] NOT NULL CHECK (cardinality(platforms) >= 1 AND platforms <@ ARRAY['instagram','tiktok','youtube','facebook']),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','produced','retired')),
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, product_id) REFERENCES oge.products(tenant_id, brand_id, id)
);
CREATE FUNCTION oge.brief_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER t_brief_guard BEFORE INSERT OR UPDATE ON oge.creative_briefs FOR EACH ROW EXECUTE FUNCTION oge.brief_guard();
ALTER TABLE oge.publications ADD COLUMN creative_brief_id uuid, ADD COLUMN prompt_version_id uuid,
  ADD CONSTRAINT publications_brief_tb_fk FOREIGN KEY (tenant_id, brand_id, creative_brief_id) REFERENCES oge.creative_briefs(tenant_id, brand_id, id);

-- ============ Prompt Learning Lab (Ext 002 §9) ============
CREATE TABLE oge.prompt_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  family text NOT NULL CHECK (family ~ '^[a-z0-9][a-z0-9_.-]{2,80}$'),
  version int NOT NULL CHECK (version > 0),
  parent_id uuid,
  task text NOT NULL CHECK (task IN ('image','image_to_video','text_to_video','multi_reference_edit','keyframe_animation','audio','defect_repair')),
  scene_spec jsonb NOT NULL, compiled jsonb NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('original','derived_from_research','user_supplied')),
  source_refs jsonb NOT NULL DEFAULT '[]', rights_note text NOT NULL,
  status text NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','benchmarking','canary','active','retired','rolled_back')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, family, version), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES oge.prompt_versions(tenant_id, id),
  CHECK (source_kind <> 'derived_from_research' OR jsonb_array_length(source_refs) >= 1)
);
CREATE UNIQUE INDEX prompt_versions_one_active ON oge.prompt_versions (tenant_id, family) WHERE status = 'active';
CREATE FUNCTION oge.prompt_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN RAISE EXCEPTION 'prompt versions are immutable (create a new version)' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NOT ((OLD.status, NEW.status) IN (('candidate','benchmarking'),('benchmarking','canary'),('benchmarking','retired'),('canary','active'),('canary','rolled_back'),
      ('active','retired'),('active','rolled_back'),('candidate','retired'))) THEN
    RAISE EXCEPTION 'illegal prompt status transition % → %', OLD.status, NEW.status USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_prompt_version_guard BEFORE UPDATE ON oge.prompt_versions FOR EACH ROW EXECUTE FUNCTION oge.prompt_version_guard();
CREATE TABLE oge.prompt_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid,
  prompt_version_id uuid NOT NULL, benchmark_spec_id text,
  kind text NOT NULL CHECK (kind IN ('benchmark','canary','production')),
  provider text NOT NULL, model_version text NOT NULL, settings jsonb NOT NULL DEFAULT '{}',
  reference_asset_ids uuid[] NOT NULL DEFAULT '{}',
  cost_minor bigint CHECK (cost_minor IS NULL OR cost_minor >= 0), currency char(3),
  output_sha256 char(64), success boolean NOT NULL, failure_category text,
  scores jsonb NOT NULL DEFAULT '{}', score_source text NOT NULL CHECK (score_source IN ('rule_synthetic','machine_metric','model_review','human_review')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (success OR failure_category IS NOT NULL), CHECK ((cost_minor IS NULL) = (currency IS NULL)),
  FOREIGN KEY (tenant_id, prompt_version_id) REFERENCES oge.prompt_versions(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);

-- ============ Orders (Ext 003 KPI base) ============
CREATE TABLE oge.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  store_ref text NOT NULL, external_order_id text NOT NULL,
  ordered_at timestamptz NOT NULL,
  financial_status text NOT NULL CHECK (financial_status IN ('pending','authorized','paid','partially_refunded','refunded','voided')),
  cancelled_at timestamptz,
  is_test boolean NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0 AND refunded_minor <= total_minor),
  cogs_minor bigint CHECK (cogs_minor IS NULL OR cogs_minor >= 0),
  shipping_cost_minor bigint CHECK (shipping_cost_minor IS NULL OR shipping_cost_minor >= 0),
  fees_minor bigint CHECK (fees_minor IS NULL OR fees_minor >= 0),
  attributed_publication_id uuid, attribution_model text,
  source_inbox_id bigint NOT NULL,                     -- every order comes from a verified webhook (no hand-entered orders)
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, store_ref, external_order_id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.orders FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE FUNCTION oge.order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM oge.inbox i WHERE i.id = NEW.source_inbox_id AND i.tenant_id = NEW.tenant_id AND i.status = 'ACCEPTED') THEN
    RAISE EXCEPTION 'order must originate from an accepted, verified inbox event' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.store_ref <> OLD.store_ref OR NEW.external_order_id <> OLD.external_order_id OR NEW.ordered_at <> OLD.ordered_at OR NEW.brand_id <> OLD.brand_id) THEN
    RAISE EXCEPTION 'order identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_order_guard BEFORE INSERT OR UPDATE ON oge.orders FOR EACH ROW EXECUTE FUNCTION oge.order_guard();

-- ============ RLS + grants ============
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['product_assets','creative_briefs','orders'] LOOP
    EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id))', t);
  END LOOP;
END $$;
ALTER TABLE oge.prompt_versions ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.prompt_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY p_read ON oge.prompt_versions FOR SELECT USING (oge.scope_ok(tenant_id, NULL));
CREATE POLICY p_insert ON oge.prompt_versions FOR INSERT WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session());
CREATE POLICY p_update ON oge.prompt_versions FOR UPDATE USING (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session());
ALTER TABLE oge.prompt_runs ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.prompt_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.prompt_runs USING (oge.scope_ok(tenant_id, brand_id) AND (oge.app_brand() IS NULL OR brand_id = oge.app_brand()))
  WITH CHECK (oge.scope_ok(tenant_id, brand_id) AND (oge.app_brand() IS NULL OR brand_id = oge.app_brand()));
GRANT SELECT, INSERT, UPDATE ON oge.product_assets, oge.creative_briefs, oge.orders, oge.prompt_versions TO oge_app;
GRANT SELECT, INSERT ON oge.prompt_runs TO oge_app;
