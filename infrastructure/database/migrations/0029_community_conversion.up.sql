-- Autonomous Community & Conversion Engine + Product Link & Conversion Router (2026-11-29).
-- Same security model as the rest: tenant+brand RLS (scope_strict, FORCE), tenant-composite FKs, no DELETE for oge_app.
-- Authority rules enforced IN THE DATABASE (not by the worker):
--   * widening what the engine may do on its own (enable auto replies, authorise classes, private replies, profile-link claim,
--     discount codes) is an operator act (oge_operator role, 0025). Narrowing (disable) stays open to the worker (safety direction).
--   * product-link destinations, routes, discount codes, approved knowledge and escalation resolution are operator acts.
--   * a destination host belongs to exactly ONE brand, globally (a link can never point at another brand's store).
SET search_path = oge, public;

-- ============ policy (the standing, operator-granted scope for autonomous community replies) ============
CREATE TABLE oge.community_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, account_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  auto_classes text[] NOT NULL DEFAULT '{}',          -- classes the engine may answer without a human
  authorized_until timestamptz,                        -- required while enabled (scopes expire)
  approved_by text,
  private_reply_enabled boolean NOT NULL DEFAULT false,   -- UNVERIFIED platform rules -> off until confirmed + enabled by the operator
  profile_link_set boolean NOT NULL DEFAULT false,        -- operator-confirmed: the profile link points at the brand store
  allow_discount_codes boolean NOT NULL DEFAULT false,
  criticism_ack_enabled boolean NOT NULL DEFAULT false,   -- generic constructive acknowledgement (no facts) for legitimate criticism
  daily_reply_cap int NOT NULL DEFAULT 30 CHECK (daily_reply_cap BETWEEN 0 AND 1000),
  hourly_reply_cap int NOT NULL DEFAULT 10 CHECK (hourly_reply_cap BETWEEN 0 AND 200),
  link_cooldown_days int NOT NULL DEFAULT 7 CHECK (link_cooldown_days BETWEEN 0 AND 365),
  min_confidence_bp int NOT NULL DEFAULT 7000 CHECK (min_confidence_bp BETWEEN 0 AND 10000),
  reply_languages text[] NOT NULL DEFAULT '{en}',
  brand_voice jsonb NOT NULL DEFAULT '{}',
  revision int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT enabled OR (authorized_until IS NOT NULL AND approved_by IS NOT NULL)),
  UNIQUE (tenant_id, brand_id, account_id),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id)
);
CREATE FUNCTION oge.community_policy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE widened boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    widened := NEW.enabled OR cardinality(NEW.auto_classes) > 0 OR NEW.private_reply_enabled OR NEW.profile_link_set OR NEW.allow_discount_codes OR NEW.criticism_ack_enabled;
  ELSE
    IF NEW.account_id <> OLD.account_id OR NEW.brand_id <> OLD.brand_id THEN RAISE EXCEPTION 'policy identity is immutable'; END IF;
    widened := (NEW.enabled AND NOT OLD.enabled) OR NOT (NEW.auto_classes <@ OLD.auto_classes) OR (NEW.private_reply_enabled AND NOT OLD.private_reply_enabled)
      OR (NEW.profile_link_set AND NOT OLD.profile_link_set) OR (NEW.allow_discount_codes AND NOT OLD.allow_discount_codes) OR (NEW.criticism_ack_enabled AND NOT OLD.criticism_ack_enabled)
      OR NEW.daily_reply_cap > OLD.daily_reply_cap OR NEW.hourly_reply_cap > OLD.hourly_reply_cap OR NEW.min_confidence_bp < OLD.min_confidence_bp
      OR (NEW.authorized_until IS DISTINCT FROM OLD.authorized_until AND NEW.authorized_until > coalesce(OLD.authorized_until, '-infinity'))
      OR NEW.link_cooldown_days < OLD.link_cooldown_days OR NOT (NEW.reply_languages <@ OLD.reply_languages)
      OR NEW.brand_voice IS DISTINCT FROM OLD.brand_voice;
    NEW.updated_at := now(); NEW.revision := OLD.revision + 1;
  END IF;
  IF widened AND NOT oge.operator_session() THEN RAISE EXCEPTION 'widening community autonomy requires the oge_operator role'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.community_policies FOR EACH ROW EXECUTE FUNCTION oge.community_policy_guard();

