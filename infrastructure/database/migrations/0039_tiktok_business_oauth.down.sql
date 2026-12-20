SET search_path = oge, public;
ALTER TABLE oge.oauth_states DROP CONSTRAINT oauth_states_provider_check;
ALTER TABLE oge.oauth_states ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('meta_facebook','meta_instagram','google','tiktok'));
ALTER TABLE oge.oauth_connections DROP CONSTRAINT oauth_connections_provider_check;
ALTER TABLE oge.oauth_connections ADD CONSTRAINT oauth_connections_provider_check CHECK (provider IN ('meta_facebook','meta_instagram','google','tiktok'));
