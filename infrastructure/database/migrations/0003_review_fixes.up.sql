-- Review fixes (2026-11-28 adversarial review, findings #3, #4, #5, #14).
SET search_path = oge, public;
-- #3 cancel is a flag; it never moves an active/ambiguous job out of its state (no lost acks, no hidden UNKNOWN_REMOTE).
ALTER TABLE oge.jobs ADD COLUMN cancel_requested_at timestamptz;
-- #4 global stop no longer callable by the app role (any tenant could halt all tenants). Operator path only.
REVOKE EXECUTE ON FUNCTION oge.global_stop(text, text) FROM oge_app;
-- #5 same signed body under a different (unsigned) event-id header must not be accepted twice.
-- Legacy rows (written before this fix, incl. test data that proved the bug) are immutable and kept; the constraint
-- applies to every row with id above the sequence position at migration time.
DO $$ DECLARE cut bigint; BEGIN
  SELECT CASE WHEN is_called THEN last_value ELSE 0 END INTO cut FROM oge.inbox_id_seq;
  EXECUTE format('CREATE UNIQUE INDEX inbox_one_accepted_body ON oge.inbox (tenant_id, provider, provider_account_ref, body_sha256) WHERE status = %L AND id > %s', 'ACCEPTED', cut);
END $$;
-- #14 app may only revoke tokens, not extend expiry or widen scopes.
REVOKE UPDATE ON oge.api_tokens FROM oge_app;
GRANT UPDATE (revoked_at) ON oge.api_tokens TO oge_app;
