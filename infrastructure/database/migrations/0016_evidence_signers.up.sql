-- C1b / Directive follow-up: independent evidence is signed with Ed25519 PRIVATE keys held only by reviewers (admin keychain);
-- production processes verify with registered PUBLIC keys and therefore cannot forge attestations.
SET search_path = oge, public;
CREATE TABLE oge.evidence_signers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES oge.tenants(id),
  principal text NOT NULL CHECK (principal ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  public_key_pem text NOT NULL CHECK (public_key_pem LIKE '-----BEGIN PUBLIC KEY-----%'),
  created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz,
  UNIQUE (tenant_id, principal, public_key_pem)
);
ALTER TABLE oge.evidence_signers ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.evidence_signers FORCE ROW LEVEL SECURITY;
CREATE POLICY p_read ON oge.evidence_signers FOR SELECT USING (oge.scope_ok(tenant_id, NULL));
CREATE POLICY p_insert ON oge.evidence_signers FOR INSERT WITH CHECK (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session());   -- operator registers reviewers
CREATE POLICY p_update ON oge.evidence_signers FOR UPDATE USING (oge.scope_ok(tenant_id, NULL) AND oge.tenant_session());
GRANT SELECT, INSERT ON oge.evidence_signers TO oge_app; GRANT UPDATE (revoked_at) ON oge.evidence_signers TO oge_app;
ALTER TABLE oge.evidence_records DROP CONSTRAINT IF EXISTS evidence_records_attestation_check;
ALTER TABLE oge.evidence_records ALTER COLUMN attestation TYPE text;
ALTER TABLE oge.evidence_records ADD CONSTRAINT evidence_records_attestation_ed25519 CHECK (attestation IS NULL OR attestation ~ '^[0-9a-f]{128}$') NOT VALID;
