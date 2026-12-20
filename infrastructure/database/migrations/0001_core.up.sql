-- OGE core schema v1 (spec §3.1, §3.2, §4, §8.1, §12). Runs as oge_owner.
-- Every tenant-scoped table: ENABLE + FORCE ROW LEVEL SECURITY. App role oge_app is NOSUPERUSER NOBYPASSRLS and owns nothing.
-- No DELETE is granted to oge_app on any table. Money = bigint minor units + ISO 4217. Time = timestamptz (UTC).

CREATE SCHEMA oge AUTHORIZATION oge_owner;
GRANT USAGE ON SCHEMA oge TO oge_app;
SET search_path = oge, public;

-- ---------- tenant context ----------
CREATE FUNCTION oge.app_tenant() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION oge.app_brand() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.brand_id', true), '')::uuid $$;
-- Row visible iff same tenant AND (no brand narrowing OR row brand matches OR row is tenant-wide).
CREATE FUNCTION oge.scope_ok(t uuid, b uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT t IS NOT NULL AND t = oge.app_tenant() AND (oge.app_brand() IS NULL OR b IS NULL OR b = oge.app_brand()) $$;

CREATE FUNCTION oge.touch() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- ---------- reference: markets (global, read-only for app) ----------
CREATE TABLE oge.markets (
  id text PRIMARY KEY CHECK (id ~ '^[A-Z]{2}$'),
  name text NOT NULL,
  locales text[] NOT NULL CHECK (cardinality(locales) > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  timezones text[] NOT NULL CHECK (cardinality(timezones) > 0),
  policy_version int NOT NULL DEFAULT 1
);
INSERT INTO oge.markets VALUES
 ('US','United States','{en-US}','USD','{America/New_York,America/Los_Angeles}',1),
 ('GB','United Kingdom','{en-GB}','GBP','{Europe/London}',1),
 ('DE','Germany','{de-DE}','EUR','{Europe/Berlin}',1),
 ('FR','France','{fr-FR}','EUR','{Europe/Paris}',1),
 ('CH','Switzerland','{de-CH,fr-CH}','CHF','{Europe/Zurich}',1),
 ('CA','Canada','{en-CA,fr-CA}','CAD','{America/Toronto}',1);

-- ---------- tenants / brands ----------
CREATE TABLE oge.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  schema_version int NOT NULL DEFAULT 1
);
CREATE TABLE oge.brands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text NOT NULL,
  legal_country text REFERENCES oge.markets(id),           -- real owner country (may be null = unknown)
  default_currency char(3) NOT NULL CHECK (default_currency ~ '^[A-Z]{3}$'),
  timezone text NOT NULL,
  status text NOT NULL DEFAULT 'ONBOARDING' CHECK (status IN ('ONBOARDING','ACTIVE','PAUSED','ARCHIVED')),
  is_reference boolean NOT NULL DEFAULT false,              -- competitor/reference brand (e.g. Chase Heaven): never publishable
  revision int NOT NULL DEFAULT 1,
  schema_version int NOT NULL DEFAULT 1,
  trace_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug),
  UNIQUE (tenant_id, id)
);
CREATE TABLE oge.brand_markets (
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  market_id text NOT NULL REFERENCES oge.markets(id),
  content_locale text NOT NULL,
  display_currency char(3) NOT NULL,
  ships_to boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED','VALIDATED','PAUSED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, brand_id, market_id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);

