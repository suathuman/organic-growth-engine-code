/** C1b: production verifies with registered PUBLIC keys only — it cannot forge attestations; revocation and registration rules. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { attest, verifyWithRegistry, type EvidenceFields } from '../../guardian/permissions/evidence-attest.js';
import { APPROVER, REVIEWER, registerSigner, revokeSigner } from '../helpers/signers.js';
import { sign as signApproval, verifyWithApprovers, type ApprovalClaims } from '../../guardian/permissions/approval.js';

let pool: Pool; let S: { tenantId: string; brandId: string };
beforeAll(async () => { pool = appPool(2); S = await freshBrand(pool, 'signers'); await registerSigner(pool, S.tenantId, 'qa-reviewer'); });
afterAll(async () => { await pool.end(); });
const F = (): EvidenceFields => ({ tenantId: S.tenantId, brandId: S.brandId, kind: 'quality_independent', subjectRef: 'a'.repeat(64), verdict: 'PASS', validUntil: '2030-01-01T00:00:00.000Z', verifiedBy: 'qa-reviewer' });
const v = (f: EvidenceFields, sig: string) => withScope(pool, S, c => verifyWithRegistry(c, f, sig));

describe('evidence signer isolation', () => {
  it('a signature by the registered reviewer verifies; any other key (e.g. one a production agent generates) does not', async () => {
    expect(await v(F(), attest(F(), REVIEWER.privateKey))).toBe(true);
    const rogue = crypto.generateKeyPairSync('ed25519');
    expect(await v(F(), attest(F(), rogue.privateKey))).toBe(false);
    expect(await v({ ...F(), verdict: 'FAIL' }, attest(F(), REVIEWER.privateKey))).toBe(false);   // fields bound
  });
  it('HMAC-style symmetric keys cannot sign; oge_app (brand OR tenant session, i.e. any production process incl. the worker) cannot register or revoke signers; revocation takes effect', async () => {
    expect(() => attest(F(), crypto.createSecretKey(crypto.randomBytes(32)))).toThrow(/Ed25519 private key/);
    const rogue = crypto.generateKeyPairSync('ed25519');
    const pem = rogue.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    for (const scope of [S, { tenantId: S.tenantId }]) {
      await expect(withScope(pool, scope, c => c.query(`INSERT INTO oge.evidence_signers(tenant_id, principal, public_key_pem) VALUES ($1,'self-approver',$2)`, [S.tenantId, pem]))).rejects.toThrow(/permission denied/);
      await expect(withScope(pool, scope, c => c.query(`UPDATE oge.evidence_signers SET revoked_at=now()`))).rejects.toThrow(/permission denied/);
    }
    // the rogue key's signature on a 'self-approver' record never verifies
    expect(await v({ ...F(), verifiedBy: 'self-approver' }, attest({ ...F(), verifiedBy: 'self-approver' }, rogue.privateKey))).toBe(false);
    const sig = attest(F(), REVIEWER.privateKey);
    await revokeSigner(S.tenantId, 'qa-reviewer');
    expect(await v(F(), sig)).toBe(false);
  });
  // NOTE: no test claims "the private key is unreadable" here — that property is only real once the operator creates the admin
  // keychain (onboarding step 1); the mechanism is evidenced by scripts/c1b-isolation-check.ts, not by an absent key.
  it('release approvals: only the registered approver key verifies; an evidence key or a production-generated key cannot approve', async () => {
    await registerSigner(pool, S.tenantId, 'policy-service', APPROVER.publicKey, 'release_approval');
    await registerSigner(pool, S.tenantId, 'evidence-only', REVIEWER.publicKey, 'evidence');
    const cl: ApprovalClaims = { manifestDigest: 'b'.repeat(64), tenantId: S.tenantId, brandId: S.brandId, accountId: 'acct', provider: 'meta', platform: 'facebook', operation: 'publish_short_video', scopeId: 'scope', permissionEpoch: 1, policyVersion: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() };
    const ok = (sig: string, who: string) => withScope(pool, S, c => verifyWithApprovers(c, cl, sig, who));
    expect(await ok(signApproval(cl, APPROVER.privateKey), 'policy-service')).toEqual({ ok: true });
    expect((await ok(signApproval(cl, crypto.generateKeyPairSync('ed25519').privateKey), 'policy-service')).ok).toBe(false);
    expect((await ok(signApproval(cl, REVIEWER.privateKey), 'evidence-only')).ok).toBe(false);      // purpose separation
    expect((await ok(signApproval({ ...cl, permissionEpoch: 2 }, APPROVER.privateKey), 'policy-service')).ok).toBe(false);   // claims bound
  });
});