-- ============ events (normalised comments; PII-minimal: pseudonymous author hash, never handles) ============
CREATE TABLE oge.community_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  account_id uuid,                                     -- NULL while quarantined as misrouted
  platform text NOT NULL CHECK (platform IN ('instagram','tiktok','youtube','facebook')),
  account_ref text NOT NULL CHECK (length(account_ref) BETWEEN 1 AND 128),     -- provider account id as reported by the event
  provider_event_id text NOT NULL CHECK (length(provider_event_id) BETWEEN 1 AND 256),
  post_ref text CHECK (post_ref IS NULL OR length(post_ref) <= 256),
  parent_ref text CHECK (parent_ref IS NULL OR length(parent_ref) <= 256),
  thread_ref text CHECK (thread_ref IS NULL OR length(thread_ref) <= 256),
  author_hash char(64) CHECK (author_hash IS NULL OR author_hash ~ '^[0-9a-f]{64}$'),
  is_own boolean NOT NULL DEFAULT false,               -- our own reply echoed back (never triaged)
  text text NOT NULL CHECK (length(text) <= 4000),
  text_sha256 char(64) NOT NULL CHECK (text_sha256 ~ '^[0-9a-f]{64}$'),
  lang text, market text,
  source text NOT NULL CHECK (source IN ('webhook','poll')),
  event_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  revision int NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'NEW' CHECK (state IN ('NEW','QUARANTINED','CLASSIFIED','DECIDED','HANDLED','IGNORED','REMOVED')),
  quarantine_reason text,
  primary_class text, labels text[] NOT NULL DEFAULT '{}', confidence_bp int CHECK (confidence_bp IS NULL OR confidence_bp BETWEEN 0 AND 10000),
  classifier_version text, signals jsonb NOT NULL DEFAULT '{}', classified_at timestamptz,
  CHECK ((state = 'QUARANTINED') = (quarantine_reason IS NOT NULL)),
  CHECK (account_id IS NOT NULL OR state = 'QUARANTINED'),
  UNIQUE (tenant_id, brand_id, platform, account_ref, provider_event_id),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id)
);
CREATE INDEX community_events_work ON oge.community_events (tenant_id, brand_id, state, received_at);
CREATE INDEX community_events_thread ON oge.community_events (tenant_id, brand_id, platform, thread_ref);
CREATE INDEX community_events_author ON oge.community_events (tenant_id, brand_id, platform, author_hash, received_at);
CREATE FUNCTION oge.community_event_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.platform <> OLD.platform OR NEW.account_ref <> OLD.account_ref OR NEW.provider_event_id <> OLD.provider_event_id OR NEW.brand_id <> OLD.brand_id
       OR NEW.author_hash IS DISTINCT FROM OLD.author_hash OR NEW.is_own <> OLD.is_own OR NEW.source <> OLD.source THEN RAISE EXCEPTION 'community event identity is immutable'; END IF;
    IF OLD.state = 'REMOVED' AND NEW.state <> 'REMOVED' THEN RAISE EXCEPTION 'a removed comment cannot be resurrected'; END IF;
    IF OLD.state = 'QUARANTINED' AND NEW.state <> 'QUARANTINED' THEN RAISE EXCEPTION 'quarantined events stay quarantined (re-ingest under the right brand)'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.community_events FOR EACH ROW EXECUTE FUNCTION oge.community_event_guard();

