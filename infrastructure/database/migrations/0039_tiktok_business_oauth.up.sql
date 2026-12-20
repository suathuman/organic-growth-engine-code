-- WP-3: OAuth connections/states may use the TikTok API for Business provider ('tiktok_business', integrations/oauth/providers.ts).
SET search_path = oge, public;
DO $$ DECLARE t text; n text; BEGIN
  FOREACH t IN ARRAY ARRAY['oauth_states','oauth_connections'] LOOP
    SELECT conname INTO n FROM pg_constraint WHERE conrelid = format('oge.%I', t)::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%meta_instagram%';
    IF n IS NULL THEN RAISE EXCEPTION 'provider check on % not found', t; END IF;
    EXECUTE format('ALTER TABLE oge.%I DROP CONSTRAINT %I', t, n);
    EXECUTE format('ALTER TABLE oge.%I ADD CONSTRAINT %I CHECK (provider IN (''meta_facebook'',''meta_instagram'',''google'',''tiktok'',''tiktok_business''))', t, t || '_provider_check');
  END LOOP;
END $$;