-- ---------- evidence / product truth ----------
CREATE TABLE oge.evidence_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid,
  kind text NOT NULL CHECK (kind IN ('owner','rights','quality_independent','quality_technical','stock','fulfillment','policy','credential','product_claim','consent','label','research','other')),
  subject_type text NOT NULL,          -- what the evidence is about
  subject_ref text NOT NULL,           -- e.g. asset sha256, product id + revision
  sha256 char(64) CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  source text NOT NULL,
  verified_by text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('PASS','FAIL','UNKNOWN')),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz NOT NULL,     -- finite expiry required (regression: infinite expiration)
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_until > valid_from),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE TABLE oge.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  sku text NOT NULL,
  title text NOT NULL,
  category text NOT NULL,
  revision int NOT NULL DEFAULT 1 CHECK (revision > 0),
  price_minor bigint CHECK (price_minor IS NULL OR price_minor >= 0),
  currency char(3) CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  stock_state text NOT NULL DEFAULT 'UNKNOWN' CHECK (stock_state IN ('UNKNOWN','IN_STOCK','LOW','OUT_OF_STOCK','PREORDER')),
  fulfillment_state text NOT NULL DEFAULT 'UNKNOWN' CHECK (fulfillment_state IN ('UNKNOWN','READY','HOLD_FULFILLMENT')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((price_minor IS NULL) = (currency IS NULL)),
  UNIQUE (tenant_id, brand_id, sku),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.product_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  product_id uuid NOT NULL,
  product_revision int NOT NULL,
  claim text NOT NULL,
  status text NOT NULL DEFAULT 'unknown' CHECK (status IN ('verified','unknown','rejected')),
  requires_real_demo boolean NOT NULL DEFAULT false,
  evidence_ids uuid[] NOT NULL DEFAULT '{}',
  valid_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  allowed_for_marketing boolean GENERATED ALWAYS AS (status = 'verified' AND cardinality(evidence_ids) > 0) STORED,
  FOREIGN KEY (tenant_id, product_id) REFERENCES oge.products(tenant_id, id)
);

-- ---------- media (content-addressed) ----------
CREATE TABLE oge.media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  mime text NOT NULL,
  storage_key text NOT NULL,             -- relative path inside tenant-scoped store
  origin text NOT NULL CHECK (origin IN ('owned_footage','ai_generated','licensed','edited','fixture')),
  synthetic boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, sha256),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);

-- ---------- accounts / capabilities ----------
CREATE TABLE oge.account_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('instagram','tiktok','youtube')),
  provider_subject_id text NOT NULL,     -- immutable provider account/channel id (never display name)
  display_handle text,
  legal_country text REFERENCES oge.markets(id),
  status text NOT NULL DEFAULT 'ACCOUNT_INTENT' CHECK (status IN ('ACCOUNT_INTENT','ASSETS_PREPARED','ROUTE_SELECTED','SETUP_IN_PROGRESS','WAIT_VERIFICATION','OWNERSHIP_READBACK','OAUTH_CONNECTED','PROFILE_VERIFIED','READY_FOR_PILOT','ACTIVE','EXISTING_ACCOUNT_FOUND','UNKNOWN_CREATION','WAIT_USER','CONFLICT','RECONNECT','SUSPENDED','REVOKED','BLOCKED_POLICY')),
  permission_epoch int NOT NULL DEFAULT 1 CHECK (permission_epoch > 0),
  token_ref text CHECK (token_ref IS NULL OR token_ref ~ '^keychain:oge/[A-Za-z0-9/_.-]+$'),
  challenge_open boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, platform, provider_subject_id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.capability_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  account_id uuid NOT NULL,
  provider text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('instagram','tiktok','youtube')),
  operation text NOT NULL CHECK (operation IN ('publish_short_video','schedule','profile_update','read_metrics','read_comments','reply_comment','cancel_schedule')),
  api_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('DESIGNED','DOC_VERIFIED','REFERENCE_TESTED','SANDBOX_VERIFIED','LIVE_VERIFIED','OPERATIONAL','BLOCKED','UNKNOWN')),
  allowed_automation text NOT NULL DEFAULT 'unknown' CHECK (allowed_automation IN ('true','false','unknown')),
  own_brand_label_supported text NOT NULL DEFAULT 'unknown' CHECK (own_brand_label_supported IN ('true','false','unknown')),
  ai_label_supported text NOT NULL DEFAULT 'unknown' CHECK (ai_label_supported IN ('true','false','unknown')),
  markets text[] NOT NULL DEFAULT '{}',
  supported_formats text[] NOT NULL DEFAULT '{}',
  paid boolean NOT NULL,
  policy_version int NOT NULL,
  revision int NOT NULL DEFAULT 1,
  valid_until timestamptz NOT NULL,
  evidence_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, account_id, provider, operation, revision),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES oge.account_registry(tenant_id, id)
);

