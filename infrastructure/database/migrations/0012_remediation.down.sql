SET search_path = oge, public;
ALTER TABLE oge.research_inventory DROP COLUMN media_sha256;
ALTER TABLE oge.evidence_records DROP COLUMN attestation;
CREATE OR REPLACE FUNCTION oge.account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id <> OLD.tenant_id OR NEW.brand_id <> OLD.brand_id OR NEW.platform <> OLD.platform OR NEW.provider_subject_id <> OLD.provider_subject_id THEN
      RAISE EXCEPTION 'account identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF NEW.permission_epoch < OLD.permission_epoch THEN RAISE EXCEPTION 'permission epoch never decreases' USING ERRCODE = 'insufficient_privilege'; END IF;
  END IF;
  IF NEW.status IN ('OAUTH_CONNECTED','PROFILE_VERIFIED','READY_FOR_PILOT','ACTIVE') AND NEW.ownership_verified_at IS NULL THEN
    RAISE EXCEPTION 'account state % requires verified ownership', NEW.status USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
DROP TABLE oge.account_transitions;
