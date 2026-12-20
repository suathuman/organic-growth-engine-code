-- Controlled learning (pre-live §10, master §9.1/§15): experiments with RANDOMIZED assignment (the only basis on which OGE may
-- make a causal claim), DB-measured outcomes at a fixed post age, explicit decisions, and lessons that can only be "established"
-- from a concluded experiment. Everything else stays a hypothesis. Lessons expire and can be superseded; promotions roll back.
SET search_path = oge, public;
CREATE TABLE oge.experiments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  hypothesis text NOT NULL CHECK (length(hypothesis) >= 20),
  variable text NOT NULL CHECK (variable IN ('prompt_version','hook_family','edit_style','posting_window','caption_style','music','cta')),
  arms jsonb NOT NULL CHECK (jsonb_typeof(arms) = 'array' AND jsonb_array_length(arms) >= 2),
  control_arm text NOT NULL,
  primary_metric text NOT NULL CHECK (primary_metric IN ('views_48h','completion_rate_48h','orders_per_1k_views_72h')),
  guardrail_metric text CHECK (guardrail_metric IS NULL OR guardrail_metric IN ('views_48h','completion_rate_48h','orders_per_1k_views_72h')),
  strata_keys text[] NOT NULL DEFAULT '{platform,account}',
  min_units_per_arm int NOT NULL CHECK (min_units_per_arm >= 5),
  seed text NOT NULL,
  status text NOT NULL DEFAULT 'designed' CHECK (status IN ('designed','running','concluded','stopped','rolled_back')),
  decision text CHECK (decision IS NULL OR decision IN ('treatment_better','no_detectable_difference','treatment_worse','insufficient_data')),
  result jsonb, evidence_refs jsonb NOT NULL DEFAULT '[]',
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), concluded_at timestamptz,
  UNIQUE (tenant_id, id), FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.experiment_assignments (
  id bigserial PRIMARY KEY, tenant_id uuid NOT NULL, brand_id uuid NOT NULL, experiment_id uuid NOT NULL,
  unit_key text NOT NULL, arm text NOT NULL, stratum text NOT NULL,
  publication_id uuid, assigned_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, experiment_id, unit_key),
  FOREIGN KEY (tenant_id, experiment_id) REFERENCES oge.experiments(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  statement text NOT NULL CHECK (length(statement) >= 20),
  status text NOT NULL CHECK (status IN ('hypothesis','established','refuted','superseded','expired')),
  experiment_id uuid, scope jsonb NOT NULL DEFAULT '{}', effect jsonb,
  supersedes uuid, valid_until timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, experiment_id) REFERENCES oge.experiments(tenant_id, id),
  FOREIGN KEY (tenant_id, supersedes) REFERENCES oge.lessons(tenant_id, id),
  -- an ESTABLISHED/REFUTED lesson must come from an experiment (no "learning" from mere accumulation)
  CHECK (status NOT IN ('established','refuted') OR experiment_id IS NOT NULL)
);
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['experiments','experiment_assignments','lessons'] LOOP
  EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_ok(tenant_id, brand_id)) WITH CHECK (oge.scope_ok(tenant_id, brand_id))', t);
END LOOP; END $$;
GRANT SELECT, INSERT, UPDATE ON oge.experiments, oge.lessons TO oge_app; GRANT SELECT, INSERT ON oge.experiment_assignments TO oge_app;
GRANT UPDATE (publication_id) ON oge.experiment_assignments TO oge_app;
GRANT USAGE ON SEQUENCE oge.experiment_assignments_id_seq TO oge_app;
-- an established lesson needs a CONCLUDED experiment with a non-'insufficient' decision
CREATE FUNCTION oge.lesson_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e record;
BEGIN
  IF NEW.status IN ('established','refuted') THEN
    SELECT status, decision INTO e FROM oge.experiments WHERE id = NEW.experiment_id;
    IF e.status <> 'concluded' OR e.decision IS NULL OR e.decision = 'insufficient_data' THEN RAISE EXCEPTION 'lesson needs a concluded experiment with a decision'; END IF;
    IF NEW.status = 'established' AND e.decision = 'no_detectable_difference' THEN RAISE EXCEPTION 'no detectable difference cannot establish an effect'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.lessons FOR EACH ROW EXECUTE FUNCTION oge.lesson_guard();
-- arms/seed/metric are frozen once running (no peeking-and-redefining)
CREATE FUNCTION oge.experiment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'designed' AND (NEW.arms <> OLD.arms OR NEW.seed <> OLD.seed OR NEW.primary_metric <> OLD.primary_metric OR NEW.min_units_per_arm <> OLD.min_units_per_arm OR NEW.control_arm <> OLD.control_arm) THEN
    RAISE EXCEPTION 'experiment design is frozen after start'; END IF;
  IF OLD.status IN ('concluded','stopped','rolled_back') AND NEW.status = 'running' THEN RAISE EXCEPTION 'finished experiments cannot restart'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE UPDATE ON oge.experiments FOR EACH ROW EXECUTE FUNCTION oge.experiment_guard();
