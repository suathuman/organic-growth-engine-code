/** Test reviewer identity: an Ed25519 key pair; the PUBLIC key is registered by the operator (tenant session). */
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { ownerPool } from './db.js';
export const REVIEWER = crypto.generateKeyPairSync('ed25519');
/** Release approver (policy service / operator) — signs approvals; production only ever sees the public key. */
export const APPROVER = crypto.generateKeyPairSync('ed25519');
/** Registration is a PRIVILEGED operator action (0017): done with the owner role, never with oge_app. `_pool` kept for call sites. */
export async function registerSigner(_pool: Pool, tenantId: string, principal: string, pub = REVIEWER.publicKey, purpose: 'evidence' | 'release_approval' | 'guardian_decision' | 'guardian_fact' = 'evidence') {
  const owner = ownerPool(1);
  try { await withScope(owner, { tenantId }, c => c.query(`INSERT INTO oge.evidence_signers(tenant_id, principal, public_key_pem, purpose) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [tenantId, principal, pub.export({ type: 'spki', format: 'pem' }).toString(), purpose])); } finally { await owner.end(); }
}
export async function revokeSigner(tenantId: string, principal: string) {
  const owner = ownerPool(1);
  try { await withScope(owner, { tenantId }, c => c.query(`UPDATE oge.evidence_signers SET revoked_at=now() WHERE principal=$1`, [principal])); } finally { await owner.end(); }
}

// ---------------- Guardian signer (0031, ADR-022) ----------------
import { GuardianService, GUARDIAN_PRINCIPAL, type GuardianProviderDeps, type GuardianConfig } from '../../guardian/signer/service.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import type { Client } from '../../infrastructure/database/db.js';
import { guardianPool } from './db.js';
export { GUARDIAN_PRINCIPAL };
/** The Guardian's Ed25519 key pair (production: private half only in the admin keychain `guardian/decision-signer`). */
export const GUARDIAN = crypto.generateKeyPairSync('ed25519');
const registered = new Set<string>();
/** Operator-side registration of the Guardian PUBLIC key for a tenant: purposes guardian_decision + guardian_fact (owner role, like registerSigner). */
export async function registerGuardian(tenantId: string, principal = GUARDIAN_PRINCIPAL, pub = GUARDIAN.publicKey) {
  const k = `${tenantId}/${principal}`;
  if (registered.has(k)) return;
  await registerSigner(undefined as never, tenantId, principal, pub, 'guardian_decision'); await registerSigner(undefined as never, tenantId, principal, pub, 'guardian_fact');
  registered.add(k);
}
/** In-process Guardian service on its OWN DB role. Tests that need a different key/policy pass overrides. */
export function guardianService(deps?: GuardianProviderDeps, over: Partial<GuardianConfig> = {}): GuardianService & { pool: Pool } {
  const pool = over.pool ?? guardianPool(3);
  return Object.assign(new GuardianService({ pool, privateKey: GUARDIAN.privateKey, deps, ...over }), { pool });
}
/** Inserts a Guardian-attested owner/policy evidence record through `c` (the attestation is what the verifiers check; the key is the GUARDIAN test key). */
export async function factEvidence(c: Client, f: { tenantId: string; brandId: string; kind: 'owner' | 'policy'; subjectRef: string; subjectType?: string; source?: string; validUntil?: Date; verifiedBy?: string; key?: crypto.KeyObject }): Promise<string> {
  await registerGuardian(f.tenantId);
  const validUntil = f.validUntil ?? new Date(Date.now() + 9 * 86_400_000), by = f.verifiedBy ?? GUARDIAN_PRINCIPAL;
  const attestation = attest({ tenantId: f.tenantId, brandId: f.brandId, kind: f.kind, subjectRef: f.subjectRef, verdict: 'PASS', validUntil: validUntil.toISOString(), verifiedBy: by }, f.key ?? GUARDIAN.privateKey);
  return (await c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until, attestation) VALUES ($1,$2,$3,$4,$5,$6,$7,'PASS',$8,$9) RETURNING id`,
    [f.tenantId, f.brandId, f.kind, f.subjectType ?? (f.kind === 'owner' ? 'account' : 'account_link'), f.subjectRef, f.source ?? 'guardian-test-readback', by, validUntil, attestation])).rows[0].id;
}
let sharedGp: Pool | undefined;
/** One lazily created oge_guardian pool per test process (closed with the worker). */
export const sharedGuardianPool = (): Pool => (sharedGp ??= guardianPool(4));
/** Wraps provider fakes into OnboardingDeps whose fact steps are completed by an in-process Guardian (own role + key). */
export const withGuardian = <T extends GuardianProviderDeps>(base: T, over: Partial<GuardianConfig> = {}): T & { guardian: GuardianService } =>
  ({ ...base, guardian: guardianService(base, { pool: sharedGuardianPool(), ...over }) });
/**
 * H4 (0036): a Guardian that completes generation jobs after reading the provider through `adapter` (in production the Guardian has its
 * OWN provider credentials; in tests it reads the same fake provider the worker talks to). Shared guardian pool.
 */
export const generationGuardian = (adapter: import('../../guardian/signer/service.js').GenerationReadback | ((provider: string) => import('../../guardian/signer/service.js').GenerationReadback | null)): GuardianService =>
  guardianService(undefined, { pool: sharedGuardianPool(), generation: typeof adapter === 'function' ? adapter : () => adapter });
