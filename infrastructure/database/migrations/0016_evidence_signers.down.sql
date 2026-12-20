SET search_path = oge, public;
ALTER TABLE oge.evidence_records DROP CONSTRAINT evidence_records_attestation_ed25519;
DROP TABLE oge.evidence_signers;
