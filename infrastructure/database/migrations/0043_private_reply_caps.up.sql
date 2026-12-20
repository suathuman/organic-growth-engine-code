-- Comment→DM funnel (research 2026-12-02 §3.2 #5, §9.2): private replies get their OWN per-account caps, separate from public replies.
-- Before: one shared cap (default 10/h, 30/day, CHECK max 200/h) — a Reel with 500 keyword comments needed ~17 days, the 7-day private-reply
-- window closed first. Meta allows 750 private-reply calls/hour per IG professional account / FB Page: the hourly CHECK max is that ceiling
-- (the engine also clamps to platform-rules.ts). Raising either cap is WIDENING => operator-only (guard below). Additive only.
SET search_path = oge, public;
ALTER TABLE oge.community_policies
  ADD COLUMN private_reply_hourly_cap int NOT NULL DEFAULT 120 CHECK (private_reply_hourly_cap BETWEEN 0 AND 750),
  ADD COLUMN private_reply_daily_cap int NOT NULL DEFAULT 1000 CHECK (private_reply_daily_cap BETWEEN 0 AND 5000);

CREATE OR REPLACE FUNCTION oge.community_policy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE widened boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    widened := NEW.enabled OR cardinality(NEW.auto_classes) > 0 OR NEW.private_reply_enabled OR NEW.profile_link_set OR NEW.allow_discount_codes OR NEW.criticism_ack_enabled;
  ELSE
    IF NEW.account_id <> OLD.account_id OR NEW.brand_id <> OLD.brand_id THEN RAISE EXCEPTION 'policy identity is immutable'; END IF;
    widened := (NEW.enabled AND NOT OLD.enabled) OR NOT (NEW.auto_classes <@ OLD.auto_classes) OR (NEW.private_reply_enabled AND NOT OLD.private_reply_enabled)
      OR (NEW.profile_link_set AND NOT OLD.profile_link_set) OR (NEW.allow_discount_codes AND NOT OLD.allow_discount_codes) OR (NEW.criticism_ack_enabled AND NOT OLD.criticism_ack_enabled)
      OR NEW.daily_reply_cap > OLD.daily_reply_cap OR NEW.hourly_reply_cap > OLD.hourly_reply_cap OR NEW.min_confidence_bp < OLD.min_confidence_bp
      OR NEW.private_reply_daily_cap > OLD.private_reply_daily_cap OR NEW.private_reply_hourly_cap > OLD.private_reply_hourly_cap
      OR (NEW.authorized_until IS DISTINCT FROM OLD.authorized_until AND NEW.authorized_until > coalesce(OLD.authorized_until, '-infinity'))
      OR NEW.link_cooldown_days < OLD.link_cooldown_days OR NOT (NEW.reply_languages <@ OLD.reply_languages)
      OR NEW.brand_voice IS DISTINCT FROM OLD.brand_voice;
    NEW.updated_at := now(); NEW.revision := OLD.revision + 1;
  END IF;
  IF widened AND NOT oge.operator_session() THEN RAISE EXCEPTION 'widening community autonomy requires the oge_operator role'; END IF;
  RETURN NEW;
END $$;
