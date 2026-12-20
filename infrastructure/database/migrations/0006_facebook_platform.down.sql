SET search_path = oge, public;
ALTER TABLE oge.outbox DROP COLUMN remote_handle;
DROP TABLE oge.account_links;
ALTER TABLE oge.account_registry DROP CONSTRAINT account_ownership_complete, DROP CONSTRAINT account_ownership_evidence_tb_fk,
  DROP COLUMN permissions_checked_at, DROP COLUMN granted_permissions, DROP COLUMN ownership_evidence_id, DROP COLUMN ownership_verified_at, DROP COLUMN owner_business_ref;
ALTER TABLE oge.evidence_records DROP CONSTRAINT evidence_records_tbi_key;
ALTER TABLE oge.capability_registry DROP CONSTRAINT capability_registry_operation_check;
ALTER TABLE oge.capability_registry ADD CONSTRAINT capability_registry_operation_check CHECK (operation IN ('publish_short_video','schedule','profile_update','read_metrics','read_comments','reply_comment','cancel_schedule'));
ALTER TABLE oge.capability_registry DROP CONSTRAINT capability_registry_platform_check;
ALTER TABLE oge.capability_registry ADD CONSTRAINT capability_registry_platform_check CHECK (platform IN ('instagram','tiktok','youtube'));
ALTER TABLE oge.account_registry DROP CONSTRAINT account_registry_platform_check;
ALTER TABLE oge.account_registry ADD CONSTRAINT account_registry_platform_check CHECK (platform IN ('instagram','tiktok','youtube'));
