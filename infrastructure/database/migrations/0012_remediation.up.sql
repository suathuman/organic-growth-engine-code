-- Directive 003 §1: H2 (account status path in the DB; evidence attestation), M-8 (analysis ↔ inventory file binding).
SET search_path = oge, public;
-- H2a: the account lifecycle graph (engines/account-lifecycle/lifecycle.ts NEXT) is enforced by the database too.
CREATE TABLE oge.account_transitions (from_status text NOT NULL, to_status text NOT NULL, PRIMARY KEY (from_status, to_status));
INSERT INTO oge.account_transitions VALUES
 ('ACCOUNT_INTENT','ASSETS_PREPARED'),('ACCOUNT_INTENT','EXISTING_ACCOUNT_FOUND'),('ACCOUNT_INTENT','BLOCKED_POLICY'),
 ('ASSETS_PREPARED','ROUTE_SELECTED'),('ASSETS_PREPARED','BLOCKED_POLICY'),('ROUTE_SELECTED','SETUP_IN_PROGRESS'),('ROUTE_SELECTED','WAIT_USER'),
 ('SETUP_IN_PROGRESS','WAIT_VERIFICATION'),('SETUP_IN_PROGRESS','WAIT_USER'),('SETUP_IN_PROGRESS','UNKNOWN_CREATION'),('SETUP_IN_PROGRESS','OWNERSHIP_READBACK'),
 ('WAIT_USER','SETUP_IN_PROGRESS'),('WAIT_USER','WAIT_VERIFICATION'),('WAIT_USER','OWNERSHIP_READBACK'),('WAIT_USER','BLOCKED_POLICY'),
 ('WAIT_VERIFICATION','OWNERSHIP_READBACK'),('WAIT_VERIFICATION','WAIT_USER'),('WAIT_VERIFICATION','UNKNOWN_CREATION'),
 ('UNKNOWN_CREATION','OWNERSHIP_READBACK'),('UNKNOWN_CREATION','WAIT_USER'),('UNKNOWN_CREATION','CONFLICT'),
 ('EXISTING_ACCOUNT_FOUND','OWNERSHIP_READBACK'),('EXISTING_ACCOUNT_FOUND','CONFLICT'),
 ('OWNERSHIP_READBACK','OAUTH_CONNECTED'),('OWNERSHIP_READBACK','CONFLICT'),('OWNERSHIP_READBACK','WAIT_USER'),
 ('OAUTH_CONNECTED','PROFILE_VERIFIED'),('OAUTH_CONNECTED','RECONNECT'),('OAUTH_CONNECTED','REVOKED'),
 ('PROFILE_VERIFIED','READY_FOR_PILOT'),('PROFILE_VERIFIED','RECONNECT'),('PROFILE_VERIFIED','REVOKED'),
 ('READY_FOR_PILOT','ACTIVE'),('READY_FOR_PILOT','RECONNECT'),('READY_FOR_PILOT','REVOKED'),('READY_FOR_PILOT','SUSPENDED'),
 ('ACTIVE','RECONNECT'),('ACTIVE','REVOKED'),('ACTIVE','SUSPENDED'),('ACTIVE','BLOCKED_POLICY'),
 ('RECONNECT','OAUTH_CONNECTED'),('RECONNECT','REVOKED'),('SUSPENDED','RECONNECT'),('SUSPENDED','BLOCKED_POLICY'),('REVOKED','RECONNECT'),('CONFLICT','WAIT_USER');
ALTER TABLE oge.account_transitions ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.account_transitions FORCE ROW LEVEL SECURITY;
CREATE POLICY p_read ON oge.account_transitions FOR SELECT USING (true);   -- global reference data, read-only for the app
GRANT SELECT ON oge.account_transitions TO oge_app;
CREATE OR REPLACE FUNCTION oge.account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id <> OLD.tenant_id OR NEW.brand_id <> OLD.brand_id OR NEW.platform <> OLD.platform OR NEW.provider_subject_id <> OLD.provider_subject_id THEN
      RAISE EXCEPTION 'account identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF NEW.permission_epoch < OLD.permission_epoch THEN RAISE EXCEPTION 'permission epoch never decreases' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF NEW.status <> OLD.status AND NOT EXISTS (SELECT 1 FROM oge.account_transitions WHERE from_status = OLD.status AND to_status = NEW.status) THEN
      RAISE EXCEPTION 'illegal account transition % → %', OLD.status, NEW.status USING ERRCODE = 'check_violation'; END IF;
    -- losing authority always invalidates signed approvals
    IF NEW.status <> OLD.status AND NEW.status IN ('RECONNECT','REVOKED','SUSPENDED','BLOCKED_POLICY','CONFLICT') AND NEW.permission_epoch = OLD.permission_epoch THEN
      NEW.permission_epoch := OLD.permission_epoch + 1; END IF;
  END IF;
  IF NEW.status IN ('OAUTH_CONNECTED','PROFILE_VERIFIED','READY_FOR_PILOT','ACTIVE') AND NEW.ownership_verified_at IS NULL THEN
    RAISE EXCEPTION 'account state % requires verified ownership', NEW.status USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
-- H2b: evidence attestation — independent verifiers sign the evidence fields with the Guardian evidence key (HMAC, checked by
-- the publish gate for QA/rights evidence). A row without a valid attestation is self-asserted and never satisfies those gates.
ALTER TABLE oge.evidence_records ADD COLUMN attestation char(64) CHECK (attestation IS NULL OR attestation ~ '^[0-9a-f]{64}$');
-- M-8: an inventory item is bound to the exact media file it was analysed from.
ALTER TABLE oge.research_inventory ADD COLUMN media_sha256 char(64) CHECK (media_sha256 IS NULL OR media_sha256 ~ '^[0-9a-f]{64}$');
