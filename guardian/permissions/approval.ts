/**
 * Signed release approvals (spec §4.1, §12.1). Ed25519 since 0020: the approver's private key lives in the admin keychain
 * (guardian/release-approver/<principal>); production holds only registered public keys, so it can verify but never approve.
 * Signature binds: manifest digest, brand, account, provider, platform, operation, scope id, permission epoch, policy version, expiry.
 * LLM/agents cannot sign: signing requires the private key, which no production process holds.
 */
import crypto from 'node:crypto';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';

export interface ApprovalClaims {
  manifestDigest: string; tenantId: string; brandId: string; accountId: string; provider: string; platform: string; operation: string;
  scopeId: string; permissionEpoch: number; policyVersion: number; expiresAt: string; // ISO-8601 UTC, finite
}
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_TTL_MS = 7 * 24 * 3600_000;

export function validateClaims(c: ApprovalClaims, now: Date): string | null {
  if (!HEX64.test(c.manifestDigest)) return 'manifest digest must be sha256 hex';
  for (const k of ['tenantId', 'brandId', 'accountId', 'provider', 'platform', 'operation', 'scopeId'] as const)
    if (typeof c[k] !== 'string' || !c[k]) return `missing ${k}`;
  if (!Number.isSafeInteger(c.permissionEpoch) || c.permissionEpoch < 1) return 'invalid permission epoch';
  if (!Number.isSafeInteger(c.policyVersion) || c.policyVersion < 1) return 'invalid policy version';
  if (typeof c.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(c.expiresAt)) return 'expiresAt must be finite ISO UTC';
  const exp = Date.parse(c.expiresAt);
  if (!Number.isFinite(exp)) return 'expiresAt not finite';
  if (exp <= now.getTime()) return 'approval expired';
  if (exp - now.getTime() > MAX_TTL_MS) return 'approval TTL exceeds maximum';
  return null;
}

/** Signs with the APPROVER's Ed25519 private key (never held by production processes; see 0020). */
export function sign(claims: ApprovalClaims, privateKey: crypto.KeyObject, now = new Date()): string {
  const err = validateClaims(claims, now); if (err) throw new Error(`cannot sign: ${err}`);
  if (privateKey?.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 private key required');
  return crypto.sign(null, Buffer.from(canonicalJson(claims)), privateKey).toString('hex');
}

/** Verifies with a registered approver PUBLIC key (production can verify, never sign). */
export function verify(claims: ApprovalClaims, signature: unknown, publicKeyPem: string | null | undefined, now = new Date()): { ok: true } | { ok: false; reason: string } {
  if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) return { ok: false, reason: 'malformed signature' };
  if (!publicKeyPem) return { ok: false, reason: 'no registered approver key' };
  const err = validateClaims(claims, now); if (err) return { ok: false, reason: err };
  try { return crypto.verify(null, Buffer.from(canonicalJson(claims)), crypto.createPublicKey(publicKeyPem), Buffer.from(signature, 'hex')) ? { ok: true } : { ok: false, reason: 'signature mismatch' }; }
  catch { return { ok: false, reason: 'signature mismatch' }; }
}

/** Verifies against every unrevoked release-approval key registered for `approver` in the caller's tenant scope. */
export async function verifyWithApprovers(c: import('../../infrastructure/database/db.js').Client, claims: ApprovalClaims, signature: unknown, approver: string, now = new Date()) {
  const keys = (await c.query(`SELECT public_key_pem FROM oge.evidence_signers WHERE tenant_id=$1 AND principal=$2 AND purpose='release_approval' AND revoked_at IS NULL`, [claims.tenantId, approver])).rows;
  if (!keys.length) return { ok: false as const, reason: 'no registered approver key' };
  let last: { ok: true } | { ok: false; reason: string } = { ok: false, reason: 'signature mismatch' };
  for (const k of keys) { last = verify(claims, signature, k.public_key_pem, now); if (last.ok) return last; }
  return last;
}
