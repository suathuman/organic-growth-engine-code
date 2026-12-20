-- Provider generation jobs (Higgsfield etc., pre-live §6): asynchronous, budget-reserved, idempotent, reconcilable.
-- Rules: a job is reserved BEFORE submit; the submit is recorded durably as SUBMITTING before the network call; an ambiguous
-- submit becomes UNKNOWN_REMOTE and is NEVER blindly resubmitted (resolved by provider lookup); outputs are stored by sha256 in
-- the CAS; the reservation is settled with the provider-reported cost or released when provably nothing was charged.
SET search_path = oge, public;
CREATE TABLE oge.generation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9_-]{2,32}$'),
  model text NOT NULL, kind text NOT NULL CHECK (kind IN ('image','video','audio')),
  request jsonb NOT NULL, request_sha256 char(64) NOT NULL,
  idempotency_key char(64) NOT NULL,
  route_rationale jsonb NOT NULL DEFAULT '{}',
  estimated_minor bigint NOT NULL CHECK (estimated_minor >= 0), currency char(3) NOT NULL,
  reservation_id uuid,
  status text NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED','WAIT_BUDGET','SUBMITTING','SUBMITTED','RUNNING','SUCCEEDED','FAILED','REJECTED','CANCEL_REQUESTED','CANCELLED','UNKNOWN_REMOTE')),
  remote_id text, remote_status text, attempts int NOT NULL DEFAULT 0,
  outputs jsonb NOT NULL DEFAULT '[]', actual_minor bigint, error text,
  prompt_version_id uuid, creative_brief_id uuid,
  not_before timestamptz, submitted_at timestamptz, finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE UNIQUE INDEX generation_jobs_remote ON oge.generation_jobs(tenant_id, provider, remote_id) WHERE remote_id IS NOT NULL;
ALTER TABLE oge.generation_jobs ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.generation_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.generation_jobs USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));
GRANT SELECT, INSERT, UPDATE ON oge.generation_jobs TO oge_app;
-- terminal states are final; request/idempotency/brand are immutable
CREATE FUNCTION oge.generation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.request IS DISTINCT FROM OLD.request OR NEW.request_sha256 <> OLD.request_sha256 OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.brand_id <> OLD.brand_id OR NEW.provider <> OLD.provider OR NEW.model <> OLD.model THEN
    RAISE EXCEPTION 'generation job identity is immutable'; END IF;
  IF OLD.status IN ('SUCCEEDED','FAILED','REJECTED','CANCELLED') AND NEW.status <> OLD.status THEN RAISE EXCEPTION 'terminal generation state'; END IF;
  IF OLD.remote_id IS NOT NULL AND NEW.remote_id IS DISTINCT FROM OLD.remote_id THEN RAISE EXCEPTION 'remote id is write-once'; END IF;
  NEW.updated_at := now(); RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE UPDATE ON oge.generation_jobs FOR EACH ROW EXECUTE FUNCTION oge.generation_guard();
