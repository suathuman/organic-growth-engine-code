SET search_path = oge, public;
DROP POLICY p_reviewer_kinds ON oge.evidence_records;
DROP POLICY p_approver_only ON oge.approvals;
REVOKE INSERT ON oge.approvals FROM oge_approver;
GRANT INSERT ON oge.approvals TO oge_app;
DROP FUNCTION oge.reviewer_session();
DROP FUNCTION oge.approver_session();
REVOKE USAGE ON SCHEMA oge FROM oge_approver, oge_reviewer;