-- ---------- guardian ----------
CREATE TABLE oge.policy_versions (
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  version int NOT NULL CHECK (version > 0),
  digest char(64) NOT NULL,
  body jsonb NOT NULL,
  active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, version)
);
CREATE TABLE oge.permission_scopes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  account_id uuid,
  principal text NOT NULL,
  operation text NOT NULL,
  autonomy_class text NOT NULL CHECK (autonomy_class IN ('A0','A1','A2','A3')),   -- A4 is never grantable
  allowed_providers text[] NOT NULL,
  max_amount_minor bigint NOT NULL DEFAULT 0 CHECK (max_amount_minor >= 0),
  currency char(3),
  rate_limit_per_day int CHECK (rate_limit_per_day IS NULL OR rate_limit_per_day > 0),
  markets text[] NOT NULL DEFAULT '{}',
  permission_epoch int NOT NULL,
  policy_version int NOT NULL,
  approved_by text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.stops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid,                        -- NULL = global stop (set only via oge.global_stop())
  level text NOT NULL CHECK (level IN ('global','tenant','brand','account','campaign','task')),
  target_id uuid,
  reason text NOT NULL,
  requested_by text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz,
  CHECK ((level = 'global') = (tenant_id IS NULL)),
  CHECK (level IN ('global','tenant') OR target_id IS NOT NULL)
);

-- ---------- durable tasks ----------
CREATE SEQUENCE oge.fencing_seq AS bigint;
CREATE TABLE oge.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid,
  kind text NOT NULL,
  state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('PLANNED','QUEUED','CLAIMED','PREFLIGHT','RUNNING','WAIT_REMOTE','VERIFYING','SUCCEEDED','WAIT_AUTH','WAIT_USER','WAIT_BUDGET','WAIT_QUOTA','WAIT_DEPENDENCY','WAIT_WINDOW','UNKNOWN_REMOTE','RETRYABLE','FAILED_TERMINAL','QUARANTINED','CANCEL_REQUESTED','CANCELED_CONFIRMED','DEAD_LETTER')),
  idempotency_key char(64) NOT NULL CHECK (idempotency_key ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL,
  payload_sha256 char(64) NOT NULL,
  autonomy_class text NOT NULL CHECK (autonomy_class IN ('A0','A1','A2','A3')),
  campaign_id uuid,
  priority int NOT NULL DEFAULT 100,
  run_after timestamptz NOT NULL DEFAULT now(),
  deadline timestamptz,
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  lease_owner text,
  lease_expires_at timestamptz,
  fencing_token bigint,
  result jsonb,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, id)
);
CREATE INDEX jobs_claimable ON oge.jobs (tenant_id, priority, run_after) WHERE state IN ('QUEUED','RETRYABLE');
CREATE INDEX jobs_lease ON oge.jobs (lease_expires_at) WHERE state IN ('CLAIMED','PREFLIGHT','RUNNING');
CREATE TABLE oge.job_attempts (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  job_id uuid NOT NULL,
  attempt_no int NOT NULL,
  fencing_token bigint NOT NULL,
  worker_id text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome text,
  error text,
  FOREIGN KEY (tenant_id, job_id) REFERENCES oge.jobs(tenant_id, id)
);

-- ---------- outbox / inbox ----------
CREATE TABLE oge.outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  job_id uuid,
  logical_effect_key char(64) NOT NULL,
  provider text NOT NULL,
  operation text NOT NULL,
  payload jsonb NOT NULL,
  payload_sha256 char(64) NOT NULL,
  budget_reservation_id uuid,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','IN_FLIGHT','ACKNOWLEDGED','UNKNOWN_REMOTE','REJECTED','VERIFIED','QUARANTINED')),
  fencing_token bigint,
  remote_id text,
  remote_status text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, logical_effect_key)
);
CREATE TABLE oge.inbox (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  provider text NOT NULL,
  provider_account_ref text NOT NULL,   -- e.g. shop domain / immutable provider subject
  event_id text NOT NULL,
  topic text NOT NULL,
  body_sha256 char(64) NOT NULL,
  body bytea NOT NULL,
  status text NOT NULL CHECK (status IN ('ACCEPTED','QUARANTINED')),
  reason text,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, provider_account_ref, event_id, body_sha256)
);
CREATE UNIQUE INDEX inbox_one_accepted ON oge.inbox (tenant_id, provider, provider_account_ref, event_id) WHERE status = 'ACCEPTED';

