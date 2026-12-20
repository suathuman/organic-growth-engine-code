-- Research pipeline (Extension 004 / capability audit §6, §7): run provenance + cost, Actor candidate registry with evaluation and
-- operator-gated adoption, research targets/jobs (planner output with rationale), comment intelligence, trend signals and
-- evidence-linked research insights that creative briefs can cite (evidence kind 'research_insight').
-- Invariants: every table carries tenant_id (+ brand_id where brand-owned), ENABLE+FORCE RLS, tenant-composite FKs, no DELETE for oge_app.
-- Paid / scope-expanding Actors can only become ADOPTED through an APPROVED operator decision — enforced by trigger, not by app code.
SET search_path = oge, public;

-- ---------- provenance + cost on existing run/raw tables (nullable: old rows and old callers stay valid) ----------
ALTER TABLE oge.raw_records ADD COLUMN build text, ADD COLUMN dataset_item_index int CHECK (dataset_item_index IS NULL OR dataset_item_index >= 0), ADD COLUMN fetched_at timestamptz;
ALTER TABLE oge.actor_runs
  ADD COLUMN build text, ADD COLUMN remote_status text, ADD COLUMN cache_key char(64), ADD COLUMN cache_expires_at timestamptz,
  ADD COLUMN usage_usd numeric(14,6) CHECK (usage_usd IS NULL OR usage_usd >= 0), ADD COLUMN usage_ref text, ADD COLUMN error_class text,
  ADD COLUMN dataset_total int, ADD COLUMN started_at timestamptz, ADD COLUMN finished_at timestamptz, ADD COLUMN research_job_id uuid,
  ADD COLUMN purpose text NOT NULL DEFAULT 'research' CHECK (purpose IN ('research','evaluation')),
  ADD COLUMN settle_state text CHECK (settle_state IS NULL OR settle_state IN ('SETTLED','RELEASED','HELD','OVERAGE'));
CREATE UNIQUE INDEX actor_runs_one_per_research_job ON oge.actor_runs(tenant_id, research_job_id) WHERE research_job_id IS NOT NULL;
CREATE INDEX actor_runs_cache ON oge.actor_runs(tenant_id, brand_id, cache_key) WHERE cache_key IS NOT NULL;

-- ---------- Actor candidates / evaluations / decisions ----------
CREATE TABLE oge.actor_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL,
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  title text, store_pricing_model text NOT NULL, price_per_unit_usd numeric(12,6) CHECK (price_per_unit_usd IS NULL OR price_per_unit_usd >= 0), unit_name text,
  mapped_pricing_model text NOT NULL CHECK (mapped_pricing_model IN ('PAY_PER_EVENT','PAY_PER_RESULT','FLAT','COMPUTE','unknown')),
  stats jsonb NOT NULL DEFAULT '{}', input_schema jsonb, input_schema_build_id text, latest_build_id text, input_flags jsonb NOT NULL DEFAULT '{}',
  platforms text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'DISCOVERED' CHECK (status IN ('DISCOVERED','EVALUATING','EVALUATED','ADOPTED','REJECTED','NEEDS_APPROVAL','DEGRADED')),
  discovered_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, actor_id), UNIQUE (tenant_id, id)
);
CREATE TABLE oge.actor_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, candidate_id uuid NOT NULL, registry_id uuid,
  build text NOT NULL, actor_run_id uuid, sample jsonb NOT NULL, metrics jsonb NOT NULL, passed boolean NOT NULL, failures text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, candidate_id) REFERENCES oge.actor_candidates(tenant_id, id),
  FOREIGN KEY (tenant_id, registry_id) REFERENCES oge.actor_registry(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_run_id) REFERENCES oge.actor_runs(tenant_id, id)
);
CREATE TABLE oge.actor_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, candidate_id uuid NOT NULL, evaluation_id uuid NOT NULL, registry_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('adopt','reject','needs_approval')),
  paid boolean NOT NULL, scope_expanding boolean NOT NULL, reasons jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array' AND jsonb_array_length(reasons) >= 1),
  status text NOT NULL DEFAULT 'DECIDED' CHECK (status IN ('DECIDED','APPROVED','DENIED')),
  decided_by text NOT NULL, approved_by text, approved_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'APPROVED') = (approved_by IS NOT NULL AND approved_at IS NOT NULL) OR status = 'DENIED'),
  FOREIGN KEY (tenant_id, candidate_id) REFERENCES oge.actor_candidates(tenant_id, id),
  FOREIGN KEY (tenant_id, evaluation_id) REFERENCES oge.actor_evaluations(tenant_id, id),
  FOREIGN KEY (tenant_id, registry_id) REFERENCES oge.actor_registry(tenant_id, id)
);
CREATE FUNCTION oge.actor_decision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pm text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT store_pricing_model INTO pm FROM oge.actor_candidates WHERE tenant_id = NEW.tenant_id AND id = NEW.candidate_id;
    IF NEW.outcome = 'adopt' AND (NEW.paid OR NEW.scope_expanding OR pm IS DISTINCT FROM 'FREE') THEN
      RAISE EXCEPTION 'paid or scope-expanding Actors cannot be adopted without operator approval' USING ERRCODE = 'check_violation'; END IF;
    IF NEW.status <> 'DECIDED' THEN RAISE EXCEPTION 'decisions start as DECIDED' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'approved_by' - 'approved_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'approved_by' - 'approved_at') THEN
    RAISE EXCEPTION 'decision content is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.status <> OLD.status THEN
    IF OLD.status <> 'DECIDED' OR OLD.outcome <> 'needs_approval' THEN RAISE EXCEPTION 'only a pending needs_approval decision can be approved/denied' USING ERRCODE = 'check_violation'; END IF;
    IF NOT oge.tenant_session() THEN RAISE EXCEPTION 'approval is an operator (tenant session) decision' USING ERRCODE = 'insufficient_privilege'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.actor_decisions FOR EACH ROW EXECUTE FUNCTION oge.actor_decision_guard();
