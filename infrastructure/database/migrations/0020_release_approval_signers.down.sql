ALTER TABLE oge.approvals DROP CONSTRAINT IF EXISTS approvals_approved_by_principal;
ALTER TABLE oge.approvals DROP CONSTRAINT IF EXISTS approvals_signature_ed25519;
ALTER TABLE oge.evidence_signers DROP CONSTRAINT IF EXISTS evidence_signers_unique;
ALTER TABLE oge.evidence_signers ADD CONSTRAINT evidence_signers_tenant_id_principal_public_key_pem_key UNIQUE (tenant_id, principal, public_key_pem);
ALTER TABLE oge.evidence_signers DROP COLUMN purpose;