-- ---------- budget (hierarchical, atomic) ----------
CREATE TABLE oge.budget_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  parent_id uuid REFERENCES oge.budget_accounts(id),
  scope_kind text NOT NULL CHECK (scope_kind IN ('overall','provider','brand','campaign','job')),
  scope_ref text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  limit_minor bigint NOT NULL CHECK (limit_minor >= 0),
  reserved_minor bigint NOT NULL DEFAULT 0 CHECK (reserved_minor >= 0),
  settled_minor bigint NOT NULL DEFAULT 0 CHECK (settled_minor >= 0),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  CHECK (period_end > period_start),
  CHECK (reserved_minor + settled_minor <= limit_minor),
  CHECK ((scope_kind = 'overall') = (parent_id IS NULL)),
  UNIQUE (tenant_id, scope_kind, scope_ref, period_start)
);
CREATE TABLE oge.budget_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  leaf_account_id uuid NOT NULL REFERENCES oge.budget_accounts(id),
  idempotency_key char(64) NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  state text NOT NULL DEFAULT 'RESERVED' CHECK (state IN ('RESERVED','SETTLED','RELEASED')),
  settled_minor bigint CHECK (settled_minor IS NULL OR settled_minor >= 0),
  provider_usage_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE TABLE oge.budget_ledger (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  reservation_id uuid NOT NULL REFERENCES oge.budget_reservations(id),
  kind text NOT NULL CHECK (kind IN ('RESERVE','SETTLE','RELEASE')),
  amount_minor bigint NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

-- ---------- publishing ----------
CREATE TABLE oge.publication_manifests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  logical_effect_key char(64) NOT NULL,
  revision int NOT NULL CHECK (revision > 0),
  canonical text NOT NULL,               -- canonical JSON (exact bytes signed)
  digest char(64) NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, logical_effect_key, revision),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  manifest_id uuid NOT NULL,
  manifest_digest char(64) NOT NULL,
  scope_id uuid NOT NULL,
  permission_epoch int NOT NULL,
  policy_version int NOT NULL,
  signature char(64) NOT NULL,
  approved_by text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  FOREIGN KEY (tenant_id, manifest_id) REFERENCES oge.publication_manifests(tenant_id, id),
  FOREIGN KEY (tenant_id, scope_id) REFERENCES oge.permission_scopes(tenant_id, id)
);
CREATE TABLE oge.publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  manifest_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','QA_READY','RELEASED','LOCAL_SCHEDULED','PREFLIGHT','IN_FLIGHT','ACKNOWLEDGED','UNKNOWN_REMOTE','REMOTE_PROCESSING','REMOTE_SCHEDULED','PUBLIC_VERIFIED','PRIVATE_VERIFIED','REJECTED','QUARANTINED','CANCEL_REQUESTED','CANCELED_CONFIRMED','CANCEL_UNCERTAIN','ALREADY_PUBLIC')),
  remote_id text,
  observed_visibility text,
  observed_labels jsonb,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, manifest_id),
  FOREIGN KEY (tenant_id, manifest_id) REFERENCES oge.publication_manifests(tenant_id, id)
);