-- A registry row becomes ADOPTED only with a matching auto-adopt (free, in-scope) decision or an operator-APPROVED one.
CREATE FUNCTION oge.actor_registry_adoption_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'ADOPTED' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'ADOPTED') THEN
    IF NOT EXISTS (SELECT 1 FROM oge.actor_decisions d WHERE d.tenant_id = NEW.tenant_id AND d.registry_id = NEW.id AND
        ((d.outcome = 'adopt' AND NOT d.paid AND NOT d.scope_expanding) OR (d.outcome = 'needs_approval' AND d.status = 'APPROVED' AND d.approved_by IS NOT NULL))) THEN
      RAISE EXCEPTION 'actor adoption requires an adopt decision (free, in scope) or an operator-approved decision' USING ERRCODE = 'insufficient_privilege'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_adoption BEFORE INSERT OR UPDATE ON oge.actor_registry FOR EACH ROW EXECUTE FUNCTION oge.actor_registry_adoption_guard();
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.actor_evaluations FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.actor_candidates FOR EACH ROW EXECUTE FUNCTION oge.touch();

-- ---------- research targets (seeds + discovered) and planned research jobs ----------
CREATE TABLE oge.research_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('instagram','tiktok','youtube','facebook')),
  kind text NOT NULL CHECK (kind IN ('account','hashtag','keyword','sound')),
  canonical_ref text NOT NULL CHECK (canonical_ref = lower(canonical_ref) AND length(canonical_ref) BETWEEN 1 AND 200),
  origin text NOT NULL DEFAULT 'seed' CHECK (origin IN ('seed','discovered_related','discovered_hashtag')),
  origin_ref text, market_id text REFERENCES oge.markets(id),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CANDIDATE','PAUSED','DROPPED')),
  score numeric(10,4) NOT NULL DEFAULT 0, last_researched_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, platform, kind, canonical_ref), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.research_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, brand_id uuid NOT NULL, target_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('profile_posts','hashtag_posts','post_comments','sound_posts')),
  platform text NOT NULL, canonical_ref text NOT NULL, actor_registry_id uuid NOT NULL,
  dedup_key char(64) NOT NULL, priority numeric(10,4) NOT NULL, rationale text NOT NULL CHECK (length(btrim(rationale)) >= 20), factors jsonb NOT NULL DEFAULT '{}',
  input jsonb NOT NULL, limits jsonb NOT NULL, market_id text REFERENCES oge.markets(id),
  state text NOT NULL DEFAULT 'PLANNED' CHECK (state IN ('PLANNED','RUNNING','FETCHED','ANALYZED','FAILED','SKIPPED')),
  queue_job_id uuid, actor_run_id uuid, error text, planned_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, target_id) REFERENCES oge.research_targets(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_registry_id) REFERENCES oge.actor_registry(tenant_id, id)
);
-- dedup by canonical external id: one in-flight job per (brand, actor, kind, platform, canonical ref)
CREATE UNIQUE INDEX research_jobs_inflight ON oge.research_jobs(tenant_id, brand_id, dedup_key) WHERE state IN ('PLANNED','RUNNING','FETCHED');
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.research_jobs FOR EACH ROW EXECUTE FUNCTION oge.touch();

