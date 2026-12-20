/**
 * Guardian brief decisions (ADR-022, security review H1). Ed25519 over a TYPED claim set; the private key is held only by the
 * Guardian signer process (admin keychain `guardian/decision-signer`). Production verifies with the public key registered under
 * purpose 'guardian_decision'. The old HMAC (`signDecision`) is gone: its key had to be held by the verifier, i.e. by production.
 */
import crypto from 'node:crypto';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import type { Client } from '../../infrastructure/database/db.js';

export interface BriefDecisionClaims { tenantId: string; brandId: string; briefId: string; digest: string; risk: 'low'; checks: Record<string, unknown>; decidedBy: string }
const msg = (c: BriefDecisionClaims) => Buffer.from(canonicalJson({ typ: 'oge.guardian.brief-decision.v1', tenantId: c.tenantId, brandId: c.brandId, briefId: c.briefId, digest: c.digest, risk: c.risk, checks: c.checks as never, decidedBy: c.decidedBy }));

export function signBriefDecision(c: BriefDecisionClaims, privateKey: crypto.KeyObject): string {
  if (privateKey?.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 private key required');
  return crypto.sign(null, msg(c), privateKey).toString('hex');
}
export function verifyBriefDecision(c: BriefDecisionClaims, signature: unknown, publicKeyPem: string): boolean {
  if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) return false;   // legacy 64-hex HMAC rows end here: never valid
  try { return crypto.verify(null, msg(c), crypto.createPublicKey(publicKeyPem), Buffer.from(signature, 'hex')); } catch { return false; }
}
/** Verifies against every unrevoked 'guardian_decision' key registered for the deciding principal in the caller's tenant scope. */
export async function verifyBriefDecisionWithRegistry(c: Client, claims: BriefDecisionClaims, signature: unknown): Promise<boolean> {
  if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) return false;
  const keys = (await c.query(`SELECT public_key_pem FROM oge.evidence_signers WHERE tenant_id=$1 AND principal=$2 AND purpose='guardian_decision' AND revoked_at IS NULL`, [claims.tenantId, claims.decidedBy])).rows;
  return keys.some(k => verifyBriefDecision(claims, signature, k.public_key_pem));
}
