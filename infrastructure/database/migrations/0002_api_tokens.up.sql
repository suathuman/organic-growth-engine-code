-- Scoped API tokens for REST/MCP callers (spec §16.2). Only SHA-256 of the token is stored.
SET search_path = oge, public;
CREATE TABLE oge.api_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  brand_id uuid,                                -- NULL = all brands of tenant
  token_sha256 char(64) NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  label text NOT NULL,
  scopes text[] NOT NULL CHECK (cardinality(scopes) > 0),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES oge.brands(tenant_id, id)
);
ALTER TABLE oge.api_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE oge.api_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON oge.api_tokens USING (oge.scope_ok(tenant_id, brand_id)) WITH CHECK (oge.scope_ok(tenant_id, brand_id));
CREATE POLICY p_owner_resolve ON oge.api_tokens FOR SELECT TO oge_owner USING (true);
GRANT SELECT, INSERT, UPDATE ON oge.api_tokens TO oge_app;

-- Pre-auth lookup: returns scope only for a valid, unexpired, unrevoked token hash. No enumeration possible.
CREATE FUNCTION oge.resolve_api_token(p_sha char(64))
RETURNS TABLE(token_id uuid, tenant_id uuid, brand_id uuid, scopes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = oge, pg_temp AS
$$ SELECT id, tenant_id, brand_id, scopes FROM oge.api_tokens
   WHERE token_sha256 = p_sha AND revoked_at IS NULL AND expires_at > now() $$;
REVOKE ALL ON FUNCTION oge.resolve_api_token(char) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oge.resolve_api_token(char) TO oge_app;