-- ---------- collected comments, trend signals ----------
CREATE TABLE oge.research_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL, comment_external_id text NOT NULL, post_external_id text, text text NOT NULL CHECK (length(text) <= 8000),
  author_ref char(64), like_count bigint CHECK (like_count IS NULL OR like_count >= 0), reply_count bigint CHECK (reply_count IS NULL OR reply_count >= 0),
  posted_at timestamptz, country char(2), actor_run_id uuid NOT NULL, dataset_item_index int, fetched_at timestamptz NOT NULL,
  intents text[], classifier_version text, classified_at timestamptz,
  UNIQUE (tenant_id, brand_id, platform, comment_external_id), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_run_id) REFERENCES oge.actor_runs(tenant_id, id)
);
CREATE TABLE oge.trend_signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL, kind text NOT NULL CHECK (kind IN ('outlier','underperformer','velocity','sound_velocity','geo_split','competitor_candidate')),
  subject_ref text NOT NULL, metric_definition text NOT NULL, value numeric, detail jsonb NOT NULL DEFAULT '{}',
  observed_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, actor_run_id uuid, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > observed_at),
  UNIQUE (tenant_id, brand_id, kind, platform, subject_ref, metric_definition, observed_at), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_run_id) REFERENCES oge.actor_runs(tenant_id, id)
);

-- ---------- evidence-linked insights (citable by creative briefs) ----------
CREATE TABLE oge.research_insights (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  pattern_key text NOT NULL CHECK (length(pattern_key) BETWEEN 3 AND 200),
  category text NOT NULL CHECK (category IN ('outlier_mechanism','content_comparison','comment_demand','sound_trend','geo','competitor')),
  pattern text NOT NULL CHECK (length(btrim(pattern)) >= 20),
  evidence_refs jsonb NOT NULL CHECK (jsonb_typeof(evidence_refs) = 'array' AND jsonb_array_length(evidence_refs) >= 1),
  counter_examples jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(counter_examples) = 'array'),
  confidence numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','superseded','retracted')),
  expires_at timestamptz NOT NULL, superseded_by uuid, source_run_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, source_run_id) REFERENCES oge.actor_runs(tenant_id, id)
);
-- one ACTIVE insight per (brand, pattern_key); a newer one supersedes the old row
CREATE UNIQUE INDEX research_insights_active ON oge.research_insights(tenant_id, brand_id, pattern_key) WHERE status = 'active';
CREATE FUNCTION oge.research_insight_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e jsonb; k text; r text; ok boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR e IN SELECT * FROM jsonb_array_elements(NEW.evidence_refs) LOOP
      IF jsonb_typeof(e) <> 'object' OR NOT (e ? 'kind') OR NOT (e ? 'ref') THEN RAISE EXCEPTION 'insight evidence needs {kind, ref}' USING ERRCODE = 'check_violation'; END IF;
      k := e->>'kind'; r := e->>'ref';
      IF r !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'insight evidence ref must be a uuid' USING ERRCODE = 'check_violation'; END IF;
      -- every supporting record must belong to THIS brand's own research (brand isolation of evidence)
      IF k = 'research_inventory' THEN ok := EXISTS (SELECT 1 FROM oge.research_inventory x WHERE x.id = r::uuid AND x.tenant_id = NEW.tenant_id AND x.brand_id = NEW.brand_id);
      ELSIF k = 'research_comment' THEN ok := EXISTS (SELECT 1 FROM oge.research_comments x WHERE x.id = r::uuid AND x.tenant_id = NEW.tenant_id AND x.brand_id = NEW.brand_id);
      ELSIF k = 'trend_signal' THEN ok := EXISTS (SELECT 1 FROM oge.trend_signals x WHERE x.id = r::uuid AND x.tenant_id = NEW.tenant_id AND x.brand_id = NEW.brand_id);
      ELSE RAISE EXCEPTION 'unknown insight evidence kind %', k USING ERRCODE = 'check_violation'; END IF;
      IF NOT ok THEN RAISE EXCEPTION 'insight evidence % % not found for this brand', k, r USING ERRCODE = 'foreign_key_violation'; END IF;
    END LOOP;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'superseded_by' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'superseded_by' - 'updated_at') THEN
    RAISE EXCEPTION 'insight content is immutable (supersede with a new insight)' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.status <> OLD.status AND OLD.status <> 'active' THEN RAISE EXCEPTION 'insight status is final once not active' USING ERRCODE = 'check_violation'; END IF;
  NEW.updated_at := now(); RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.research_insights FOR EACH ROW EXECUTE FUNCTION oge.research_insight_guard();

