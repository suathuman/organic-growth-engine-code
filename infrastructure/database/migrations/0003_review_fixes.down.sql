SET search_path = oge, public;
REVOKE UPDATE (revoked_at) ON oge.api_tokens FROM oge_app;
GRANT UPDATE ON oge.api_tokens TO oge_app;
DROP INDEX IF EXISTS oge.inbox_one_accepted_body;
GRANT EXECUTE ON FUNCTION oge.global_stop(text, text) TO oge_app;
ALTER TABLE oge.jobs DROP COLUMN IF EXISTS cancel_requested_at;