-- ---------- research (Apify + coverage registry, §7, §8) ----------
CREATE TABLE oge.actor_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  actor_id text NOT NULL,                 -- e.g. apify/instagram-reel-scraper
  pinned_build text,
  pricing_model text NOT NULL DEFAULT 'unknown' CHECK (pricing_model IN ('PAY_PER_EVENT','PAY_PER_RESULT','FLAT','COMPUTE','unknown')),
  max_cost_minor bigint CHECK (max_cost_minor IS NULL OR max_cost_minor >= 0),
  permitted_uses text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'DESIGNED',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, actor_id, pinned_build)
);
CREATE TABLE oge.actor_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid,
  actor_registry_id uuid NOT NULL REFERENCES oge.actor_registry(id),
  remote_run_id text,
  remote_dataset_id text,
  input_sha256 char(64) NOT NULL,
  input jsonb NOT NULL,
  budget_reservation_id uuid,
  status text NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED','SUBMITTED','RUNNING','SUCCEEDED','FAILED','TIMED_OUT','ABORTED','UNKNOWN_REMOTE')),
  pagination_checkpoint jsonb,
  items_seen int NOT NULL DEFAULT 0,
  items_valid int NOT NULL DEFAULT 0,
  items_quarantined int NOT NULL DEFAULT 0,
  inventory_complete boolean NOT NULL DEFAULT false,   -- incomplete run != complete inventory
  cost_settled_minor bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE oge.raw_records (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  actor_run_id uuid NOT NULL REFERENCES oge.actor_runs(id),
  platform text NOT NULL,
  external_id text NOT NULL,
  content_sha256 char(64) NOT NULL,
  body jsonb NOT NULL,
  retrieved_at timestamptz NOT NULL,
  source_url text,
  UNIQUE (tenant_id, actor_run_id, platform, external_id, content_sha256)
);
CREATE TABLE oge.research_inventory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  brand_id uuid,                          -- reference brand row for competitors
  platform text NOT NULL,
  external_id text NOT NULL,
  source_url text,
  cutoff_at timestamptz NOT NULL,
  coverage_status text NOT NULL DEFAULT 'DISCOVERED' CHECK (coverage_status IN ('DISCOVERED','METADATA_ONLY','TRANSCRIPT_ONLY','PARTIAL_AV','FULL_AV_REVIEW','INACCESSIBLE','RIGHTS_RESTRICTED','DELETED','UNKNOWN')),
  duration_ms int CHECK (duration_ms IS NULL OR duration_ms > 0),
  has_audio text NOT NULL DEFAULT 'unknown' CHECK (has_audio IN ('true','false','unknown')),
  published_at timestamptz,
  rights_note text,
  missing_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, platform, external_id, cutoff_at)
);
CREATE TABLE oge.research_segments (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  inventory_id uuid NOT NULL REFERENCES oge.research_inventory(id),
  modality text NOT NULL CHECK (modality IN ('visual','audio','ocr','transcript')),
  start_ms int NOT NULL CHECK (start_ms >= 0),
  end_ms int NOT NULL,
  label text,
  analysis jsonb,
  reviewer text NOT NULL,
  model_version text,
  confidence numeric(4,3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  CHECK (end_ms > start_ms)
);
CREATE TABLE oge.post_snapshots (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  platform text NOT NULL,
  external_id text NOT NULL,
  observed_at timestamptz NOT NULL,
  metric text NOT NULL,                   -- e.g. views, likes, comments
  metric_definition text NOT NULL,        -- provider definition/version
  value bigint CHECK (value IS NULL OR value >= 0),   -- NULL = not exposed (never 0)
  null_reason text CHECK ((value IS NULL) = (null_reason IS NOT NULL)),
  actor_run_id uuid REFERENCES oge.actor_runs(id),
  UNIQUE (tenant_id, platform, external_id, metric, observed_at)
);

-- ---------- audit (append-only) ----------
CREATE TABLE oge.audit_events (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  brand_id uuid,
  actor text NOT NULL,
  action text NOT NULL,
  object_type text NOT NULL,
  object_id text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  trace_id uuid,
  at timestamptz NOT NULL DEFAULT now()
);

-- ---------- touch triggers ----------
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.tenants FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.brands FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.products FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.account_registry FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.jobs FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.outbox FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.budget_reservations FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.publications FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.actor_runs FOR EACH ROW EXECUTE FUNCTION oge.touch();
CREATE TRIGGER t_touch BEFORE UPDATE ON oge.research_inventory FOR EACH ROW EXECUTE FUNCTION oge.touch();

-- Immutable rows: manifests, approvals, ledger, audit, inbox bodies, snapshots, evidence.
CREATE FUNCTION oge.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION 'immutable table %', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege'; END $$;
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.publication_manifests FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.approvals FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.budget_ledger FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.audit_events FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.post_snapshots FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.evidence_records FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();
CREATE TRIGGER t_immutable BEFORE UPDATE OR DELETE ON oge.raw_records FOR EACH ROW EXECUTE FUNCTION oge.forbid_mutation();

-- ---------- RLS ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['brands','brand_markets','evidence_records','products','product_claims','media_assets','account_registry',
    'capability_registry','permission_scopes','jobs','job_attempts','outbox','publication_manifests','approvals','publications',
    'actor_runs','research_inventory','audit_events']
  LOOP
    EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
  -- tables with brand_id column
  FOREACH t IN ARRAY ARRAY['brands','brand_markets','evidence_records','products','product_claims','media_assets','account_registry',
    'capability_registry','permission_scopes','jobs','outbox','publication_manifests','approvals','publications','actor_runs','research_inventory','audit_events']
  LOOP
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_ok(tenant_id, %s)) WITH CHECK (oge.scope_ok(tenant_id, %s))',
      t, CASE WHEN t = 'brands' THEN 'id' ELSE 'brand_id' END, CASE WHEN t = 'brands' THEN 'id' ELSE 'brand_id' END);
  END LOOP;
  CREATE POLICY p_scope ON oge.job_attempts USING (oge.scope_ok(tenant_id, NULL)) WITH CHECK (oge.scope_ok(tenant_id, NULL));
  -- tenant-only tables
  FOREACH t IN ARRAY ARRAY['tenants','policy_versions','inbox','budget_accounts','budget_reservations','budget_ledger','actor_registry','raw_records','research_segments','post_snapshots']
  LOOP
    EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_ok(%s, NULL)) WITH CHECK (oge.scope_ok(%s, NULL))',
      t, CASE WHEN t = 'tenants' THEN 'id' ELSE 'tenant_id' END, CASE WHEN t = 'tenants' THEN 'id' ELSE 'tenant_id' END);
  END LOOP;
