-- note: the hardened guard bodies (brief_guard, onboarding_step_guard) keep their 0031 clauses on down (they reference oge.guardian_session()); re-run the 0025 bodies manually if needed.
DROP TRIGGER IF EXISTS t_run_guard ON oge.onboarding_runs; DROP FUNCTION IF EXISTS oge.onboarding_run_guard();
DROP TRIGGER IF EXISTS t_fact_evidence ON oge.evidence_records; DROP FUNCTION IF EXISTS oge.fact_evidence_guard();
DROP POLICY IF EXISTS p_insert ON oge.brief_approvals;
CREATE POLICY p_insert ON oge.brief_approvals FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND (mode = 'auto' OR oge.operator_session()));
ALTER TABLE oge.brief_approvals DROP CONSTRAINT IF EXISTS brief_approvals_auto_ed25519;
-- purposes: keep rows; the old list is re-added NOT VALID so existing guardian_* registrations are not deleted
ALTER TABLE oge.evidence_signers DROP CONSTRAINT IF EXISTS evidence_signers_purpose_check;
ALTER TABLE oge.evidence_signers ADD CONSTRAINT evidence_signers_purpose_check CHECK (purpose IN ('evidence','release_approval')) NOT VALID;
-- oge.guardian_session() and the oge_guardian grants are kept on down (guard bodies reference the function; the cluster role is not dropped)
