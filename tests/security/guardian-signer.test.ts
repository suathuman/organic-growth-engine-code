/**
 * ADR-022 regression tests for the Guardian signer principal (security review H1/H2/H3 closure, migration 0031).
 * Oracles: trust-bearing writes exist only for the oge_guardian DB role / the Guardian's Ed25519 key; a production (oge_app) session
 * and a human-operator session can neither insert automatic decisions nor complete fact steps nor mint owner/policy evidence;
 * the Guardian re-reads provider facts itself and refuses on mismatch; the Guardian key is not an "independent reviewer".
 * Provider readbacks are FAKES (status per CLAUDE.md: LOCAL_VERIFIED at best until a real provider binding exists, B4).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, operatorPool, ownerPool, guardianPool } from '../helpers/db.js';
import { GUARDIAN, GUARDIAN_PRINCIPAL, factEvidence, guardianService, registerGuardian, revokeSigner } from '../helpers/signers.js';
import { signBriefDecision, verifyBriefDecisionWithRegistry, type BriefDecisionClaims } from '../../guardian/signer/decision.js';
import { attest, verifyEvidenceRow, verifyWithRegistry } from '../../guardian/permissions/evidence-attest.js';
import { crosspostSubject } from '../../guardian/signer/subjects.js';
import type { GuardianProviderDeps } from '../../guardian/signer/service.js';
import { GuardianClient, serveGuardian } from '../../guardian/signer/socket.js';
import { advanceOnboarding, confirmAssistedStep, startOnboarding, type OnboardingDeps } from '../../engines/account-lifecycle/onboarding.js';
import { transitionAccount } from '../../engines/account-lifecycle/lifecycle.js';

let pool: Pool, op: Pool, gp: Pool, owner: Pool;
beforeAll(() => { pool = appPool(4); op = operatorPool(2); gp = guardianPool(3); owner = ownerPool(2); });
afterAll(async () => { await pool.end(); await op.end(); await gp.end(); await owner.end(); });
const fakeProvider = (over: Partial<GuardianProviderDeps> = {}) => ({
  validateBrandAssets: async () => ({ ok: true, problems: [], assets: {} }), marketConfig: async () => ({ locale: 'en-US', timezone: 'America/New_York', country: 'US' }),
  provisionWorkspace: async () => ({ profileDir: '/nonexistent/profile' }), readbackAccount: async () => null, readProfile: async () => ({}), health: async () => ({ ok: true, problems: [] }), ...over,
}) as GuardianProviderDeps;

describe('roles: the Guardian is a separate principal', () => {
  it('oge_guardian is in no role relationship with oge_app / oge_operator and has no destructive privileges, no BYPASSRLS, owns nothing', async () => {
    const r = (await owner.query(`SELECT pg_has_role('oge_guardian','oge_app','MEMBER') a, pg_has_role('oge_app','oge_guardian','MEMBER') b, pg_has_role('oge_guardian','oge_operator','MEMBER') c, pg_has_role('oge_operator','oge_guardian','MEMBER') d,
      (SELECT rolbypassrls OR rolsuper OR rolcreaterole FROM pg_roles WHERE rolname='oge_guardian') priv` )).rows[0];
    expect(r).toEqual({ a: false, b: false, c: false, d: false, priv: false });
    const t = (await owner.query(`SELECT count(*)::int n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='oge' AND c.relkind='r'
      AND (has_table_privilege('oge_guardian', c.oid, 'DELETE') OR has_table_privilege('oge_guardian', c.oid, 'TRUNCATE') OR pg_get_userbyid(c.relowner)='oge_guardian')`)).rows[0].n;
    expect(t).toBe(0);
  });
  it('the Guardian can write ONLY its outputs: no direct writes to budgets, approvals (release), signers, publications, accounts status', async () => {
    for (const tbl of ['approvals', 'evidence_signers', 'publications', 'budget_ledger', 'permission_scopes', 'capability_registry', 'jobs', 'generation_jobs', 'creative_briefs'])
      expect((await owner.query(`SELECT has_table_privilege('oge_guardian', $1, 'INSERT') i`, [`oge.${tbl}`])).rows[0].i).toBe(false);
    expect((await owner.query(`SELECT has_column_privilege('oge_guardian','oge.creative_briefs','hypothesis','UPDATE') h, has_column_privilege('oge_guardian','oge.account_registry','status','UPDATE') s,
      has_column_privilege('oge_guardian','oge.onboarding_steps','operator','UPDATE') o`)).rows[0]).toEqual({ h: false, s: false, o: false });
  });
});

describe('H1: automatic brief decisions', () => {
  it('decision signatures are Ed25519, typed, bound to every claim and verify only against a registered guardian_decision key', async () => {
    const S = await freshBrand(pool, 'g-h1'); await registerGuardian(S.tenantId);
    const claims: BriefDecisionClaims = { tenantId: S.tenantId, brandId: S.brandId, briefId: randomUUID(), digest: 'd'.repeat(64), risk: 'low', checks: { n: 1 }, decidedBy: GUARDIAN_PRINCIPAL };
    const sig = signBriefDecision(claims, GUARDIAN.privateKey);
    await withScope(pool, S, async c => {
      expect(await verifyBriefDecisionWithRegistry(c, claims, sig)).toBe(true);
      expect(await verifyBriefDecisionWithRegistry(c, { ...claims, checks: { n: 2 } }, sig)).toBe(false);          // checks tampered
      expect(await verifyBriefDecisionWithRegistry(c, { ...claims, digest: 'e'.repeat(64) }, sig)).toBe(false);     // other content
      expect(await verifyBriefDecisionWithRegistry(c, { ...claims, briefId: randomUUID() }, sig)).toBe(false);      // other brief
      expect(await verifyBriefDecisionWithRegistry(c, { ...claims, decidedBy: 'someone-else' }, sig)).toBe(false);  // unregistered principal
      expect(await verifyBriefDecisionWithRegistry(c, claims, signBriefDecision(claims, crypto.generateKeyPairSync('ed25519').privateKey))).toBe(false); // rogue key
      expect(await verifyBriefDecisionWithRegistry(c, claims, crypto.createHmac('sha256', 'k').update('x').digest('hex'))).toBe(false);                    // legacy HMAC shape (64 hex)
      // an evidence attestation by the same key has the right shape but is a different message type
      const att = attest({ tenantId: S.tenantId, brandId: S.brandId, kind: 'owner', subjectRef: 'x', verdict: 'PASS', validUntil: new Date().toISOString(), verifiedBy: GUARDIAN_PRINCIPAL }, GUARDIAN.privateKey);
      expect(await verifyBriefDecisionWithRegistry(c, claims, att)).toBe(false);
    });
    await revokeSigner(S.tenantId, GUARDIAN_PRINCIPAL);
    await withScope(pool, S, async c => expect(await verifyBriefDecisionWithRegistry(c, claims, sig)).toBe(false));    // revoked
  });
  it('neither a production session nor the human operator role can insert an automatic decision; only oge_guardian can', async () => {
    const S = await freshBrand(pool, 'g-h1b');
    const brief = await withScope(pool, S, async c => {
      const p = (await c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'J2','Jacket','apparel') RETURNING id`, [S.tenantId, S.brandId])).rows[0].id;
      return (await c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
        VALUES ($1,$2,$3,'A macro texture reveal in the first second raises 3-second hold for streetwear','[{"kind":"corpus_record","ref":"ai-moda#1"}]','streetwear buyers 18-30','hero jacket','{US}','texture macro','single reveal','visit','{instagram}','agent') RETURNING id, oge.brief_digest(creative_briefs.*) AS d`, [S.tenantId, S.brandId, p])).rows[0] as { id: string; d: string };
    });
    const row = (p: Pool) => withScope(p, S, c => c.query(`INSERT INTO oge.brief_approvals(tenant_id, brand_id, brief_id, mode, risk_class, content_digest, decided_by, signature) VALUES ($1,$2,$3,'auto','low',$4,'guardian-signer',$5)`, [S.tenantId, S.brandId, brief.id, brief.d, 'a'.repeat(128)]));
    await expect(row(pool)).rejects.toThrow(/row-level security/);
    await expect(row(op)).rejects.toThrow(/row-level security/);        // oge_operator inherits oge_app but is not the Guardian
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [brief.id]))).rejects.toThrow(/operator session or a signed low-risk/);
    await row(gp);                                                       // the Guardian role may (the signature is verified by the publish gate)
  });
  it('the Guardian key is NOT an independent reviewer: its attestation of quality_independent verifies against no registry purpose it holds', async () => {
    const S = await freshBrand(pool, 'g-h1c'); await registerGuardian(S.tenantId);
    const f = { tenantId: S.tenantId, brandId: S.brandId, kind: 'quality_independent', subjectRef: 'a'.repeat(64), verdict: 'PASS', validUntil: new Date(Date.now() + 1e6).toISOString(), verifiedBy: GUARDIAN_PRINCIPAL };
    await withScope(pool, S, async c => expect(await verifyWithRegistry(c, f, attest(f, GUARDIAN.privateKey))).toBe(false));
  });
  it('the socket accepts identifiers only: unknown ops, extra keys (caller-supplied conclusions) and bad ids are refused; a refused brief leaves no approval', async () => {
    const S = await freshBrand(pool, 'g-sock'); const dir = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'oge-gs-')); /* short: unix socket paths are limited to 104 bytes (a worktree TMPDIR exceeds it) */ const sock = path.join(dir, 'g.sock');
    const svc = guardianService(undefined, { pool: gp }); const srv = await serveGuardian(svc, sock); const cl = new GuardianClient(sock, 10_000);
    try {
      expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
      const raw = (obj: unknown) => new Promise<string>(res => { import('node:net').then(({ default: net }) => { const s = net.createConnection(sock); s.on('data', d => { res(String(d)); s.end(); }); s.on('connect', () => s.write(JSON.stringify(obj) + '\n')); }); });
      expect(await raw({ op: 'decideBrief', tenantId: S.tenantId, brandId: S.brandId, briefId: randomUUID(), approved: true, signature: 'x' })).toMatch(/invalid request/);
      expect(await raw({ op: 'signAnything', payload: 'x' })).toMatch(/invalid request/);
      expect(await raw({ op: 'completeFactStep', tenantId: S.tenantId, brandId: S.brandId, runId: randomUUID(), key: 'brand_assets' })).toMatch(/invalid request/);   // only fact steps
      const d = await cl.decideBrief({ tenantId: S.tenantId, brandId: S.brandId }, randomUUID());
      expect(d).toMatchObject({ approved: false, reasons: ['brief_not_visible'] });
    } finally { await srv.close(); fs.rmSync(dir, { recursive: true }); }
  });
});

