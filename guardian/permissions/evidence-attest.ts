/**
 * Evidence attestation (audit H2, C1b). Independent verifiers sign evidence fields with an Ed25519 PRIVATE key that only they hold
 * (admin keychain, `guardian/evidence-signer/<principal>`); every production process verifies with the PUBLIC key registered by the
 * operator in `oge.evidence_signers` — so a production agent can check attestations but cannot create them.
 */
import crypto from 'node:crypto';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import type { Client } from '../../infrastructure/database/db.js';

export interface EvidenceFields { tenantId: string; brandId: string | null; kind: string; subjectRef: string; verdict: string; validUntil: string; verifiedBy: string }
const norm = (f: EvidenceFields) => Buffer.from(canonicalJson({ t: f.tenantId, b: f.brandId, k: f.kind, s: f.subjectRef, v: f.verdict, u: new Date(f.validUntil).toISOString(), by: f.verifiedBy }));

/** Reviewer-side only (needs the private key). */
export function attest(f: EvidenceFields, privateKey: crypto.KeyObject): string {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 private key required');
  return crypto.sign(null, norm(f), privateKey).toString('hex');
}
export function verifyAttestation(f: EvidenceFields, attestation: string | null | undefined, publicKeyPem: string | null | undefined): boolean {
  if (!attestation || !/^[0-9a-f]{128}$/.test(attestation) || !publicKeyPem) return false;
  try { return crypto.verify(null, norm(f), crypto.createPublicKey(publicKeyPem), Buffer.from(attestation, 'hex')); } catch { return false; }
}
/**
 * Verifies against the signer registered for `verifiedBy` (unrevoked) in the caller's tenant scope. `purposes` selects which registry
 * purposes may attest this kind of fact: quality/rights evidence → 'evidence' (independent reviewers); owner/policy facts → 'guardian_fact'
 * (the Guardian signer) or 'evidence' (a human reviewer's key). The Guardian key is NOT registered as 'evidence', so it can never
 * produce an "independent quality review".
 */
export async function verifyWithRegistry(c: Client, f: EvidenceFields, attestation: string | null | undefined, purposes: readonly string[] = ['evidence']): Promise<boolean> {
  if (!attestation) return false;
  const keys = (await c.query(`SELECT public_key_pem FROM oge.evidence_signers WHERE tenant_id=$1 AND principal=$2 AND purpose = ANY($3::text[]) AND revoked_at IS NULL`, [f.tenantId, f.verifiedBy, [...purposes]])).rows;
  return keys.some(k => verifyAttestation(f, attestation, k.public_key_pem));
}

/** Facts a production agent must not be able to assert on its own (security review H3). */
export const FACT_KINDS: ReadonlySet<string> = new Set(['owner', 'policy']);
export const FACT_PURPOSES = ['guardian_fact', 'evidence'] as const;
export interface EvidenceRow { tenant_id: string; brand_id: string | null; kind: string; subject_ref: string; verdict: string; valid_until: Date; verified_by: string; attestation: string | null }
/** Verifies a stored evidence row against the registry with the purposes that fit its kind (owner/policy → fact signers). */
export function verifyEvidenceRow(c: Client, e: EvidenceRow): Promise<boolean> {
  return verifyWithRegistry(c, { tenantId: e.tenant_id, brandId: e.brand_id ?? null, kind: e.kind, subjectRef: e.subject_ref, verdict: e.verdict, validUntil: e.valid_until.toISOString(), verifiedBy: e.verified_by },
    e.attestation, FACT_KINDS.has(e.kind) ? FACT_PURPOSES : ['evidence']);
}