-- ---------- briefs may cite insights ----------
CREATE OR REPLACE FUNCTION oge.brief_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e jsonb; bad int; k text; r text;
BEGIN
  FOR e IN SELECT * FROM jsonb_array_elements(NEW.evidence_refs) LOOP
    IF jsonb_typeof(e) <> 'object' OR NOT (e ? 'kind') OR NOT (e ? 'ref') OR NOT (e->>'kind' IN ('research_inventory','post_snapshot','experiment','corpus_record','evidence_record','prompt_run','research_insight'))
       OR length(coalesce(e->>'ref','')) = 0 THEN RAISE EXCEPTION 'evidence_refs entries need {kind, ref} with a known kind' USING ERRCODE = 'check_violation'; END IF;
    k := e->>'kind'; r := e->>'ref';
    IF k = 'evidence_record' AND NOT EXISTS (SELECT 1 FROM oge.evidence_records x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id AND (x.brand_id IS NULL OR x.brand_id = NEW.brand_id)) THEN RAISE EXCEPTION 'evidence_record % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'prompt_run' AND NOT EXISTS (SELECT 1 FROM oge.prompt_runs x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'prompt_run % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'research_inventory' AND NOT EXISTS (SELECT 1 FROM oge.research_inventory x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'research_inventory % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    IF k = 'post_snapshot' AND NOT EXISTS (SELECT 1 FROM oge.post_snapshots x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id) THEN RAISE EXCEPTION 'post_snapshot % not found', r USING ERRCODE = 'foreign_key_violation'; END IF;
    -- Research insights (0023): must exist for this tenant+brand; at brief creation / approval they must also be ACTIVE and unexpired
    -- (later status moves of an approved brief are not blocked by a later expiry).
    IF k = 'research_insight' THEN
      IF NOT EXISTS (SELECT 1 FROM oge.research_insights x WHERE x.id::text = r AND x.tenant_id = NEW.tenant_id AND x.brand_id = NEW.brand_id) THEN RAISE EXCEPTION 'research_insight % not found for this brand', r USING ERRCODE = 'foreign_key_violation'; END IF;
      IF (TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND OLD.status = 'draft' AND NEW.status = 'approved'))
         AND NOT EXISTS (SELECT 1 FROM oge.research_insights x WHERE x.id::text = r AND x.status = 'active' AND x.expires_at > now()) THEN
        RAISE EXCEPTION 'research_insight % is not active/unexpired', r USING ERRCODE = 'check_violation'; END IF;
    END IF;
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


-- ---------- RLS + grants ----------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['actor_candidates','actor_evaluations','actor_decisions','research_targets','research_jobs','research_comments','trend_signals','research_insights'] LOOP
    EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['research_targets','research_jobs','research_comments','trend_signals','research_insights'] LOOP
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id))', t);
  END LOOP;
  -- tenant-wide registry-like tables: anyone in the tenant reads, only an operator/tenant session writes
  FOREACH t IN ARRAY ARRAY['actor_candidates','actor_evaluations','actor_decisions'] LOOP
    EXECUTE format('CREATE POLICY p_read ON oge.%I FOR SELECT USING (oge.scope_ok(tenant_id, NULL))', t);
    EXECUTE format('CREATE POLICY p_insert ON oge.%I FOR INSERT WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session())', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['actor_candidates','actor_decisions'] LOOP
    EXECUTE format('CREATE POLICY p_update ON oge.%I FOR UPDATE USING (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session()) WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON oge.actor_candidates, oge.actor_decisions, oge.research_targets, oge.research_jobs, oge.research_comments, oge.research_insights TO oge_app;
GRANT SELECT, INSERT ON oge.actor_evaluations, oge.trend_signals TO oge_app;