describe('H2: onboarding steps that assert facts', () => {
  const B = (S: { tenantId: string; brandId: string }) => ({ tenantId: S.tenantId, brandId: S.brandId });
  it('oge_app cannot complete, skip or write the output of ownership_readback / health_check, nor mark a run completed early', async () => {
    const S = await freshBrand(pool, 'g-h2'); const run = await startOnboarding(pool, B(S), 'meta_business');
    for (const key of ['ownership_readback', 'health_check']) {
      await expect(withScope(pool, S, c => c.query(`UPDATE oge.onboarding_steps SET status='done', output='{"subjectId":"forged"}' WHERE run_id=$1 AND key=$2`, [run, key]))).rejects.toThrow(/Guardian signer/);
      await expect(withScope(pool, S, c => c.query(`UPDATE oge.onboarding_steps SET status='skipped' WHERE run_id=$1 AND key=$2`, [run, key]))).rejects.toThrow(/Guardian signer/);
      await expect(withScope(pool, S, c => c.query(`UPDATE oge.onboarding_steps SET output='{"subjectId":"forged"}' WHERE run_id=$1 AND key=$2`, [run, key]))).rejects.toThrow(/Guardian signer/);
    }
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.onboarding_steps SET status='skipped' WHERE run_id=$1 AND key='brand_assets'`, [run]))).rejects.toThrow(/operator or the Guardian/);
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.onboarding_runs SET status='completed' WHERE id=$1`, [run]))).rejects.toThrow(/completes only when every step/);
    await expect(withScope(pool, S, c => c.query(`INSERT INTO oge.onboarding_runs(tenant_id, brand_id, platform, plan_version, status) VALUES ($1,$2,'google',1,'completed')`, [S.tenantId, S.brandId]))).rejects.toThrow(/start running/);
    // the Guardian role itself is limited to its columns: it cannot confirm for a human
    await expect(withScope(gp, S, c => c.query(`UPDATE oge.onboarding_steps SET operator_input='{}', operator='x' WHERE run_id=$1 AND key='account_created'`, [run]))).rejects.toThrow(/permission denied/);
  });
  it('without a Guardian the fact step cannot complete (fail closed, attempts not consumed); with one, only the Guardian\'s OWN provider readback decides', async () => {
    const S = await freshBrand(pool, 'g-h2b'); const run = await startOnboarding(pool, B(S), 'meta_business');
    const remote = { channel: null as null | { subjectId: string } };
    const base = fakeProvider({ readbackAccount: async () => remote.channel });
    const noG: OnboardingDeps = { ...base };
    let r = await advanceOnboarding(pool, B(S), run, noG); expect(r).toMatchObject({ status: 'wait_user', step: 'account_created' });
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run, 'account_created', 'operator');
    let t = 0; const later = () => new Date(Date.now() + (++t) * 3_600_000);
    for (let i = 0; i < 8; i++) r = await advanceOnboarding(pool, B(S), run, noG, { now: later });
    expect(r).toMatchObject({ status: 'running', step: 'ownership_readback', error: expect.stringContaining('guardian_unavailable') });
    const row = () => withScope(pool, S, c => c.query(`SELECT status, attempts, output FROM oge.onboarding_steps WHERE run_id=$1 AND key='ownership_readback'`, [run]).then(x => x.rows[0]));
    expect(await row()).toMatchObject({ status: 'pending', attempts: 0, output: {} });
    // a Guardian that does not see the account at the provider does not complete it, whatever the engine believes
    const g = guardianService(base, { pool: gp }); const withG: OnboardingDeps = { ...base, guardian: g };
    r = await advanceOnboarding(pool, B(S), run, withG, { now: later });
    expect(r.step).toBe('ownership_readback'); expect((await row()).status).not.toBe('done');
    remote.channel = { subjectId: 'BIZ-1' };
    r = await advanceOnboarding(pool, B(S), run, withG, { now: later });
    expect(r.status).toBe('completed');
    expect(await withScope(pool, S, c => c.query(`SELECT output->>'subjectId' s FROM oge.onboarding_steps WHERE run_id=$1 AND key='ownership_readback'`, [run]).then(x => x.rows[0].s))).toBe('BIZ-1');
  });
  it('the Guardian takes its readback hint from the OPERATOR-confirmed input, not from an `output` an app session wrote while completing the step', async () => {
    const S = await freshBrand(pool, 'g-h2e'); const run = await startOnboarding(pool, B(S), 'meta_business');
    const hints: Record<string, unknown>[] = [];
    const base = fakeProvider({ readbackAccount: async (_s, _p, hint) => { hints.push(hint); return { subjectId: 'REAL-1' }; } });
    const deps: OnboardingDeps = { ...base, guardian: guardianService(base, { pool: gp }) };
    expect(await advanceOnboarding(pool, B(S), run, deps)).toMatchObject({ step: 'account_created' });
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run, 'account_created', 'operator', { subjectId: 'REAL-1' });
    // the app session completes the confirmed step itself and writes a forged output (0025 only requires the confirmation to exist)
    await withScope(pool, S, c => c.query(`UPDATE oge.onboarding_steps SET status='done', output='{"subjectId":"FORGED"}' WHERE run_id=$1 AND key='account_created'`, [run]));
    expect((await advanceOnboarding(pool, B(S), run, deps)).status).toBe('completed');
    expect(hints).toHaveLength(1); expect(hints[0]).toMatchObject({ subjectId: 'REAL-1' });
  });
  it('an unconfigured or unreachable Guardian never exhausts the step (no attempts consumed, run not failed)', async () => {
    const S = await freshBrand(pool, 'g-h2f'); const run = await startOnboarding(pool, B(S), 'meta_business');
    const base = fakeProvider({ readbackAccount: async () => ({ subjectId: 'X1' }) });
    expect((await advanceOnboarding(pool, B(S), run, { ...base, guardian: guardianService(base, { pool: gp }) })).step).toBe('account_created');
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run, 'account_created', 'operator', {});
    const down = { ...base, guardian: new GuardianClient('/nonexistent/guardian.sock', 1000) } as OnboardingDeps;
    const noDeps: OnboardingDeps = { ...base, guardian: guardianService(undefined, { pool: gp }) };
    let t = 0; const later = () => new Date(Date.now() + (++t) * 3_600_000); let r;
    for (const d of [down, noDeps, down, noDeps, down, noDeps]) r = await advanceOnboarding(pool, B(S), run, d, { now: later });
    expect(r).toMatchObject({ status: 'running', step: 'ownership_readback' });
    expect((await withScope(pool, S, c => c.query(`SELECT status, attempts FROM oge.onboarding_steps WHERE run_id=$1 AND key='ownership_readback'`, [run]))).rows[0]).toEqual({ status: 'pending', attempts: 0 });
  });
  it('the Guardian completes only the step the engine claimed (running, in order); it refuses unclaimed / out-of-order / foreign-run requests', async () => {
    const S = await freshBrand(pool, 'g-h2c'); const run = await startOnboarding(pool, B(S), 'meta_business'); const other = await freshBrand(pool, 'g-h2d');
    const g = guardianService(fakeProvider({ readbackAccount: async () => ({ subjectId: 'X' }) }), { pool: gp });
    expect(await g.completeFactStep(B(S), run, 'ownership_readback')).toMatchObject({ retry: expect.stringContaining('claimed running step') });     // still pending, earlier steps not done
    expect(await g.completeFactStep(B(other), run, 'ownership_readback')).toMatchObject({ retry: expect.any(String) });                              // run invisible in another brand's scope
    await expect(g.completeFactStep(B(S), run, 'brand_assets')).rejects.toThrow(/not a fact step/);
  });
});