-- ============ decisions (one per event) + escalations ============
CREATE TABLE oge.community_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, account_id uuid NOT NULL, event_id uuid NOT NULL,
  platform text NOT NULL,
  action text NOT NULL CHECK (action IN ('reply','private_reply','escalate','hide','leave')),
  reason text NOT NULL,
  policy_revision int,
  reply_text text CHECK (reply_text IS NULL OR length(reply_text) <= 4000),
  reply_lang text,
  facts jsonb NOT NULL DEFAULT '{}',                   -- verified facts used (checkable against the DB)
  link_id uuid,
  verifier jsonb NOT NULL DEFAULT '{}',
  generation jsonb NOT NULL DEFAULT '{}',              -- {mode:'template'|'llm', model, promptSha256, costMinor}
  state text NOT NULL DEFAULT 'PLANNED' CHECK (state IN ('PLANNED','REJECTED','QUEUED','SENT','UNKNOWN_REMOTE','FAILED','HELD','NOOP')),
  outbox_key char(64),
  remote_id text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, event_id),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, event_id) REFERENCES oge.community_events(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id)
);
CREATE INDEX community_decisions_cap ON oge.community_decisions (tenant_id, account_id, created_at) WHERE state IN ('QUEUED','SENT','UNKNOWN_REMOTE');
CREATE TABLE oge.community_escalations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, event_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('medical_legal','safety','complaint','sensitive','low_confidence','verifier_rejected','criticism_review','unverified_platform','held_send','other')),
  severity text NOT NULL DEFAULT 'normal' CHECK (severity IN ('low','normal','high','critical')),
  summary text NOT NULL CHECK (length(summary) <= 500),
  draft_reply text CHECK (draft_reply IS NULL OR length(draft_reply) <= 4000),
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','RESOLVED','DISMISSED')),
  resolved_by text, resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, event_id, category),
  FOREIGN KEY (tenant_id, brand_id, event_id) REFERENCES oge.community_events(tenant_id, brand_id, id)
);
CREATE FUNCTION oge.community_escalation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.event_id <> OLD.event_id OR NEW.category <> OLD.category THEN RAISE EXCEPTION 'escalation identity is immutable'; END IF;
    IF NEW.state <> OLD.state AND NOT oge.operator_session() THEN RAISE EXCEPTION 'resolving an escalation is a human act (oge_operator role)'; END IF;
    IF OLD.state <> 'OPEN' AND NEW.state <> OLD.state THEN RAISE EXCEPTION 'closed escalations stay closed'; END IF;
  ELSIF NEW.state <> 'OPEN' THEN RAISE EXCEPTION 'escalations are created OPEN'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.community_escalations FOR EACH ROW EXECUTE FUNCTION oge.community_escalation_guard();

-- ============ per-user state (opt-out, link cool-down, one private reply) ============
CREATE TABLE oge.community_user_state (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  platform text NOT NULL, author_hash char(64) NOT NULL CHECK (author_hash ~ '^[0-9a-f]{64}$'),
  opted_out boolean NOT NULL DEFAULT false, opted_out_at timestamptz,
  last_link_at timestamptz, links_sent int NOT NULL DEFAULT 0,
  last_reply_at timestamptz, replies_sent int NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, platform, author_hash),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE FUNCTION oge.community_user_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.opted_out AND NOT NEW.opted_out AND NOT oge.operator_session() THEN RAISE EXCEPTION 'an opt-out is reversed only by an operator'; END IF;
  NEW.updated_at := now(); RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.community_user_state FOR EACH ROW EXECUTE FUNCTION oge.community_user_guard();

-- ============ knowledge (shipping/returns policy, FAQ). Only APPROVED rows are ever used in a reply ============
CREATE TABLE oge.community_knowledge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('shipping_policy','returns_policy','faq','brand_fact')),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 120),
  market text REFERENCES oge.markets(id), lang text,
  question text, answer text NOT NULL CHECK (length(answer) BETWEEN 1 AND 1500),
  source text NOT NULL CHECK (source IN ('operator','mined')),
  status text NOT NULL DEFAULT 'CANDIDATE' CHECK (status IN ('CANDIDATE','APPROVED','REJECTED','RETIRED')),
  support_count int NOT NULL DEFAULT 1, evidence_event_ids uuid[] NOT NULL DEFAULT '{}',
  approved_by text, approved_at timestamptz, valid_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'APPROVED') = (approved_by IS NOT NULL AND approved_at IS NOT NULL) OR status IN ('REJECTED','RETIRED')),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE UNIQUE INDEX community_knowledge_key ON oge.community_knowledge (tenant_id, brand_id, kind, key, coalesce(market, ''), coalesce(lang, '')) WHERE status IN ('CANDIDATE','APPROVED');
