-- Release approvals move from symmetric HMAC to Ed25519 (same reasoning as 0016): the publishing worker must VERIFY approvals,
-- and with HMAC the verifier holds the signing key and could approve its own publications. Now the private key stays with the
-- approver (admin keychain / operator); production verifies with a registered public key (purpose = 'release_approval').
SET search_path = oge, public;
ALTER TABLE oge.evidence_signers ADD COLUMN purpose text NOT NULL DEFAULT 'evidence' CHECK (purpose IN ('evidence','release_approval'));
ALTER TABLE oge.evidence_signers DROP CONSTRAINT IF EXISTS evidence_signers_tenant_id_principal_public_key_pem_key;
ALTER TABLE oge.evidence_signers ADD CONSTRAINT evidence_signers_unique UNIQUE (tenant_id, purpose, principal, public_key_pem);
ALTER TABLE oge.approvals ALTER COLUMN signature TYPE text;
ALTER TABLE oge.approvals ADD CONSTRAINT approvals_signature_ed25519 CHECK (signature ~ '^[0-9a-f]{128}$') NOT VALID;  -- legacy HMAC rows stay readable but never verify
ALTER TABLE oge.approvals ADD CONSTRAINT approvals_approved_by_principal CHECK (approved_by ~ '^[a-z0-9][a-z0-9._-]{2,63}$') NOT VALID;
