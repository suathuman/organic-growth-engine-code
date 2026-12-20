-- C1b hardening (advisor review): registering/revoking an evidence signer is a PRIVILEGED operator action. oge_app (which every
-- production process, including the worker runtime, holds in tenant scope) may only READ the registry; otherwise a production
-- process could register its own public key and then produce "independent" attestations.
REVOKE INSERT, UPDATE ON oge.evidence_signers FROM oge_app;
GRANT SELECT, INSERT ON oge.evidence_signers TO oge_owner;
GRANT UPDATE (revoked_at) ON oge.evidence_signers TO oge_owner;