CREATE FUNCTION oge.community_knowledge_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'APPROVED' AND (TG_OP = 'INSERT' OR OLD.status <> 'APPROVED' OR NEW.answer <> OLD.answer) AND NOT oge.operator_session() THEN
    RAISE EXCEPTION 'approving community knowledge is a human act (oge_operator role)'; END IF;
  IF TG_OP = 'INSERT' AND NEW.source = 'mined' AND NEW.status <> 'CANDIDATE' THEN RAISE EXCEPTION 'mined knowledge starts as a candidate'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.kind <> OLD.kind OR NEW.key <> OLD.key OR NEW.brand_id <> OLD.brand_id THEN RAISE EXCEPTION 'knowledge identity is immutable'; END IF;
    IF OLD.status = 'APPROVED' AND NEW.answer <> OLD.answer THEN RAISE EXCEPTION 'approved knowledge is immutable (retire and add a new one)'; END IF;
    IF OLD.status IN ('REJECTED','RETIRED') AND NEW.status <> OLD.status THEN RAISE EXCEPTION 'closed knowledge stays closed'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.community_knowledge FOR EACH ROW EXECUTE FUNCTION oge.community_knowledge_guard();

-- ============ scheduled retrieval checkpoints ============
CREATE TABLE oge.community_poll_state (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, account_id uuid NOT NULL,
  scope_ref text NOT NULL CHECK (length(scope_ref) BETWEEN 1 AND 256),        -- post / media / video id
  cursor text, last_polled_at timestamptz, last_event_at timestamptz,
  consecutive_failures int NOT NULL DEFAULT 0, last_error text, retry_after timestamptz,
  UNIQUE (tenant_id, account_id, scope_ref),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id)
);

-- ============ Product Link & Conversion Router ============
CREATE TABLE oge.conversion_destinations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  host text NOT NULL CHECK (host ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  health_state text NOT NULL DEFAULT 'UNKNOWN' CHECK (health_state IN ('UNKNOWN','OK','FAIL')),
  health_checked_at timestamptz, health_detail text,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (host),                                         -- one domain <-> one brand, globally
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.conversion_routes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, product_id uuid NOT NULL,
  market_id text NOT NULL REFERENCES oge.markets(id), locale text NOT NULL,
  destination_id uuid NOT NULL,
  path text NOT NULL CHECK (path ~ '^/[A-Za-z0-9/_.~%-]{0,250}$' AND path !~ '\.\.' AND path !~ '//'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, product_id, market_id, locale),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, product_id) REFERENCES oge.products(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, destination_id) REFERENCES oge.conversion_destinations(tenant_id, brand_id, id)
);
CREATE TABLE oge.conversion_discounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{3,40}$'),
  percent_bp int CHECK (percent_bp IS NULL OR percent_bp BETWEEN 1 AND 10000),   -- the ONLY discount size a reply may state
  market_id text REFERENCES oge.markets(id),
  valid_from timestamptz NOT NULL, valid_until timestamptz NOT NULL,
  active boolean NOT NULL DEFAULT true,
  verified_source text NOT NULL CHECK (verified_source IN ('shopify_admin','operator')),
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_until > valid_from),
  UNIQUE (tenant_id, brand_id, code),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
