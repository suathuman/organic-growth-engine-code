/** Staged, risk-based brief autonomy (Directive 003 §3) on real PG — every refusal path names its reason. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asReviewer, freshBrand, operatorPool } from '../helpers/db.js';
import { autoApproveBrief, evaluateBrief, humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { verifyBriefDecisionWithRegistry } from '../../guardian/signer/decision.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import { REVIEWER, registerSigner, registerGuardian, guardianService, factEvidence } from '../helpers/signers.js';

const KEYS = undefined;   // evaluateBrief is read-only: no key material is involved any more (ADR-022)
const guardian = guardianService();   // the Guardian signer: own Ed25519 key + own DB role
const op = operatorPool(2);   // the human operator's DB role (0025)
let pool: Pool; let S: { tenantId: string; brandId: string }; let product = '';
const T = () => ({ tenantId: S.tenantId });
const brief = (hyp = 'A macro texture reveal in the first second raises 3-second hold for streetwear buyers', created_by = 'creative-agent') => withScope(pool, S, c => c.query(
  `INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
   VALUES ($1,$2,$3,$4,'[{"kind":"corpus_record","ref":"ai-moda#779"}]','streetwear buyers 18-30','hero jacket','{US}','texture macro first second','single reveal','product page visit','{instagram}',$5) RETURNING id, oge.brief_digest(creative_briefs.*) AS d`,
  [S.tenantId, S.brandId, product, hyp, created_by]).then(r => r.rows[0] as { id: string; d: string }));
const review = (digest: string, by = 'creative-reviewer') => { const until = new Date(Date.now() + 86_400_000);
  return asReviewer(S, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until, attestation) VALUES ($1,$2,'quality_independent','brief',$3,'review',$4,'PASS',$5,$6)`,
    [S.tenantId, S.brandId, digest, by, until, attest({ tenantId: S.tenantId, brandId: S.brandId, kind: 'quality_independent', subjectRef: digest, verdict: 'PASS', validUntil: until.toISOString(), verifiedBy: by }, REVIEWER.privateKey)])); };

beforeAll(async () => {
  pool = appPool(4); S = await freshBrand(pool, 'auto');
  await registerSigner(pool, S.tenantId, 'creative-reviewer'); await registerSigner(pool, S.tenantId, 'creative-agent'); await registerGuardian(S.tenantId);
  product = await withScope(pool, S, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'J1','Jacket','apparel') RETURNING id`, [S.tenantId, S.brandId]).then(r => r.rows[0].id));
  await withScope(pool, S, async c => {
    const m = await c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,10,'image/jpeg','k','owned_footage',false) RETURNING id`, [S.tenantId, S.brandId, crypto.randomBytes(32).toString('hex')]);
    await c.query(`INSERT INTO oge.product_assets(tenant_id, brand_id, product_id, product_revision, media_asset_id, role, view) VALUES ($1,$2,$3,1,$4,'original_evidence','front')`, [S.tenantId, S.brandId, product, m.rows[0].id]);
    await c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,'US','en-US','USD',true,'VALIDATED')`, [S.tenantId, S.brandId]);
    const own = await factEvidence(c, { tenantId: S.tenantId, brandId: S.brandId, kind: 'owner', subjectRef: '1784140000' });
    const acct = await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, ownership_verified_at, ownership_evidence_id) VALUES ($1,$2,'instagram','1784140000','ACTIVE',now(),$3) RETURNING id`, [S.tenantId, S.brandId, own]);
    await c.query(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, paid, policy_version, valid_until) VALUES ($1,$2,$3,'meta','instagram','publish_short_video','v','DOC_VERIFIED',false,1,now()+interval '9 days')`, [S.tenantId, S.brandId, acct.rows[0].id]);
  });
});
afterAll(async () => { await pool.end(); await op.end(); await guardian.pool.end(); });

describe('brief autonomy stages', () => {
  it('stage 0 (no scope, no calibration): everything waits for the operator; brand session cannot self-approve', async () => {
    const b = await brief(); await review(b.d);
    const d = await evaluateBrief(pool, S, b.id, KEYS);
    expect(d.approved).toBe(false); expect(d.reasons).toEqual(expect.arrayContaining(['no_approve_brief_scope', 'calibration:0<10']));
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [b.id]))).rejects.toThrow(/operator session or a signed low-risk/);
  });
  it('after an explicit scope + 10 clean human approvals, a LOW-risk reviewed brief is auto-approved with a signed decision', async () => {
    await withScope(pool, S, c => c.query(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, principal, operation, autonomy_class, allowed_providers, markets, permission_epoch, policy_version, approved_by, expires_at) VALUES ($1,$2,'guardian','approve_brief','A2','{meta}','{US}',1,1,'operator',now()+interval '30 days')`, [S.tenantId, S.brandId]));
    for (let i = 0; i < 10; i++) await humanApproveBrief(op, T(), (await brief(`Calibration brief ${i}: lighting variant study for the jacket hero shot`)).id, 'operator');
    const b = await brief(); await review(b.d);
    const d = await autoApproveBrief(guardian, S, b.id);
    expect(d.reasons).toEqual([]); expect(d.approved).toBe(true);
    const row = await withScope(pool, S, c => c.query(`SELECT b.status, a.mode, a.risk_class, a.signature IS NOT NULL AS signed FROM oge.creative_briefs b JOIN oge.brief_approvals a ON a.brief_id=b.id WHERE b.id=$1`, [b.id]).then(r => r.rows[0]));
    expect(row).toEqual({ status: 'approved', mode: 'auto', risk_class: 'low', signed: true });
    // the REAL decision row (checks after the jsonb round-trip) verifies against the registered Guardian key — and only with these exact claims
    const a = await withScope(pool, S, c => c.query(`SELECT tenant_id, brand_id, brief_id, content_digest, checks, decided_by, signature FROM oge.brief_approvals WHERE brief_id=$1 AND mode='auto'`, [b.id]).then(r => r.rows[0]));
    const claims = { tenantId: a.tenant_id, brandId: a.brand_id, briefId: a.brief_id, digest: a.content_digest, risk: 'low' as const, checks: a.checks, decidedBy: a.decided_by };
    await withScope(pool, S, async c => {
      expect(a.signature).toMatch(/^[0-9a-f]{128}$/); expect(await verifyBriefDecisionWithRegistry(c, claims, a.signature)).toBe(true);
      expect(await verifyBriefDecisionWithRegistry(c, { ...claims, checks: { ...a.checks, tampered: 1 } }, a.signature)).toBe(false);
    });
  });
  it.each([
    ['health/efficacy claim language', 'Clinically proven fabric that heals skin irritation boosts trust with buyers', /high_risk_language/],
    ['claim term without a verified product claim', 'Showing the water-reactive colour change in the first second lifts hold rate a lot', /unverified_claim_terms/],
    ['paid partnership intent', 'A sponsored collab with a creator increases reach of the hero jacket video', /high_risk_language/],
  ])('HIGH risk (%s) is never auto-approved', async (_n, hyp, re) => {
    const b = await brief(hyp); await review(b.d);
    const d = await autoApproveBrief(guardian, S, b.id);
    expect(d.approved).toBe(false); expect(d.risk).toBe('high'); expect(d.reasons.join()).toMatch(re);
  });
  it('review must be independent (not the author), attested, and about THIS exact content', async () => {
    const b1 = await brief(undefined, 'creative-agent'); await review(b1.d, 'creative-agent');
    expect((await evaluateBrief(pool, S, b1.id, KEYS)).reasons).toContain('no_attested_independent_review');
    const b2 = await brief(); await review('0'.repeat(64));                    // review of other content
    expect((await evaluateBrief(pool, S, b2.id, KEYS)).reasons).toContain('no_attested_independent_review');
    const b3 = await brief(); await asReviewer(S, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,'quality_independent','brief',$3,'review','creative-reviewer','PASS',now()+interval '1 day')`, [S.tenantId, S.brandId, b3.d]));
    expect((await evaluateBrief(pool, S, b3.id, KEYS)).reasons).toContain('no_attested_independent_review'); // unattested
  });
  it('an auto decision cannot be forged: oge_app cannot insert one; the guardian role is still bound to the exact content digest and an Ed25519-shaped signature; decisions are immutable', async () => {
    const b = await brief(); await review(b.d);
    const ins = (who: Pool, digest: string, sig: string) => withScope(who, S, c => c.query(`INSERT INTO oge.brief_approvals(tenant_id, brand_id, brief_id, mode, risk_class, content_digest, decided_by, signature) VALUES ($1,$2,$3,'auto','low',$4,'guardian-signer',$5)`, [S.tenantId, S.brandId, b.id, digest, sig]));
    await expect(ins(pool, b.d, 'a'.repeat(128))).rejects.toThrow(/row-level security/);          // production role: no auto rows at all
    await expect(ins(pool, '1'.repeat(64), 'a'.repeat(64))).rejects.toThrow(/row-level security|check constraint/);   // legacy HMAC shape
    await expect(ins(guardian.pool, b.d, 'a'.repeat(64))).rejects.toThrow(/check constraint/);   // guardian role: only Ed25519-shaped signatures
    await ins(guardian.pool, '1'.repeat(64), 'a'.repeat(128));                                    // digest of other content: stored, but never approves THIS brief
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [b.id]))).rejects.toThrow(/signed low-risk Guardian decision for this exact content/);
    await expect(withScope(pool, S, c => c.query(`INSERT INTO oge.brief_approvals(tenant_id, brand_id, brief_id, mode, risk_class, content_digest, decided_by) VALUES ($1,$2,$3,'human','low',$4,'me')`, [S.tenantId, S.brandId, b.id, b.d]))).rejects.toThrow(/row-level security/); // human mode only from the operator role
  });
});

describe('calibration is not permanent proof', () => {
  it('one quarantined publication of an auto-approved brief trips the circuit breaker → back to operator review', async () => {
    const ok = await brief(); await review(ok.d);
    expect((await autoApproveBrief(guardian, S, ok.id)).approved).toBe(true);
    await withScope(pool, S, async c => {
      const man = await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,'{}',$4) RETURNING id`, [S.tenantId, S.brandId, crypto.randomBytes(32).toString('hex'), crypto.randomBytes(32).toString('hex')]).then(r => r.rows[0].id);
      await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, creative_brief_id) VALUES ($1,$2,$3,'QUARANTINED',$4)`, [S.tenantId, S.brandId, man, ok.id]);
    });
    const next = await brief(); await review(next.d);
    const d = await evaluateBrief(pool, S, next.id, KEYS);
    expect(d.approved).toBe(false); expect(d.reasons).toContain('autonomy_circuit_breaker:1');
    // the same through the Guardian's own role (publications is the one input that would fail open if the role could not see rows)
    const gd = await autoApproveBrief(guardian, S, next.id);
    expect(gd.approved).toBe(false); expect(gd.reasons).toContain('autonomy_circuit_breaker:1');
  });
});
