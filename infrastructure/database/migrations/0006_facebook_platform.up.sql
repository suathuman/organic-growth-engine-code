-- Extension 001: Facebook Pages/Reels as a first-class fourth platform (no parallel security model — same RLS, FKs, outbox).
SET search_path = oge, public;
ALTER TABLE oge.account_registry DROP CONSTRAINT account_registry_platform_check;
ALTER TABLE oge.account_registry ADD CONSTRAINT account_registry_platform_check CHECK (platform IN ('instagram','tiktok','youtube','facebook'));
ALTER TABLE oge.capability_registry DROP CONSTRAINT capability_registry_platform_check;
ALTER TABLE oge.capability_registry ADD CONSTRAINT capability_registry_platform_check CHECK (platform IN ('instagram','tiktok','youtube','facebook'));
ALTER TABLE oge.capability_registry DROP CONSTRAINT capability_registry_operation_check;
ALTER TABLE oge.capability_registry ADD CONSTRAINT capability_registry_operation_check CHECK (operation IN
  ('publish_short_video','schedule','profile_update','read_metrics','read_comments','reply_comment','hide_comment','cancel_schedule'));

-- Ownership + permission readback for every account (Page ID / IG user id / channel id is provider_subject_id).
-- Evidence must be of the SAME brand (composite FK), so a Page cannot be "verified" with another brand's evidence.
ALTER TABLE oge.evidence_records ADD CONSTRAINT evidence_records_tbi_key UNIQUE (tenant_id, brand_id, id);
ALTER TABLE oge.account_registry
  ADD COLUMN owner_business_ref text CHECK (owner_business_ref IS NULL OR owner_business_ref ~ '^[0-9]{5,25}$'),  -- Meta Business Portfolio id
  ADD COLUMN ownership_verified_at timestamptz,
  ADD COLUMN ownership_evidence_id uuid,
  ADD COLUMN granted_permissions text[] NOT NULL DEFAULT '{}',
  ADD COLUMN permissions_checked_at timestamptz,
  ADD CONSTRAINT account_ownership_evidence_tb_fk FOREIGN KEY (tenant_id, brand_id, ownership_evidence_id) REFERENCES oge.evidence_records(tenant_id, brand_id, id),
  ADD CONSTRAINT account_ownership_complete CHECK ((ownership_verified_at IS NULL) = (ownership_evidence_id IS NULL));

-- Cross-account automatic sharing (e.g. Instagram → Facebook via Accounts Center). 'unknown' is never treated as 'false'.
CREATE TABLE oge.account_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  source_account_id uuid NOT NULL,
  target_account_id uuid NOT NULL,
  link_kind text NOT NULL CHECK (link_kind IN ('auto_crosspost')),
  state text NOT NULL DEFAULT 'unknown' CHECK (state IN ('true','false','unknown')),
  evidence_id uuid,
  observed_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_account_id <> target_account_id),
  CHECK (state <> 'false' OR evidence_id IS NOT NULL),            -- "off" must be evidenced (screenshot/readback record)
  UNIQUE (tenant_id, source_account_id, target_account_id, link_kind),
  FOREIGN KEY (tenant_id, brand_id, source_account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, target_account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, evidence_id) REFERENCES oge.evidence_records(tenant_id, brand_id, id)
);
ALTER TABLE oge.account_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE oge.account_links FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.account_links USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id));
GRANT SELECT, INSERT ON oge.account_links TO oge_app;
GRANT UPDATE (state, evidence_id, observed_at) ON oge.account_links TO oge_app;

-- Durable remote handle (e.g. Facebook video_id from upload_phase=start) recorded BEFORE the effectful call, so an
-- ambiguous FINISH can be reconciled by readback of that exact object instead of guessing.
ALTER TABLE oge.outbox ADD COLUMN remote_handle text CHECK (remote_handle IS NULL OR length(remote_handle) BETWEEN 1 AND 128);
