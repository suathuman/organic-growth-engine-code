-- Acceptance G8: a comment on ANOTHER brand's post delivered under this brand's account id was answered. Brand sessions cannot see
-- other brands' publications (RLS), so ingest asks this narrow definer function: "which account of MY tenant owns this post?"
-- It returns ONLY an account id, ONLY inside the caller's own tenant. The function owner is subject to FORCE RLS, so the brand
-- context is widened to the tenant for this single lookup and restored immediately (also on error).
SET search_path = oge, public;
CREATE FUNCTION oge.post_owner_account(p_platform text, p_ref text) RETURNS uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = oge, pg_temp AS $$
DECLARE prev text := current_setting('app.brand_id', true); t uuid := oge.app_tenant(); r uuid;
BEGIN
  IF t IS NULL OR p_ref IS NULL OR length(p_ref) > 256 THEN RETURN NULL; END IF;
  PERFORM set_config('app.brand_id', '', true);
  BEGIN
    SELECT a.id INTO r FROM oge.publications p
      JOIN oge.publication_manifests m ON m.id = p.manifest_id AND m.tenant_id = p.tenant_id
      JOIN oge.account_registry a ON a.id = (m.canonical::jsonb->>'accountId')::uuid AND a.tenant_id = p.tenant_id
     WHERE p.tenant_id = t AND p.remote_id = p_ref AND a.platform = p_platform
       AND p.state IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED','ACKNOWLEDGED','QUARANTINED') LIMIT 1;
    IF r IS NULL THEN SELECT s.account_id INTO r FROM oge.community_poll_state s JOIN oge.account_registry a ON a.id = s.account_id
       WHERE s.tenant_id = t AND s.scope_ref = p_ref AND a.platform = p_platform LIMIT 1; END IF;
  EXCEPTION WHEN OTHERS THEN PERFORM set_config('app.brand_id', coalesce(prev, ''), true); RAISE; END;
  PERFORM set_config('app.brand_id', coalesce(prev, ''), true);
  RETURN r;
END $$;
REVOKE ALL ON FUNCTION oge.post_owner_account(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oge.post_owner_account(text, text) TO oge_app;
