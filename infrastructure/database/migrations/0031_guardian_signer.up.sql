-- ADR-022 (security review H1/H2/H3 closure): a SEPARATE Guardian signer principal.
-- Production agents (oge_app / worker / MCP) must not be able to produce trusted approvals or facts. Trust-bearing writes are bound to the
-- DATABASE ROLE oge_guardian (scripts/create-guardian-role.ts; oge_app is NOT a member and vice versa) and are signed with an Ed25519
-- key that only the guardian process holds (admin keychain guardian/decision-signer).
SET search_path = oge, public;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oge_guardian') THEN
  RAISE EXCEPTION 'role oge_guardian missing — run scripts/create-guardian-role.ts first'; END IF;
  IF pg_has_role('oge_guardian', 'oge_app', 'MEMBER') OR pg_has_role('oge_guardian', 'oge_operator', 'MEMBER') OR pg_has_role('oge_app', 'oge_guardian', 'MEMBER') OR pg_has_role('oge_operator', 'oge_guardian', 'MEMBER') THEN
    RAISE EXCEPTION 'oge_guardian must be a separate principal (no membership in oge_app/oge_operator, in either direction)'; END IF; END $$;

CREATE OR REPLACE FUNCTION oge.guardian_session() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT pg_has_role(current_user, 'oge_guardian', 'MEMBER') $$;
GRANT EXECUTE ON FUNCTION oge.guardian_session() TO oge_app, oge_guardian, oge_operator;

-- ---------- signer registry: two new purposes ----------
DO $$ DECLARE n text; BEGIN
  SELECT conname INTO n FROM pg_constraint WHERE conrelid = 'oge.evidence_signers'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%release_approval%';
  IF n IS NULL THEN RAISE EXCEPTION 'evidence_signers purpose check not found'; END IF;
  EXECUTE format('ALTER TABLE oge.evidence_signers DROP CONSTRAINT %I', n);
END $$;
ALTER TABLE oge.evidence_signers ADD CONSTRAINT evidence_signers_purpose_check CHECK (purpose IN ('evidence','release_approval','guardian_decision','guardian_fact'));

-- ---------- H1: automatic brief decisions ----------
ALTER TABLE oge.brief_approvals ALTER COLUMN signature TYPE text;     -- Ed25519 = 128 hex (was char(64) HMAC)
ALTER TABLE oge.brief_approvals ADD CONSTRAINT brief_approvals_auto_ed25519 CHECK (mode = 'human' OR signature ~ '^[0-9a-f]{128}$') NOT VALID;   -- legacy HMAC rows stay readable, never trusted
DROP POLICY p_insert ON oge.brief_approvals;
CREATE POLICY p_insert ON oge.brief_approvals FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND ((mode = 'auto' AND oge.guardian_session()) OR (mode = 'human' AND oge.operator_session())));
-- brief_guard: only Ed25519-shaped auto decisions count (legacy 64-hex HMAC rows no longer satisfy the guard). Anchored textual swap (fails loudly on drift).
DO $$ DECLARE def text; a text := 'a.mode = ''auto'' AND a.risk_class = ''low'' AND a.content_digest = oge.brief_digest(NEW)'; BEGIN
  def := pg_get_functiondef('oge.brief_guard()'::regprocedure);
  IF position(a IN def) = 0 THEN RAISE EXCEPTION 'brief_guard anchor not found (concurrent change?)'; END IF;
  EXECUTE replace(def, a, a || ' AND a.signature ~ ''^[0-9a-f]{128}$''');
END $$;

-- ---------- H3: ownership / policy facts need an attestation ----------
CREATE OR REPLACE FUNCTION oge.fact_evidence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IN ('owner','policy') AND NEW.verdict = 'PASS' AND (NEW.attestation IS NULL OR NEW.attestation !~ '^[0-9a-f]{128}$') THEN
    RAISE EXCEPTION 'PASS owner/policy evidence needs an Ed25519 attestation by a registered signer' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_fact_evidence BEFORE INSERT ON oge.evidence_records FOR EACH ROW EXECUTE FUNCTION oge.fact_evidence_guard();