END $$;
-- stops: tenants see global stops + their own; app may insert only tenant-level (global via SECURITY DEFINER fn).
ALTER TABLE oge.stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE oge.stops FORCE ROW LEVEL SECURITY;
CREATE POLICY p_read ON oge.stops FOR SELECT USING (tenant_id IS NULL OR tenant_id = oge.app_tenant());
CREATE POLICY p_write ON oge.stops FOR INSERT WITH CHECK (tenant_id IS NOT NULL AND tenant_id = oge.app_tenant());
CREATE POLICY p_update ON oge.stops FOR UPDATE USING (tenant_id IS NOT NULL AND tenant_id = oge.app_tenant());
-- owner-only bypass for global emergency stop (scoped, audited by caller).
CREATE POLICY p_owner_global ON oge.stops FOR ALL TO oge_owner USING (true) WITH CHECK (true);

CREATE FUNCTION oge.global_stop(p_reason text, p_by text) RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = oge, pg_temp AS
$$ INSERT INTO oge.stops(tenant_id, level, reason, requested_by) VALUES (NULL, 'global', p_reason, p_by) RETURNING id $$;
REVOKE ALL ON FUNCTION oge.global_stop(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oge.global_stop(text, text) TO oge_app;

-- Tenant creation is a bootstrap operation (owner), exposed via definer fn so app cannot read other tenants.
CREATE FUNCTION oge.create_tenant(p_name text) RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = oge, pg_temp AS
$$ INSERT INTO oge.tenants(name) VALUES (p_name) RETURNING id $$;
CREATE POLICY p_owner_bootstrap ON oge.tenants FOR INSERT TO oge_owner WITH CHECK (true);
CREATE POLICY p_owner_bootstrap_read ON oge.tenants FOR SELECT TO oge_owner USING (true);
REVOKE ALL ON FUNCTION oge.create_tenant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oge.create_tenant(text) TO oge_app;

-- ---------- grants (no DELETE anywhere) ----------
GRANT SELECT ON oge.markets TO oge_app;
GRANT SELECT, UPDATE ON oge.tenants TO oge_app;
GRANT SELECT, INSERT, UPDATE ON oge.brands, oge.brand_markets, oge.products, oge.product_claims, oge.media_assets,
  oge.account_registry, oge.capability_registry, oge.permission_scopes, oge.stops, oge.jobs, oge.job_attempts, oge.outbox,
  oge.publications, oge.budget_reservations, oge.actor_registry, oge.actor_runs, oge.research_inventory, oge.policy_versions TO oge_app;
GRANT SELECT, INSERT ON oge.evidence_records, oge.publication_manifests, oge.approvals, oge.budget_ledger, oge.audit_events,
  oge.inbox, oge.raw_records, oge.research_segments, oge.post_snapshots TO oge_app;
GRANT SELECT, INSERT, UPDATE ON oge.budget_accounts TO oge_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA oge TO oge_app;
GRANT EXECUTE ON FUNCTION oge.app_tenant(), oge.app_brand(), oge.scope_ok(uuid, uuid) TO oge_app;
