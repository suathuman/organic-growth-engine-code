-- WP-2 (register T31 gap "approver/reviewer run on oge_app, separated by key only"): the release approver and the independent QA
-- reviewer get their OWN database roles. Trust-bearing rows can no longer be written by the worker role even if a signing key leaked:
--   oge.approvals                               INSERT only by oge_approver   (grant + restrictive policy)
--   oge.evidence_records of kind quality_independent / quality_technical / rights
--                                               INSERT only by oge_reviewer   (restrictive policy; other kinds unchanged)
-- (Restrictive policies restate the scope so every policy stays scope-bound — schema invariant.)
-- Both roles INHERIT oge_app (the approver runs the full release preflight in its signing transaction). oge_app, oge_operator and
-- oge_guardian are members of neither, and neither is a member of the other. Requires scripts/create-principal-roles.ts.
-- Remaining (recorded): until the admin keychain exists the role passwords sit in the login keychain — DB-enforced, not yet
-- credential-isolated.
SET search_path = oge, public;
DO $$ DECLARE r text; o text; BEGIN
  FOREACH r IN ARRAY ARRAY['oge_approver','oge_reviewer'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN RAISE EXCEPTION 'role % missing — run scripts/create-principal-roles.ts first', r; END IF;
    FOREACH o IN ARRAY ARRAY['oge_app','oge_operator','oge_guardian'] LOOP
      IF pg_has_role(o, r, 'MEMBER') THEN RAISE EXCEPTION '% must not be a member of %', o, r; END IF; END LOOP;
    IF pg_has_role(r, 'oge_operator', 'MEMBER') OR pg_has_role(r, 'oge_guardian', 'MEMBER') THEN RAISE EXCEPTION '% must not be a member of oge_operator/oge_guardian', r; END IF;
  END LOOP;
  IF pg_has_role('oge_approver', 'oge_reviewer', 'MEMBER') OR pg_has_role('oge_reviewer', 'oge_approver', 'MEMBER') THEN RAISE EXCEPTION 'approver and reviewer must be separate principals'; END IF;
END $$;
GRANT USAGE ON SCHEMA oge TO oge_approver, oge_reviewer;

CREATE FUNCTION oge.approver_session() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT pg_has_role(current_user, 'oge_approver', 'MEMBER') $$;
CREATE FUNCTION oge.reviewer_session() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT pg_has_role(current_user, 'oge_reviewer', 'MEMBER') $$;
GRANT EXECUTE ON FUNCTION oge.approver_session(), oge.reviewer_session() TO oge_app, oge_operator, oge_guardian, oge_approver, oge_reviewer;

-- release approvals: the approver role only
REVOKE INSERT ON oge.approvals FROM oge_app;
GRANT INSERT ON oge.approvals TO oge_approver;
CREATE POLICY p_approver_only ON oge.approvals AS RESTRICTIVE FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND oge.approver_session());

-- QA / rights evidence: the reviewer role only (owner/policy facts stay with the Guardian, labels with the account manager)
CREATE POLICY p_reviewer_kinds ON oge.evidence_records AS RESTRICTIVE FOR INSERT
  WITH CHECK (oge.scope_ok(tenant_id, brand_id) AND (kind NOT IN ('quality_independent','quality_technical','rights') OR oge.reviewer_session()));