-- ---------- H2: fact-asserting onboarding steps ----------
DO $$ DECLARE def text; a text := 'IF NEW.kind <> OLD.kind OR NEW.key <> OLD.key OR NEW.ordinal <> OLD.ordinal'; b text; BEGIN
  def := pg_get_functiondef('oge.onboarding_step_guard()'::regprocedure);
  IF position(a IN def) = 0 THEN RAISE EXCEPTION 'onboarding_step_guard anchor not found (concurrent change?)'; END IF;
  b := $b$IF NEW.key IN ('ownership_readback','health_check') AND ((NEW.status IN ('done','skipped') AND OLD.status NOT IN ('done','skipped')) OR NEW.output IS DISTINCT FROM OLD.output) AND NOT oge.guardian_session() THEN
    RAISE EXCEPTION 'fact-asserting onboarding steps are completed by the Guardian signer (oge_guardian)' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.status = 'skipped' AND OLD.status <> 'skipped' AND NOT (oge.guardian_session() OR oge.operator_session()) THEN
    RAISE EXCEPTION 'skipping an onboarding step requires the operator or the Guardian' USING ERRCODE = 'insufficient_privilege'; END IF;
  $b$;
  EXECUTE replace(def, a, b || a);
END $$;
CREATE FUNCTION oge.onboarding_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status <> 'running' THEN RAISE EXCEPTION 'onboarding runs start running' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.status = 'completed' AND (TG_OP = 'INSERT' OR OLD.status <> 'completed') AND (
       EXISTS (SELECT 1 FROM oge.onboarding_steps s WHERE s.run_id = NEW.id AND s.status NOT IN ('done','skipped'))
       OR (SELECT count(*) FROM oge.onboarding_steps s WHERE s.run_id = NEW.id AND s.key IN ('ownership_readback','health_check') AND s.status = 'done') < 2) THEN
    RAISE EXCEPTION 'an onboarding run completes only when every step (incl. ownership_readback and health_check) is done' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_run_guard BEFORE INSERT OR UPDATE ON oge.onboarding_runs FOR EACH ROW EXECUTE FUNCTION oge.onboarding_run_guard();

-- ---------- least-privilege grants for oge_guardian (read what policy evaluation needs; write only its own outputs) ----------
GRANT USAGE ON SCHEMA oge TO oge_guardian;
GRANT EXECUTE ON FUNCTION oge.app_tenant(), oge.app_brand(), oge.scope_ok(uuid, uuid), oge.scope_strict(uuid, uuid), oge.tenant_session(), oge.operator_session(), oge.brief_digest(oge.creative_briefs) TO oge_guardian;
GRANT SELECT ON oge.creative_briefs, oge.permission_scopes, oge.brief_approvals, oge.publications, oge.product_claims, oge.product_assets, oge.brand_markets, oge.markets, oge.brands,
  oge.evidence_records, oge.evidence_signers, oge.capability_registry, oge.prompt_runs, oge.research_inventory, oge.post_snapshots, oge.media_assets,
  oge.onboarding_runs, oge.onboarding_steps, oge.account_registry, oge.account_links TO oge_guardian;
GRANT INSERT ON oge.brief_approvals, oge.evidence_records, oge.audit_events, oge.account_registry, oge.account_links TO oge_guardian;
GRANT UPDATE (status) ON oge.creative_briefs TO oge_guardian;
GRANT UPDATE (status, output, error) ON oge.onboarding_steps TO oge_guardian;
GRANT UPDATE (account_id) ON oge.onboarding_runs TO oge_guardian;
GRANT UPDATE (state, evidence_id, observed_at) ON oge.account_links TO oge_guardian;
GRANT USAGE ON SEQUENCE oge.audit_events_id_seq TO oge_guardian;
