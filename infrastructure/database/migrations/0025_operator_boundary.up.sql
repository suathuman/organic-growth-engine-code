-- Security review 2026-11-28 (C1, H1-H2, H4, H6): human/operator acts are bound to the DATABASE ROLE oge_operator, not to the
-- app.brand_id session variable (which any oge_app process can clear). oge_app is not a member of oge_operator.
-- Requires the cluster role (scripts/create-operator-role.ts).
SET search_path = oge, public;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oge_operator') THEN
  RAISE EXCEPTION 'role oge_operator missing — run scripts/create-operator-role.ts first'; END IF; END $$;
GRANT USAGE ON SCHEMA oge TO oge_operator;

CREATE OR REPLACE FUNCTION oge.operator_session() RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT oge.tenant_session() AND pg_has_role(current_user, 'oge_operator', 'MEMBER') $$;

-- C1: human brief approvals only from the operator role (auto rows are checked separately, H1 in preflight)
DROP POLICY p_insert ON oge.brief_approvals;
CREATE POLICY p_insert ON oge.brief_approvals FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND (mode = 'auto' OR oge.operator_session()));

-- C1 + H2: onboarding — confirmations only by the operator role; steps are created 'pending'; an ASSISTED step can only become
-- 'done' when an operator confirmation exists; 'done' stays final.
CREATE OR REPLACE FUNCTION oge.onboarding_step_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.operator_input IS NOT NULL OR NEW.operator IS NOT NULL THEN RAISE EXCEPTION 'onboarding steps are created pending and unconfirmed'; END IF;
    RETURN NEW;
  END IF;
  IF ((NEW.operator_input IS DISTINCT FROM OLD.operator_input AND NEW.operator_input IS NOT NULL) OR (NEW.operator IS DISTINCT FROM OLD.operator AND NEW.operator IS NOT NULL)) AND NOT oge.operator_session() THEN
    RAISE EXCEPTION 'operator confirmation requires the oge_operator role';
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.key <> OLD.key OR NEW.ordinal <> OLD.ordinal THEN RAISE EXCEPTION 'onboarding step identity is immutable'; END IF;
  IF NEW.kind = 'assisted' AND NEW.status = 'done' AND OLD.status <> 'done' AND (OLD.operator_input IS NULL OR NEW.operator IS NULL) THEN
    RAISE EXCEPTION 'assisted step cannot complete without an operator confirmation';
  END IF;
  IF OLD.status = 'done' AND (NEW.status <> 'done' OR NEW.output IS DISTINCT FROM OLD.output) THEN RAISE EXCEPTION 'completed onboarding steps are immutable'; END IF;
  NEW.updated_at := now(); RETURN NEW;
END $$;
DROP TRIGGER t_guard ON oge.onboarding_steps;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.onboarding_steps FOR EACH ROW EXECUTE FUNCTION oge.onboarding_step_guard();

-- C1: disclosure pilot — human observations and route VALIDATION only by the operator role (suspension/expiry stay open: safety direction)
CREATE OR REPLACE FUNCTION oge.disclosure_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'disclosure_checks' THEN
    IF NEW.human_result IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.human_result IS DISTINCT FROM OLD.human_result) AND NOT oge.operator_session() THEN
      RAISE EXCEPTION 'human disclosure observations require the oge_operator role'; END IF;
  ELSE
    IF TG_OP = 'INSERT' AND (NEW.status <> 'unvalidated' OR NEW.consecutive_agreements <> 0) THEN RAISE EXCEPTION 'routes start unvalidated'; END IF;
    IF TG_OP = 'UPDATE' AND ((NEW.status = 'validated' AND OLD.status <> 'validated') OR NEW.consecutive_agreements > OLD.consecutive_agreements
        OR (NEW.validated_at IS DISTINCT FROM OLD.validated_at AND NEW.validated_at IS NOT NULL) OR NEW.required_agreements < OLD.required_agreements) AND NOT oge.operator_session() THEN
      RAISE EXCEPTION 'route validation requires the oge_operator role'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.disclosure_checks FOR EACH ROW EXECUTE FUNCTION oge.disclosure_guard();
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.disclosure_routes FOR EACH ROW EXECUTE FUNCTION oge.disclosure_guard();

