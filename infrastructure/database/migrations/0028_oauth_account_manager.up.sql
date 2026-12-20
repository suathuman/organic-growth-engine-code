-- OAuth lifecycle + Autonomous Account Manager. Secrets NEVER live here: every *_ref column is a Keychain reference
-- (keychain:oge/...). Every table carries tenant_id + brand_id (composite FKs, ENABLE + FORCE RLS, strict brand scoping).
SET search_path = oge, public;

-- ---- authorization attempts: single-use, expiring, bound to tenant+brand+platform(+run/account) ----
CREATE TABLE oge.oauth_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('instagram','tiktok','youtube','facebook')),
  provider text NOT NULL CHECK (provider IN ('meta_facebook','meta_instagram','google','tiktok')),
  purpose text NOT NULL CHECK (purpose IN ('connect','reauth')),
  capabilities text[] NOT NULL, requested_scopes text[] NOT NULL CHECK (cardinality(requested_scopes) > 0),
  redirect_uri text NOT NULL CHECK (redirect_uri ~ '^https?://'),
  run_id uuid, account_id uuid,
  state_hash char(64) NOT NULL UNIQUE CHECK (state_hash ~ '^[0-9a-f]{64}$'),      -- sha256 of the state nonce; the nonce itself is never stored
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','consumed','failed')),
  outcome text, connection_id uuid, consent_confirmed_at timestamptz,
  expires_at timestamptz NOT NULL, consumed_at timestamptz,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  CHECK (purpose <> 'reauth' OR account_id IS NOT NULL),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES oge.onboarding_runs(tenant_id, id)
);

-- ---- one grant per (brand, provider, provider user): token REFS, expiry, scopes, rotation version ----
CREATE TABLE oge.oauth_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('meta_facebook','meta_instagram','google','tiktok')),
  provider_user_id text NOT NULL CHECK (length(provider_user_id) BETWEEN 1 AND 128),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','reconnect_required','revoked')),
  reason text,
  access_token_ref text NOT NULL CHECK (access_token_ref ~ '^keychain:oge/[A-Za-z0-9/_.-]+$'),
  refresh_token_ref text CHECK (refresh_token_ref IS NULL OR refresh_token_ref ~ '^keychain:oge/[A-Za-z0-9/_.-]+$'),
  token_version int NOT NULL DEFAULT 1 CHECK (token_version > 0),
  access_expires_at timestamptz, refresh_expires_at timestamptz,         -- NULL = provider states no expiry
  granted_scopes text[] NOT NULL DEFAULT '{}', required_scopes text[] NOT NULL DEFAULT '{}', capabilities text[] NOT NULL DEFAULT '{}',
  last_refreshed_at timestamptz, last_error text, pending_selection jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, provider, provider_user_id),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
ALTER TABLE oge.oauth_states ADD CONSTRAINT oauth_states_connection_fk FOREIGN KEY (tenant_id, brand_id, connection_id) REFERENCES oge.oauth_connections(tenant_id, brand_id, id);

-- ---- which connection serves which account (+ the account's own derived token, e.g. a Facebook Page token) ----
CREATE TABLE oge.account_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, account_id uuid NOT NULL, connection_id uuid NOT NULL,
  derived_token_ref text CHECK (derived_token_ref IS NULL OR derived_token_ref ~ '^keychain:oge/[A-Za-z0-9/_.-]+$'),
  derived_version int NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, account_id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, connection_id) REFERENCES oge.oauth_connections(tenant_id, brand_id, id)
);

-- ---- desired vs provider-observed profile (readback-verified) ----
CREATE TABLE oge.account_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, account_id uuid NOT NULL,
  desired jsonb NOT NULL DEFAULT '{}', observed jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','synced','drift','failed')),
  drift text[] NOT NULL DEFAULT '{}', ui_required text[] NOT NULL DEFAULT '{}',
  last_synced_at timestamptz, verified_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, account_id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id)
);

-- ---- last health observation per account ----
CREATE TABLE oge.account_health (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, account_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('healthy','degraded','lost')),
  problems jsonb NOT NULL DEFAULT '[]', token_expires_at timestamptz, scope_drift text[] NOT NULL DEFAULT '{}',
  checked_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, account_id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id)
);

-- ---- route eligibility (e.g. Page creation by API is allowlisted per app by Meta — a HUMAN-recorded fact with evidence) ----
CREATE TABLE oge.account_route_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('facebook')),
  route text NOT NULL CHECK (route IN ('facebook_page_create')),
  allowlisted boolean NOT NULL, evidence_id uuid, valid_until timestamptz NOT NULL,
  recorded_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT allowlisted OR evidence_id IS NOT NULL),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id, evidence_id) REFERENCES oge.evidence_records(tenant_id, brand_id, id)
);

-- ---- API-route creation attempts: one per brand+platform+route unless the previous one definitively failed ----
CREATE TABLE oge.account_creation_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('facebook')), route text NOT NULL,
  status text NOT NULL DEFAULT 'started' CHECK (status IN ('started','created','unknown','failed')),
  subject_id text, detail text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE UNIQUE INDEX creation_one_open ON oge.account_creation_attempts(tenant_id, brand_id, platform, route) WHERE status IN ('started','created','unknown');

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['oauth_states','oauth_connections','account_credentials','account_profiles','account_health','account_route_capabilities','account_creation_attempts'] LOOP
    EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id))', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON oge.oauth_states, oge.oauth_connections, oge.account_credentials, oge.account_profiles, oge.account_health, oge.account_creation_attempts TO oge_app;
GRANT SELECT, INSERT ON oge.account_route_capabilities TO oge_app;

-- ---- guards ----
CREATE FUNCTION oge.oauth_state_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.brand_id <> OLD.brand_id OR NEW.platform <> OLD.platform OR NEW.provider <> OLD.provider OR NEW.purpose <> OLD.purpose
     OR NEW.state_hash <> OLD.state_hash OR NEW.expires_at <> OLD.expires_at OR NEW.requested_scopes <> OLD.requested_scopes OR NEW.redirect_uri <> OLD.redirect_uri
     OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    RAISE EXCEPTION 'oauth state identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF OLD.status <> 'pending' AND (NEW.status <> OLD.status OR NEW.consumed_at IS DISTINCT FROM OLD.consumed_at) THEN
    RAISE EXCEPTION 'oauth state is single-use' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE UPDATE ON oge.oauth_states FOR EACH ROW EXECUTE FUNCTION oge.oauth_state_guard();

CREATE FUNCTION oge.oauth_connection_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.brand_id <> OLD.brand_id OR NEW.provider <> OLD.provider OR NEW.provider_user_id <> OLD.provider_user_id THEN
    RAISE EXCEPTION 'oauth connection identity is immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.token_version < OLD.token_version THEN RAISE EXCEPTION 'token version never decreases' USING ERRCODE = 'insufficient_privilege'; END IF;
  NEW.updated_at := now(); RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE UPDATE ON oge.oauth_connections FOR EACH ROW EXECUTE FUNCTION oge.oauth_connection_guard();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.account_credentials FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.account_profiles FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.account_creation_attempts FOR EACH ROW EXECUTE FUNCTION oge.touch();

-- "the app is allowlisted for Page creation" is a fact a human obtained from Meta: only the operator role may record `allowlisted = true`.
CREATE FUNCTION oge.route_capability_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.allowlisted AND NOT oge.operator_session() THEN RAISE EXCEPTION 'recording an allowlisted route requires the oge_operator role' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT ON oge.account_route_capabilities FOR EACH ROW EXECUTE FUNCTION oge.route_capability_guard();
