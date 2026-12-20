-- Comment→DM funnel, sequences B/C + automated follow-ups (research 2026-12-02 §7, §9.7): inbound messages (IG/FB `messages`,
-- `messaging_postbacks`) and Send API follow-ups inside Meta's 24h window. BEHIND A FLAG: community_policies.messaging_enabled (operator-only
-- widening, default OFF) — nothing here sends while it is off. Data minimisation (GDPR, global incl. EEA):
--   * a thread is keyed by a keyed HASH of the platform-scoped user id; the raw id (needed to address a reply) is kept only while the 24h window
--     is open (+ grace) and is nulled by the retention job (engines/community/retention.ts) and immediately on STOP;
--   * inbound message TEXT is never stored (only its hash and a coarse kind: yes / stop / human / question / medical / other) — replies about
--     hair loss or medication may be special-category data (Art. 9); medical / complaint / question => a human in the platform inbox.
SET search_path = oge, public;
ALTER TABLE oge.community_policies ADD COLUMN messaging_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE oge.community_dm_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, account_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('instagram','facebook')),
  recipient_hash char(64) NOT NULL CHECK (recipient_hash ~ '^[0-9a-f]{64}$'),
  recipient_ref text CHECK (recipient_ref IS NULL OR recipient_ref ~ '^[0-9A-Za-z_.:-]{1,128}$'),
  author_hash char(64) CHECK (author_hash IS NULL OR author_hash ~ '^[0-9a-f]{64}$'),
  event_id uuid NOT NULL, post_ref text CHECK (post_ref IS NULL OR length(post_ref) <= 256), product_id uuid, lang text,
  sequence text NOT NULL DEFAULT 'A' CHECK (sequence IN ('A','B','C')),
  step text NOT NULL DEFAULT 'FIRST_SENT' CHECK (step IN ('FIRST_SENT','LINK_PLANNED','LINK_SENT','NUDGED','HUMAN','OPTED_OUT','CLOSED')),
  link_id uuid,
  last_inbound_at timestamptz, window_until timestamptz, last_outbound_at timestamptz, nudges_sent int NOT NULL DEFAULT 0 CHECK (nudges_sent BETWEEN 0 AND 1),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id, account_id, recipient_hash),
  UNIQUE (tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, event_id) REFERENCES oge.community_events(tenant_id, brand_id, id)
);
CREATE TABLE oge.community_dm_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, account_id uuid NOT NULL, thread_id uuid NOT NULL,
  event_id uuid NOT NULL,                                   -- the comment the thread was about when this message happened (a person may comment again later)
  direction text NOT NULL CHECK (direction IN ('in','out')),
  provider_message_id text CHECK (provider_message_id IS NULL OR length(provider_message_id) <= 256),
  kind text NOT NULL CHECK (kind IN ('yes','stop','human','question','medical','other','link','nudge')),
  text_sha256 char(64),
  text text CHECK (text IS NULL OR length(text) <= 2000),
  state text NOT NULL CHECK (state IN ('RECEIVED','PLANNED','QUEUED','SENT','UNKNOWN_REMOTE','FAILED','HELD','CANCELLED')),
  reason text, link_id uuid, outbox_key char(64),
  at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (direction = 'out' OR text IS NULL),                 -- inbound text is never stored
  UNIQUE (tenant_id, account_id, provider_message_id),
  FOREIGN KEY (tenant_id, brand_id, thread_id) REFERENCES oge.community_dm_threads(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, account_id) REFERENCES oge.account_registry(tenant_id, brand_id, id),
  FOREIGN KEY (tenant_id, brand_id, event_id) REFERENCES oge.community_events(tenant_id, brand_id, id)
);
CREATE INDEX community_dm_messages_cap ON oge.community_dm_messages (tenant_id, account_id, at) WHERE direction = 'out';
CREATE UNIQUE INDEX community_dm_messages_one_per_kind ON oge.community_dm_messages (thread_id, event_id, kind) WHERE direction = 'out' AND state <> 'CANCELLED';

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['community_dm_threads','community_dm_messages'] LOOP
    EXECUTE format('ALTER TABLE oge.%I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE oge.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_strict(tenant_id, brand_id)) WITH CHECK (oge.scope_strict(tenant_id, brand_id))', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON oge.community_dm_threads, oge.community_dm_messages TO oge_app;

CREATE OR REPLACE FUNCTION oge.community_policy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE widened boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    widened := NEW.enabled OR cardinality(NEW.auto_classes) > 0 OR NEW.private_reply_enabled OR NEW.profile_link_set OR NEW.allow_discount_codes OR NEW.criticism_ack_enabled OR NEW.messaging_enabled;
  ELSE
    IF NEW.account_id <> OLD.account_id OR NEW.brand_id <> OLD.brand_id THEN RAISE EXCEPTION 'policy identity is immutable'; END IF;
    widened := (NEW.enabled AND NOT OLD.enabled) OR NOT (NEW.auto_classes <@ OLD.auto_classes) OR (NEW.private_reply_enabled AND NOT OLD.private_reply_enabled)
      OR (NEW.profile_link_set AND NOT OLD.profile_link_set) OR (NEW.allow_discount_codes AND NOT OLD.allow_discount_codes) OR (NEW.criticism_ack_enabled AND NOT OLD.criticism_ack_enabled)
      OR NEW.daily_reply_cap > OLD.daily_reply_cap OR NEW.hourly_reply_cap > OLD.hourly_reply_cap OR NEW.min_confidence_bp < OLD.min_confidence_bp
      OR NEW.private_reply_daily_cap > OLD.private_reply_daily_cap OR NEW.private_reply_hourly_cap > OLD.private_reply_hourly_cap
      OR (NEW.messaging_enabled AND NOT OLD.messaging_enabled)
      OR (NEW.authorized_until IS DISTINCT FROM OLD.authorized_until AND NEW.authorized_until > coalesce(OLD.authorized_until, '-infinity'))
      OR NEW.link_cooldown_days < OLD.link_cooldown_days OR NOT (NEW.reply_languages <@ OLD.reply_languages)
      OR NEW.brand_voice IS DISTINCT FROM OLD.brand_voice;
    NEW.updated_at := now(); NEW.revision := OLD.revision + 1;
  END IF;
  IF widened AND NOT oge.operator_session() THEN RAISE EXCEPTION 'widening community autonomy requires the oge_operator role'; END IF;
  RETURN NEW;
END $$;
