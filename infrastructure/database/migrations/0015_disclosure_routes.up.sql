-- Directive 003 §2: AI-disclosure verification routes. Automatic completion of AI-labelled posts is allowed only on a route that
-- a live pilot has validated (consecutive verifier results that matched human confirmation); any disagreement suspends it.
SET search_path = oge, public;
CREATE TABLE oge.disclosure_routes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  platform text NOT NULL CHECK (platform IN ('instagram','tiktok','youtube','facebook')),
  route text NOT NULL CHECK (route IN ('graph_field','public_page_render')),
  api_version text NOT NULL, policy_version int NOT NULL,
  status text NOT NULL DEFAULT 'unvalidated' CHECK (status IN ('unvalidated','validated','suspended')),
  consecutive_agreements int NOT NULL DEFAULT 0, disagreements int NOT NULL DEFAULT 0,
  required_agreements int NOT NULL DEFAULT 5 CHECK (required_agreements >= 3),
  validated_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, platform, route, api_version, policy_version), UNIQUE (tenant_id, id)
);
CREATE TABLE oge.disclosure_checks (
  id bigserial PRIMARY KEY, tenant_id uuid NOT NULL, route_id uuid NOT NULL,
  publication_id uuid, page_id text NOT NULL, remote_id text NOT NULL, api_version text NOT NULL,
  verifier_result text NOT NULL CHECK (verifier_result IN ('present','absent','unknown')),
  human_result text CHECK (human_result IS NULL OR human_result IN ('present','absent')),
  evidence_sha256 char(64) NOT NULL, observed_label text, checked_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, route_id) REFERENCES oge.disclosure_routes(tenant_id, id)   -- tenant-composite (schema invariant)
);
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['disclosure_routes','disclosure_checks'] LOOP
  EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_ok(tenant_id, NULL)) WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session())', t);
END LOOP; END $$;
GRANT SELECT, INSERT, UPDATE ON oge.disclosure_routes TO oge_app; GRANT SELECT, INSERT ON oge.disclosure_checks TO oge_app;
GRANT UPDATE (human_result) ON oge.disclosure_checks TO oge_app;
GRANT USAGE ON SEQUENCE oge.disclosure_checks_id_seq TO oge_app;