-- H4: generation jobs follow the state graph; created PLANNED/WAIT_BUDGET; costs non-negative; outputs only on success
ALTER TABLE oge.generation_jobs ADD CONSTRAINT generation_actual_nonneg CHECK (actual_minor IS NULL OR actual_minor >= 0) NOT VALID;  -- PoC rows from the review stay as evidence
CREATE OR REPLACE FUNCTION oge.generation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ok boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('PLANNED','WAIT_BUDGET') OR NEW.remote_id IS NOT NULL OR NEW.outputs <> '[]'::jsonb OR NEW.actual_minor IS NOT NULL THEN RAISE EXCEPTION 'generation jobs are created PLANNED/WAIT_BUDGET without results'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.request IS DISTINCT FROM OLD.request OR NEW.request_sha256 <> OLD.request_sha256 OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.brand_id <> OLD.brand_id OR NEW.provider <> OLD.provider OR NEW.model <> OLD.model
     OR NEW.reservation_id IS DISTINCT FROM OLD.reservation_id OR NEW.estimated_minor <> OLD.estimated_minor THEN
    RAISE EXCEPTION 'generation job identity is immutable'; END IF;
  IF OLD.status IN ('SUCCEEDED','FAILED','REJECTED','CANCELLED') AND (NEW.status <> OLD.status OR NEW.outputs IS DISTINCT FROM OLD.outputs OR NEW.actual_minor IS DISTINCT FROM OLD.actual_minor) THEN RAISE EXCEPTION 'terminal generation state'; END IF;
  IF OLD.remote_id IS NOT NULL AND NEW.remote_id IS DISTINCT FROM OLD.remote_id THEN RAISE EXCEPTION 'remote id is write-once'; END IF;
  IF NEW.status <> OLD.status THEN
    ok := (OLD.status, NEW.status) IN (('PLANNED','SUBMITTING'),('PLANNED','CANCELLED'),('WAIT_BUDGET','CANCELLED'),('SUBMITTING','SUBMITTED'),('SUBMITTING','REJECTED'),('SUBMITTING','PLANNED'),('SUBMITTING','FAILED'),
      ('SUBMITTING','UNKNOWN_REMOTE'),('UNKNOWN_REMOTE','SUBMITTED'),('UNKNOWN_REMOTE','PLANNED'),('SUBMITTED','RUNNING'),('SUBMITTED','SUCCEEDED'),('SUBMITTED','FAILED'),('SUBMITTED','CANCELLED'),('SUBMITTED','CANCEL_REQUESTED'),
      ('RUNNING','SUCCEEDED'),('RUNNING','FAILED'),('RUNNING','CANCELLED'),('RUNNING','CANCEL_REQUESTED'),('CANCEL_REQUESTED','CANCELLED'),('CANCEL_REQUESTED','SUCCEEDED'),('CANCEL_REQUESTED','FAILED'),('SUBMITTED','UNKNOWN_REMOTE'),('RUNNING','UNKNOWN_REMOTE'));
    IF NOT ok THEN RAISE EXCEPTION 'illegal generation transition % -> %', OLD.status, NEW.status; END IF;
    -- UNKNOWN_REMOTE → PLANNED (provider proved "no such job") must not have a remote id
    IF OLD.status = 'UNKNOWN_REMOTE' AND NEW.status = 'PLANNED' AND NEW.remote_id IS NOT NULL THEN RAISE EXCEPTION 'cannot replan a job with a remote id'; END IF;
  END IF;
  IF NEW.outputs IS DISTINCT FROM OLD.outputs AND NEW.status <> 'SUCCEEDED' THEN RAISE EXCEPTION 'outputs only on success'; END IF;
  NEW.updated_at := now(); RETURN NEW;
END $$;
DROP TRIGGER t_guard ON oge.generation_jobs;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.generation_jobs FOR EACH ROW EXECUTE FUNCTION oge.generation_guard();

-- H6: media provenance is immutable, and bytes that a generation job produced can never be registered as non-synthetic
CREATE OR REPLACE FUNCTION oge.media_provenance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.sha256 <> OLD.sha256 OR NEW.origin <> OLD.origin OR NEW.synthetic <> OLD.synthetic OR NEW.brand_id <> OLD.brand_id) THEN
    RAISE EXCEPTION 'media provenance is immutable'; END IF;
  IF (NOT NEW.synthetic OR NEW.origin <> 'ai_generated') AND EXISTS (SELECT 1 FROM oge.generation_jobs g WHERE g.tenant_id = NEW.tenant_id AND g.outputs @> jsonb_build_array(jsonb_build_object('sha256', NEW.sha256))) THEN
    RAISE EXCEPTION 'bytes produced by a generation job must be registered as ai_generated + synthetic'; END IF;
  IF NEW.origin = 'ai_generated' AND NOT NEW.synthetic THEN RAISE EXCEPTION 'ai_generated media must be synthetic'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_provenance BEFORE INSERT OR UPDATE ON oge.media_assets FOR EACH ROW EXECUTE FUNCTION oge.media_provenance_guard();

-- C1: brief approval by "operator session" in the brief guard now means the oge_operator ROLE (exact textual swap of the 0014 body)
DO $$ DECLARE def text; BEGIN
  def := pg_get_functiondef('oge.brief_guard()'::regprocedure);
  IF position('oge.tenant_session()' IN def) = 0 THEN RAISE EXCEPTION 'brief_guard body changed unexpectedly'; END IF;
  EXECUTE replace(def, 'oge.tenant_session()', 'oge.operator_session()');
END $$;
