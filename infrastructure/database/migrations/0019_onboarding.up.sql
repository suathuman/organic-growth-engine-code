-- Directive (pre-live) §3: resumable, assisted account onboarding. A run is an ordered list of steps; each step is persisted, so a
-- crash/restart continues at the first unfinished step. Human-only steps (signup, identity verification, CAPTCHA, MFA, App Review,
-- consent) are 'assisted': OGE prepares and instructs, the operator confirms, OGE then verifies by readback — never bypassed.
SET search_path = oge, public;
CREATE TABLE oge.onboarding_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('google','youtube','instagram','tiktok','facebook','meta_business')),
  plan_version int NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','wait_user','completed','failed','cancelled')),
  account_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
-- one live run per brand+platform (cancelled/failed runs stay as history)
CREATE UNIQUE INDEX onboarding_one_live ON oge.onboarding_runs(tenant_id, brand_id, platform) WHERE status IN ('running','wait_user','completed');
CREATE TABLE oge.onboarding_steps (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, run_id uuid NOT NULL,
  ordinal int NOT NULL, key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{2,63}$'),
  kind text NOT NULL CHECK (kind IN ('auto','assisted')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','wait_user','done','failed','skipped')),
  attempts int NOT NULL DEFAULT 0, max_attempts int NOT NULL DEFAULT 5,
  output jsonb NOT NULL DEFAULT '{}', user_instruction text, operator_input jsonb, operator text,
  error text, not_before timestamptz, started_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, run_id, key), UNIQUE (tenant_id, run_id, ordinal),
  FOREIGN KEY (tenant_id, run_id) REFERENCES oge.onboarding_runs(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['onboarding_runs','onboarding_steps'] LOOP
  EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_ok(tenant_id, brand_id)) WITH CHECK (oge.scope_ok(tenant_id, brand_id))', t);
END LOOP; END $$;
GRANT SELECT, INSERT, UPDATE ON oge.onboarding_runs, oge.onboarding_steps TO oge_app;
GRANT USAGE ON SEQUENCE oge.onboarding_steps_id_seq TO oge_app;
-- Operator confirmation of an assisted step is a human act: only a TENANT (operator) session may set operator_input/operator.
CREATE FUNCTION oge.onboarding_step_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- setting a confirmation is operator-only; CLEARING one (failed readback verification → ask again) is allowed for the engine
  IF ((NEW.operator_input IS DISTINCT FROM OLD.operator_input AND NEW.operator_input IS NOT NULL) OR (NEW.operator IS DISTINCT FROM OLD.operator AND NEW.operator IS NOT NULL)) AND NOT oge.tenant_session() THEN
    RAISE EXCEPTION 'operator confirmation requires the operator (tenant) session';
  END IF;
  IF OLD.status = 'done' AND NEW.status <> 'done' THEN RAISE EXCEPTION 'completed onboarding steps are immutable'; END IF;
  NEW.updated_at := now(); RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE UPDATE ON oge.onboarding_steps FOR EACH ROW EXECUTE FUNCTION oge.onboarding_step_guard();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.onboarding_runs FOR EACH ROW EXECUTE FUNCTION oge.touch();
