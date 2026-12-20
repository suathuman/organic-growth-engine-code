/**
 * 0035 (DIRECTIVE-004 item 2; security review 2026-11-30 Sec-H2, M1, M2) on real PG.
 * Sec-H2: `tenant_session()` is GUC-only, so an app session can always make itself a "tenant session" (app.brand_id=''). Every
 * privileged act formerly gated on it is now bound to the oge_operator ROLE. Each case proves both sides: the app role in a
 * tenant session is refused (the forged scope buys nothing), the operator role in the same scope succeeds.
 * M1: tenant creation is not executable by the app role. M2: the post-ownership lookup answers mine/other/unknown, never an id.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asOperator, bootstrapTenant, freshBrand } from '../helpers/db.js';

let pool: Pool; let A: { tenantId: string; brandId: string }; let B2: string; let acctA = '', acctB2 = '';
const T = () => ({ tenantId: A.tenantId });
const hex = () => crypto.randomBytes(32).toString('hex');
async function shared(scope: { tenantId: string; brandId: string }, accountId: string, remote: string, canonicalOverride?: string) {
  return withScope(pool, scope, async c => {
    const canonical = canonicalOverride ?? JSON.stringify({ accountId, platform: 'instagram', schema: 'oge.publication.v1' });
    const m = (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`,
      [scope.tenantId, scope.brandId, hex(), canonical, crypto.createHash('sha256').update(canonical).digest('hex')])).rows[0].id;
    await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, remote_id) VALUES ($1,$2,$3,'PUBLIC_VERIFIED',$4)`, [scope.tenantId, scope.brandId, m, remote]);
  });
}
beforeAll(async () => {
  pool = appPool(4); A = await freshBrand(pool, 'rbp-a'); B2 = randomUUID();
  await withScope(pool, T(), c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'b2','USD','America/New_York')`, [B2, A.tenantId, `b2-${B2.slice(0, 8)}`]));
  const mk = (b: string, subj: string) => withScope(pool, { tenantId: A.tenantId, brandId: b }, c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id) VALUES ($1,$2,'instagram',$3) RETURNING id`, [A.tenantId, b, subj]).then(r => r.rows[0].id as string));
  acctA = await mk(A.brandId, `1784${Date.now()}1`); acctB2 = await mk(B2, `1784${Date.now()}2`);
});
afterAll(async () => { await pool.end(); });

describe('Sec-H2: privileged acts are bound to the operator ROLE, not to the forgeable tenant session', () => {
  it('stops: the app cannot lift a brand/account stop even as a tenant session; the operator can', async () => {
    const id = (await withScope(pool, A, c => c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'brand',$2,'x','y') RETURNING id`, [A.tenantId, A.brandId]))).rows[0].id;
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.stops SET active=false WHERE id=$1`, [id]))).rejects.toThrow(/permission denied/);
    expect((await asOperator(T(), c => c.query(`UPDATE oge.stops SET active=false, cleared_at=now() WHERE id=$1`, [id]))).rowCount).toBe(1);
  });
  it('raising a stop stays open to the app (protective act)', async () => {
    await expect(withScope(pool, T(), c => c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'account',$2,'x','y')`, [A.tenantId, acctA]))).resolves.toBeDefined();
  });
  it('tenants: the app cannot rename / alter its tenant; the operator can', async () => {
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.tenants SET name='hijack' WHERE id=$1`, [A.tenantId]))).rejects.toThrow(/permission denied/);
    expect((await asOperator(T(), c => c.query(`UPDATE oge.tenants SET name=name WHERE id=$1`, [A.tenantId]))).rowCount).toBe(1);
  });
  it('policy_versions: the app cannot write a policy version; the operator can', async () => {
    await expect(withScope(pool, T(), c => c.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,77,$2,'{}',false)`, [A.tenantId, hex()]))).rejects.toThrow(/permission denied/);
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.policy_versions SET active=false WHERE tenant_id=$1`, [A.tenantId]))).rejects.toThrow(/permission denied/);
    await expect(asOperator(T(), c => c.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,78,$2,'{}',false)`, [A.tenantId, hex()]))).resolves.toBeDefined();
  });
  it('store_connections: the app cannot register a store (where webhook secrets resolve); the operator can', async () => {
    const ins = (shop: string) => `INSERT INTO oge.store_connections(tenant_id, brand_id, platform, shop_domain, webhook_secret_ref, api_version, shop_currency) VALUES ($1,$2,'shopify','${shop}','keychain:oge/shopify/${shop}/webhook','2026-01','USD')`;
    const s1 = `rbp-${randomUUID().slice(0, 8)}.myshopify.com`, s2 = `rbp-${randomUUID().slice(0, 8)}.myshopify.com`;
    await expect(withScope(pool, T(), c => c.query(ins(s1), [A.tenantId, A.brandId]))).rejects.toThrow(/permission denied/);
    await expect(asOperator(T(), c => c.query(ins(s2), [A.tenantId, A.brandId]))).resolves.toBeDefined();
  });
  it('the operator role is still tenant-scoped (role ≠ cross-tenant)', async () => {
    const other = await bootstrapTenant(`rbp-other-${randomUUID().slice(0, 6)}`);
    expect((await asOperator({ tenantId: other }, c => c.query(`UPDATE oge.tenants SET name='x' WHERE id=$1`, [A.tenantId]))).rowCount).toBe(0);
  });
});

describe('M1: tenant creation is a bootstrap act', () => {
  it('oge_app cannot execute create_tenant', async () => {
    await expect(pool.query(`SELECT oge.create_tenant('rbp-nope')`)).rejects.toThrow(/permission denied/);
  });
});

describe('M2: post ownership answers mine / other / unknown, never an id', () => {
  it('the old id-returning lookup is no longer callable by the app', async () => {
    await expect(withScope(pool, A, c => c.query(`SELECT oge.post_owner_account('instagram','x')`))).rejects.toThrow(/permission denied/);
  });
  it('mine / other / unknown', async () => {
    const ra = `ig_${randomUUID().slice(0, 8)}`, rb = `ig_${randomUUID().slice(0, 8)}`;
    await shared(A, acctA, ra); await shared({ tenantId: A.tenantId, brandId: B2 }, acctB2, rb);
    const ask = (ref: string, acct: string) => withScope(pool, A, c => c.query(`SELECT oge.post_ownership('instagram',$1,$2) AS o`, [ref, acct])).then(r => r.rows[0].o);
    expect(await ask(ra, acctA)).toBe('mine');
    expect(await ask(rb, acctA)).toBe('other');                     // another brand's post: quarantine signal, but no id leaves the function
    expect(await ask(`ig_${randomUUID()}`, acctA)).toBe('unknown');
  });
  it('a brand session asking on behalf of an account it cannot see learns nothing', async () => {
    const rb = `ig_${randomUUID().slice(0, 8)}`; await shared({ tenantId: A.tenantId, brandId: B2 }, acctB2, rb);
    expect((await withScope(pool, A, c => c.query(`SELECT oge.post_ownership('instagram',$1,$2) AS o`, [rb, acctB2]))).rows[0].o).toBe('unknown');
  });
  it('one malformed manifest does not break the lookup for the tenant', async () => {
    const bad = `ig_${randomUUID().slice(0, 8)}`;
    await shared(A, acctA, bad, JSON.stringify({ accountId: 'not-a-uuid', platform: 'instagram', schema: 'oge.publication.v1' }));
    const good = `ig_${randomUUID().slice(0, 8)}`; await shared(A, acctA, good);
    expect((await withScope(pool, A, c => c.query(`SELECT oge.post_ownership('instagram',$1,$2) AS o`, [bad, acctA]))).rows[0].o).toBe('unknown');
    expect((await withScope(pool, A, c => c.query(`SELECT oge.post_ownership('instagram',$1,$2) AS o`, [good, acctA]))).rows[0].o).toBe('mine');
  });
});
