-- Agent bridge (ADR-031, EXTENSION-005): a shared production task queue between Claude Code, humans and the OpenAI Codex CLI.
-- Numbered 0050 because 0045-0047 are taken on unmerged branches (activation, community-dm).
-- Rules: one row per task; identity (contract, idempotency key, brand, type, dry_run, credit limits) is immutable; terminal
-- states (done, failed, cancelled) are final; `done` requires a stored result; results are append-only (one per attempt).
-- Idempotency: UNIQUE(tenant, brand, idempotency_key) among live/finished tasks, so the same production is never queued twice;
-- failed/cancelled tasks may be re-enqueued UNLESS a failure left spend uncertain (needs_human).
-- Credits are provider credits (e.g. Higgsfield), kept apart from the minor-unit money ledger (budget_*).
SET search_path = oge, public;

CREATE TABLE oge.agent_brand_budgets (
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  daily_credit_cap numeric(12,2) NOT NULL CHECK (daily_credit_cap >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, brand_id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
ALTER TABLE oge.agent_brand_budgets ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.agent_brand_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.agent_brand_budgets USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));
-- the cap is a human limit: agents (oge_app) read it, only the operator role sets it
GRANT SELECT ON oge.agent_brand_budgets TO oge_app;
GRANT SELECT, INSERT, UPDATE ON oge.agent_brand_budgets TO oge_operator;

CREATE TABLE oge.agent_tasks (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  contract_version text NOT NULL CHECK (contract_version ~ '^[0-9]+$'),
  task_type text NOT NULL CHECK (task_type ~ '^[a-z]+\.[a-z_]{2,40}$'),
  owner text NOT NULL CHECK (owner IN ('claude','codex','human')),
  created_by text NOT NULL CHECK (created_by IN ('claude','human')),
  contract jsonb NOT NULL, contract_sha256 char(64) NOT NULL CHECK (contract_sha256 ~ '^[0-9a-f]{64}$'),
  idempotency_key char(64) NOT NULL CHECK (idempotency_key ~ '^[0-9a-f]{64}$'),
  dry_run boolean NOT NULL,
  output_dir text NOT NULL CHECK (output_dir LIKE '/Volumes/MENTIS SSD/%' AND output_dir NOT LIKE '%/../%'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','claimed','running','done','failed','cancelled')),
  estimated_credits numeric(12,2) NOT NULL CHECK (estimated_credits >= 0),
  max_credits numeric(12,2) NOT NULL CHECK (max_credits >= estimated_credits),
  spent_credits numeric(12,2) NOT NULL DEFAULT 0 CHECK (spent_credits >= 0),
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts int NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  last_error text CHECK (length(last_error) <= 4000),
  needs_human boolean NOT NULL DEFAULT false,
  not_before timestamptz, claimed_by text, claimed_at timestamptz, lease_until timestamptz,
  started_at timestamptz, finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, brand_id, id),
  CHECK (NOT dry_run OR spent_credits = 0),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE UNIQUE INDEX agent_tasks_idem ON oge.agent_tasks(tenant_id, brand_id, idempotency_key)
  WHERE status IN ('queued','claimed','running','done') OR needs_human;
CREATE INDEX agent_tasks_pick ON oge.agent_tasks(tenant_id, brand_id, owner, status, created_at);
ALTER TABLE oge.agent_tasks ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.agent_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.agent_tasks USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));
GRANT SELECT, INSERT, UPDATE ON oge.agent_tasks TO oge_app;
GRANT SELECT, UPDATE ON oge.agent_tasks TO oge_operator;

CREATE TABLE oge.agent_task_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, task_id uuid NOT NULL,
  attempt int NOT NULL CHECK (attempt >= 1),
  status text NOT NULL CHECK (status IN ('done','planned','failed','declined')),
  manifest jsonb NOT NULL, manifest_sha256 char(64) NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  manifest_path text NOT NULL,
  credits_spent numeric(12,2) NOT NULL DEFAULT 0 CHECK (credits_spent >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, task_id, attempt),
  FOREIGN KEY (tenant_id, brand_id, task_id) REFERENCES oge.agent_tasks(tenant_id, brand_id, id)
);
ALTER TABLE oge.agent_task_results ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.agent_task_results FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.agent_task_results USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));
GRANT SELECT, INSERT ON oge.agent_task_results TO oge_app;
GRANT SELECT ON oge.agent_task_results TO oge_operator;
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.agent_task_results FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();

CREATE FUNCTION oge.agent_task_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.contract IS DISTINCT FROM OLD.contract OR NEW.contract_sha256 <> OLD.contract_sha256 OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.brand_id <> OLD.brand_id OR NEW.task_type <> OLD.task_type OR NEW.dry_run <> OLD.dry_run OR NEW.owner <> OLD.owner
     OR NEW.created_by <> OLD.created_by OR NEW.output_dir <> OLD.output_dir OR NEW.estimated_credits <> OLD.estimated_credits
     OR NEW.max_credits <> OLD.max_credits OR NEW.max_attempts <> OLD.max_attempts OR NEW.contract_version <> OLD.contract_version THEN
    RAISE EXCEPTION 'agent task identity is immutable'; END IF;
  IF OLD.status IN ('done','failed','cancelled') AND (NEW.status <> OLD.status OR NEW.spent_credits <> OLD.spent_credits) THEN
    RAISE EXCEPTION 'terminal agent task state'; END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'queued'  AND NEW.status IN ('claimed','cancelled'))
    OR (OLD.status = 'claimed' AND NEW.status IN ('running','queued','failed','cancelled'))
    OR (OLD.status = 'running' AND NEW.status IN ('done','failed','queued'))) THEN
    RAISE EXCEPTION 'agent task transition % -> % not allowed', OLD.status, NEW.status; END IF;
  IF NEW.spent_credits < OLD.spent_credits THEN RAISE EXCEPTION 'spent credits never decrease'; END IF;
  IF NEW.spent_credits > NEW.max_credits THEN RAISE EXCEPTION 'spent credits exceed the task max'; END IF;
  IF NEW.status = 'done' AND NOT EXISTS (SELECT 1 FROM oge.agent_task_results r WHERE r.tenant_id = NEW.tenant_id AND r.task_id = NEW.id
       AND r.attempt = NEW.attempts AND r.status IN ('done','planned')) THEN
    RAISE EXCEPTION 'done requires a stored result for the current attempt'; END IF;
  IF NEW.status = 'queued' AND OLD.status IN ('claimed','running') AND NEW.attempts >= NEW.max_attempts THEN
    RAISE EXCEPTION 'attempts exhausted: task must fail'; END IF;
  NEW.updated_at := now(); RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE UPDATE ON oge.agent_tasks FOR EACH ROW EXECUTE FUNCTION oge.agent_task_guard();