CREATE TABLE oge.conversion_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL,
  event_id uuid, platform text NOT NULL, author_hash char(64),
  product_id uuid NOT NULL, route_id uuid NOT NULL,
  token text NOT NULL CHECK (token ~ '^[a-z0-9]{10,16}$'),
  url text NOT NULL CHECK (length(url) <= 1000), host text NOT NULL,
  method text NOT NULL CHECK (method IN ('public_link','profile_link','private_reply','messaging')),
  discount_code text, issued_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, token),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, product_id) REFERENCES oge.products(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, route_id) REFERENCES oge.conversion_routes(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, event_id) REFERENCES oge.community_events(tenant_id, brand_id, id)
);
CREATE INDEX conversion_links_author ON oge.conversion_links (tenant_id, brand_id, platform, author_hash, issued_at);
CREATE TABLE oge.conversion_signals (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, link_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('click','order')),
  order_id uuid, at timestamptz NOT NULL DEFAULT now(), source text NOT NULL, evidence jsonb NOT NULL DEFAULT '{}',
  CHECK ((kind = 'order') = (order_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, brand_id, link_id) REFERENCES oge.conversion_links(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, order_id) REFERENCES oge.orders(tenant_id, brand_id, id)
);
CREATE UNIQUE INDEX conversion_signals_order_once ON oge.conversion_signals (tenant_id, link_id, order_id) WHERE kind = 'order';
CREATE FUNCTION oge.conversion_operator_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'conversion_destinations' THEN
    IF TG_OP = 'INSERT' AND NOT oge.operator_session() THEN RAISE EXCEPTION 'registering a link destination requires the oge_operator role'; END IF;
    IF TG_OP = 'UPDATE' THEN
      IF NEW.host <> OLD.host OR NEW.brand_id <> OLD.brand_id THEN RAISE EXCEPTION 'destination identity is immutable'; END IF;
      IF NEW.status = 'active' AND OLD.status = 'disabled' AND NOT oge.operator_session() THEN RAISE EXCEPTION 're-enabling a destination requires the oge_operator role'; END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'conversion_routes' THEN
    IF (TG_OP = 'INSERT' OR (NEW.status = 'active' AND OLD.status = 'disabled') OR NEW.path <> OLD.path OR NEW.destination_id <> OLD.destination_id) AND NOT oge.operator_session() THEN
      RAISE EXCEPTION 'defining a product route requires the oge_operator role'; END IF;
  ELSIF TG_TABLE_NAME = 'conversion_discounts' THEN
    IF (TG_OP = 'INSERT' OR NEW.code <> OLD.code OR NEW.percent_bp IS DISTINCT FROM OLD.percent_bp OR NEW.valid_until > OLD.valid_until OR (NEW.active AND NOT OLD.active)) AND NOT oge.operator_session() THEN
      RAISE EXCEPTION 'registering or widening a discount code requires the oge_operator role'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.conversion_destinations FOR EACH ROW EXECUTE FUNCTION oge.conversion_operator_guard();
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.conversion_routes FOR EACH ROW EXECUTE FUNCTION oge.conversion_operator_guard();
CREATE TRIGGER t_guard BEFORE INSERT OR UPDATE ON oge.conversion_discounts FOR EACH ROW EXECUTE FUNCTION oge.conversion_operator_guard();
CREATE FUNCTION oge.conversion_link_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  -- the link host must be the registered destination host of its route (and of THIS brand: composite FK on the route)
  SELECT d.host, d.status AS dst, o.status AS rst INTO r FROM oge.conversion_routes o JOIN oge.conversion_destinations d ON d.id = o.destination_id AND d.brand_id = o.brand_id WHERE o.id = NEW.route_id AND o.brand_id = NEW.brand_id;
  IF r.host IS NULL OR r.host <> NEW.host THEN RAISE EXCEPTION 'link host does not match the registered destination of its route' USING ERRCODE = 'check_violation'; END IF;
  IF r.dst <> 'active' OR r.rst <> 'active' THEN RAISE EXCEPTION 'route or destination is disabled' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_guard BEFORE INSERT ON oge.conversion_links FOR EACH ROW EXECUTE FUNCTION oge.conversion_link_guard();

-- ============ RLS + grants ============
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['community_policies','community_events','community_decisions','community_escalations','community_user_state','community_knowledge','community_poll_state',
    'conversion_destinations','conversion_routes','conversion_discounts','conversion_links','conversion_signals'] LOOP
    EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id))', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON oge.community_policies, oge.community_events, oge.community_decisions, oge.community_escalations, oge.community_user_state,
  oge.community_knowledge, oge.community_poll_state, oge.conversion_destinations, oge.conversion_routes, oge.conversion_discounts TO oge_app;
GRANT SELECT, INSERT ON oge.conversion_links, oge.conversion_signals TO oge_app;
GRANT USAGE ON SEQUENCE oge.conversion_signals_id_seq TO oge_app;
