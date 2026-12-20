/**
 * T21 (local): platform-independent account lifecycle incl. assisted Facebook Page onboarding. Oracle: a Page reaches
 * OAUTH_CONNECTED only when readback shows the registered Page id + business AND same-brand owner evidence AND all required
 * permissions; losing authority bumps the permission epoch (signed approvals die). No real Meta call is made.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { factEvidence, registerGuardian, GUARDIAN, guardianService } from '../helpers/signers.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import { transitionAccount, accountStateForError, type AccountState } from '../../engines/account-lifecycle/lifecycle.js';

let pool: Pool;
beforeAll(() => { pool = appPool(3); });
afterAll(async () => { await pool.end(); });
const PAGE = '104857600123456', BIZ = '987654321012345';
const REQ = ['pages_manage_posts', 'pages_read_engagement', 'pages_show_list'];

async function page(s: { tenantId: string; brandId: string }, status: AccountState = 'SETUP_IN_PROGRESS') {
  return withScope(pool, s, c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, owner_business_ref) VALUES ($1,$2,'facebook',$3,$4,$5) RETURNING id`,
    [s.tenantId, s.brandId, `${PAGE}${Math.floor(Math.random() * 1000)}`.slice(0, 18), status, BIZ]).then(r => r.rows[0].id as string));
}
const subject = (s: { tenantId: string; brandId: string }, id: string) => withScope(pool, s, c => c.query(`SELECT provider_subject_id FROM oge.account_registry WHERE id=$1`, [id]).then(r => r.rows[0].provider_subject_id as string));
const evidence = (s: { tenantId: string; brandId: string }, kind: string, subjectRef: string, verdict = 'PASS') => withScope(pool, s, c => (kind === 'owner' || kind === 'policy') && verdict === 'PASS' ? factEvidence(c, { tenantId: s.tenantId, brandId: s.brandId, kind, subjectRef, validUntil: new Date(Date.now() + 86_400_000) }) : c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,$3,'account',$4,'graph-readback','test',$5, now()+interval '1 day') RETURNING id`, [s.tenantId, s.brandId, kind, subjectRef, verdict]).then(r => r.rows[0].id as string));
const go = (s: { tenantId: string; brandId: string }, accountId: string, to: AccountState, extra: object = {}) => withScope(pool, s, c => transitionAccount(c, { accountId, to, actor: 'test', reason: 't', ...extra }));

describe('assisted Facebook Page onboarding', () => {
  it('happy path to OAUTH_CONNECTED records ownership, permissions; audit written', async () => {
    const s = await freshBrand(pool, 'fb-life'); const id = await page(s); const sub = await subject(s, id);
    await go(s, id, 'WAIT_USER'); await go(s, id, 'OWNERSHIP_READBACK');
    const ev = await evidence(s, 'owner', sub);
    await go(s, id, 'OAUTH_CONNECTED', { evidenceId: ev, observedSubjectId: sub, observedBusinessId: BIZ, grantedPermissions: [...REQ, 'pages_manage_engagement'], requiredPermissions: REQ });
    const row = await withScope(pool, s, c => c.query(`SELECT status, ownership_verified_at IS NOT NULL AS own, granted_permissions FROM oge.account_registry WHERE id=$1`, [id]).then(r => r.rows[0]));
    expect(row).toMatchObject({ status: 'OAUTH_CONNECTED', own: true }); expect(row.granted_permissions).toContain('pages_manage_posts');
    const a = await withScope(pool, s, c => c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE object_id=$1 AND action='account.transition'`, [id]).then(r => r.rows[0].n));
    expect(a).toBe(3);
  });
  it.each([
    ['other Page id in readback', { observedSubjectId: '111111111111', observedBusinessId: BIZ }, /subject_mismatch/],
    ['Page owned by another business', { observedBusinessId: '222222222222' }, /business_mismatch/],
    ['missing permission', { grantedPermissions: ['pages_show_list'] }, /permissions_missing/],
    ['no evidence', { evidenceId: null }, /evidence_required/],
  ])('refused: %s', async (_n, over, re) => {
    const s = await freshBrand(pool, 'fb-neg'); const id = await page(s, 'OWNERSHIP_READBACK'); const sub = await subject(s, id);
    const ev = await evidence(s, 'owner', sub);
    await expect(go(s, id, 'OAUTH_CONNECTED', { evidenceId: ev, observedSubjectId: sub, observedBusinessId: BIZ, grantedPermissions: REQ, requiredPermissions: REQ, ...over })).rejects.toThrow(re);
    expect(await withScope(pool, s, c => c.query(`SELECT status FROM oge.account_registry WHERE id=$1`, [id]).then(r => r.rows[0].status))).toBe('OWNERSHIP_READBACK');
  });
  it('evidence of another brand, FAIL verdict or about another subject is refused', async () => {
    const s = await freshBrand(pool, 'fb-ev'); const id = await page(s, 'OWNERSHIP_READBACK'); const sub = await subject(s, id);
    const other = randomUUID();
    await withScope(pool, { tenantId: s.tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'o','USD','America/New_York')`, [other, s.tenantId, `o-${other.slice(0, 8)}`]));
    const base = { observedSubjectId: sub, observedBusinessId: BIZ, grantedPermissions: REQ, requiredPermissions: REQ };
    await expect(go(s, id, 'OAUTH_CONNECTED', { ...base, evidenceId: await evidence({ tenantId: s.tenantId, brandId: other }, 'owner', sub) })).rejects.toThrow(/evidence_invalid/);
    await expect(go(s, id, 'OAUTH_CONNECTED', { ...base, evidenceId: await evidence(s, 'owner', sub, 'FAIL') })).rejects.toThrow(/evidence_invalid/);
    await expect(go(s, id, 'OAUTH_CONNECTED', { ...base, evidenceId: await evidence(s, 'owner', '999999999999') })).rejects.toThrow(/another subject/);
  });
  it('illegal jumps are refused (no skipping ownership readback, no re-creating after UNKNOWN_CREATION)', async () => {
    const s = await freshBrand(pool, 'fb-ill'); const id = await page(s);
    await expect(go(s, id, 'ACTIVE')).rejects.toThrow(/illegal_transition/);
    await go(s, id, 'UNKNOWN_CREATION');
    await expect(go(s, id, 'SETUP_IN_PROGRESS')).rejects.toThrow(/illegal_transition/);
  });
  it('token expiry / revocation → RECONNECT bumps the permission epoch; policy block → SUSPENDED', async () => {
    expect(accountStateForError('auth')).toBe('RECONNECT'); expect(accountStateForError('policy')).toBe('SUSPENDED'); expect(accountStateForError('transient')).toBeNull();
    // An ACTIVE Page must have verified ownership (0007 account_guard) — build it the legitimate way.
    const s = await freshBrand(pool, 'fb-rev'); const id = await page(s, 'OWNERSHIP_READBACK'); const sub = await subject(s, id);
    await go(s, id, 'OAUTH_CONNECTED', { evidenceId: await evidence(s, 'owner', sub), observedSubjectId: sub, observedBusinessId: BIZ, grantedPermissions: REQ, requiredPermissions: REQ });
    await go(s, id, 'PROFILE_VERIFIED', { evidenceId: await evidence(s, 'label', sub) });
    await go(s, id, 'READY_FOR_PILOT', { evidenceId: await evidence(s, 'policy', sub) });
    await go(s, id, 'ACTIVE');
    await expect(withScope(pool, s, c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status) VALUES ($1,$2,'facebook','5555555555','ACTIVE')`, [s.tenantId, s.brandId]))).rejects.toThrow(/requires verified ownership/);
    const e0 = await withScope(pool, s, c => c.query(`SELECT permission_epoch FROM oge.account_registry WHERE id=$1`, [id]).then(r => r.rows[0].permission_epoch));
    await go(s, id, 'RECONNECT');
    const e1 = await withScope(pool, s, c => c.query(`SELECT permission_epoch FROM oge.account_registry WHERE id=$1`, [id]).then(r => r.rows[0].permission_epoch));
    expect(e1).toBe(e0 + 1);
  });
  it('another brand cannot transition this Page (RLS)', async () => {
    const s = await freshBrand(pool, 'fb-iso'); const id = await page(s);
    const o = await freshBrand(pool, 'fb-iso-o');
    await expect(go(o, id, 'WAIT_USER')).rejects.toThrow(/not found in scope/);
  });
});