describe('H3: ownership / crosspost-policy evidence', () => {
  it('a production session cannot create PASS owner/policy evidence without an attestation (FAIL records stay possible)', async () => {
    const S = await freshBrand(pool, 'g-h3');
    const ins = (kind: string, verdict: string) => withScope(pool, S, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,$3,'account','s','x','agent',$4,now()+interval '1 day')`, [S.tenantId, S.brandId, kind, verdict]));
    await expect(ins('owner', 'PASS')).rejects.toThrow(/needs an Ed25519 attestation/);
    await expect(ins('policy', 'PASS')).rejects.toThrow(/needs an Ed25519 attestation/);
    await ins('owner', 'FAIL'); await ins('label', 'PASS');   // other kinds unaffected (QA/rights kinds are reviewer-only, 0038)
  });
  it('lifecycle: a forged / unregistered / wrong-key owner attestation cannot carry OWNERSHIP_READBACK → OAUTH_CONNECTED; a Guardian readback attestation can', async () => {
    const S = await freshBrand(pool, 'g-h3b'); await registerGuardian(S.tenantId); const sub = `${Date.now()}`.slice(0, 15).padEnd(15, '1');
    const acct = await withScope(pool, S, c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status) VALUES ($1,$2,'facebook',$3,'OWNERSHIP_READBACK') RETURNING id`, [S.tenantId, S.brandId, sub]).then(r => r.rows[0].id as string));
    const go = (evidenceId: string) => withScope(pool, S, c => transitionAccount(c, { accountId: acct, to: 'OAUTH_CONNECTED', actor: 't', reason: 't', evidenceId, observedSubjectId: sub, observedBusinessId: null, grantedPermissions: [], requiredPermissions: [] }));
    const rogue = await withScope(pool, S, c => factEvidence(c, { ...S, kind: 'owner', subjectRef: sub, key: crypto.generateKeyPairSync('ed25519').privateKey }));
    await expect(go(rogue)).rejects.toThrow(/evidence_unattested/);
    const stranger = await withScope(pool, S, c => factEvidence(c, { ...S, kind: 'owner', subjectRef: sub, verifiedBy: 'not-registered' }));
    await expect(go(stranger)).rejects.toThrow(/evidence_unattested/);
    // Guardian path: it re-reads the provider and refuses on a different subject / missing account
    const wrong = guardianService(fakeProvider({ readbackAccount: async () => ({ subjectId: 'other-page' }) }), { pool: gp });
    expect(await wrong.attestOwnership(S, acct)).toMatchObject({ ok: false, reason: expect.stringContaining('different subject') });
    expect(await guardianService(fakeProvider(), { pool: gp }).attestOwnership(S, acct)).toMatchObject({ ok: false });
    const g = guardianService(fakeProvider({ readbackAccount: async () => ({ subjectId: sub, ownerBusinessId: null, grantedPermissions: ['a'] }) }), { pool: gp });
    const out = await g.attestOwnership(S, acct); expect(out).toMatchObject({ ok: true, observed: { subjectId: sub, grantedPermissions: ['a'] } });
    if (!out.ok) throw new Error('unreachable');
    await expect(go(out.evidenceId)).resolves.toEqual({ from: 'OWNERSHIP_READBACK', to: 'OAUTH_CONNECTED' });
    const ev = (await withScope(pool, S, c => c.query(`SELECT * FROM oge.evidence_records WHERE id=$1`, [out.evidenceId]))).rows[0];
    expect(ev).toMatchObject({ kind: 'owner', verdict: 'PASS', verified_by: GUARDIAN_PRINCIPAL, subject_ref: sub });
    await withScope(pool, S, async c => expect(await verifyEvidenceRow(c, ev)).toBe(true));
    // the same attestation is useless for another subject / kind (signed fields)
    await withScope(pool, S, async c => { expect(await verifyEvidenceRow(c, { ...ev, subject_ref: 'x' })).toBe(false); expect(await verifyEvidenceRow(c, { ...ev, kind: 'policy' })).toBe(false); });
  });
  it('crosspost policy: the Guardian records the provider-observed setting with a link-exact subject; "unknown" and "on" never read as off', async () => {
    const S = await freshBrand(pool, 'g-h3c'); await registerGuardian(S.tenantId);
    const mk = (platform: string, sub: string) => withScope(pool, S, c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status) VALUES ($1,$2,$3,$4,'OWNERSHIP_READBACK') RETURNING id`, [S.tenantId, S.brandId, platform, sub]).then(r => r.rows[0].id as string));
    const ig = await mk('instagram', `ig${Date.now()}`), fb = await mk('facebook', `${Date.now()}`.padEnd(15, '7'));
    let setting: 'on' | 'off' | 'unknown' = 'unknown';
    const g = guardianService(fakeProvider({ readCrosspostSetting: async () => setting }), { pool: gp });
    expect(await g.attestCrosspostPolicy(S, ig, fb)).toMatchObject({ ok: false });
    setting = 'off';
    const off = await g.attestCrosspostPolicy(S, ig, fb); expect(off).toMatchObject({ ok: true });
    const link = (await withScope(pool, S, c => c.query(`SELECT l.state, e.subject_ref, e.kind FROM oge.account_links l JOIN oge.evidence_records e ON e.id=l.evidence_id WHERE l.source_account_id=$1`, [ig]))).rows[0];
    expect(link).toEqual({ state: 'false', subject_ref: crosspostSubject(ig, fb, 'off'), kind: 'policy' });
    setting = 'on';
    await g.attestCrosspostPolicy(S, ig, fb);
    expect((await withScope(pool, S, c => c.query(`SELECT l.state, e.subject_ref FROM oge.account_links l JOIN oge.evidence_records e ON e.id=l.evidence_id WHERE l.source_account_id=$1`, [ig]))).rows[0]).toEqual({ state: 'true', subject_ref: crosspostSubject(ig, fb, 'on') });
    expect(await g.attestCrosspostPolicy(S, ig, ig)).toMatchObject({ ok: false });
  });
});
