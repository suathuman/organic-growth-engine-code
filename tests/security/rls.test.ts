/**
 * T04 / T17 (local): tenant + brand isolation on real PostgreSQL through the unprivileged app role.
 * Oracle: rows created under scope B must be invisible / unwritable under scope A — independent of implementation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, ownerPool } from '../helpers/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';

let pool: Pool, owner: Pool;
let A: { tenantId: string; brandId: string }, B: { tenantId: string; brandId: string };

beforeAll(async () => {
  pool = appPool(); owner = ownerPool();
  A = await freshBrand(pool, 'rls-a'); B = await freshBrand(pool, 'rls-b');
  // Seed tenant B with rows in many tables.
  await withScope(pool, B, async c => {
    const p = await c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'SKU-B','B product','apparel') RETURNING id`, [B.tenantId, B.brandId]);
    await c.query(`INSERT INTO oge.product_claims(tenant_id, brand_id, product_id, product_revision, claim) VALUES ($1,$2,$3,1,'claim B')`, [B.tenantId, B.brandId, p.rows[0].id]);
    await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id) VALUES ($1,$2,'instagram','ig-B-1')`, [B.tenantId, B.brandId]);
    await c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,10,'video/mp4','b/x','fixture',false)`, [B.tenantId, B.brandId, 'b'.repeat(64)]);
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id) VALUES ($1,$2,'test','seed','brand',$3)`, [B.tenantId, B.brandId, B.brandId]);
    await c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,'label','asset','x','test','test','PASS', now() + interval '1 day')`, [B.tenantId, B.brandId]);   // 0038: QA/rights kinds need the reviewer role
  });
  await enqueue(pool, B, { kind: 'test', operation: 'noop', logicalId: 'b-job', revision: 1, payload: { x: 1 }, autonomyClass: 'A0' });
});
afterAll(async () => { await pool.end(); await owner.end(); });

const TABLES = ['brands', 'products', 'product_claims', 'account_registry', 'media_assets', 'audit_events', 'evidence_records', 'jobs'];

describe('role hardening', () => {
  it('oge_app is not superuser, cannot bypass RLS and owns no oge relation', async () => {
    const r = await pool.query(`SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user`);
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false });
    const owned = await pool.query(`SELECT count(*)::int n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='oge' AND pg_get_userbyid(c.relowner)=current_user`);
    expect(owned.rows[0].n).toBe(0);
  });
  it('every oge table except the global markets reference has ENABLE + FORCE RLS', async () => {
    const r = await owner.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='oge' AND c.relkind='r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`);
    expect(r.rows.map(x => x.relname)).toEqual(['markets']);
  });
  it('app role has no DELETE privilege on any oge table', async () => {
    const r = await pool.query(`SELECT count(*)::int n FROM information_schema.table_privileges WHERE table_schema='oge' AND grantee='oge_app' AND privilege_type='DELETE'`);
    expect(r.rows[0].n).toBe(0);
    await expect(withScope(pool, B, c => c.query('DELETE FROM oge.jobs'))).rejects.toThrow(/permission denied/);
  });
  it('markets is read-only for the app role', async () => {
    await expect(pool.query(`INSERT INTO oge.markets VALUES ('ZZ','x','{x}','XXX','{UTC}',1)`)).rejects.toThrow(/permission denied/);
  });
});

describe('cross-tenant isolation', () => {
  it.each(TABLES)('tenant A sees zero rows of tenant B in %s', async table => {
    const fromB = await withScope(pool, B, c => c.query(`SELECT count(*)::int n FROM oge.${table}`));
    expect(fromB.rows[0].n).toBeGreaterThan(0);
    const fromA = await withScope(pool, A, c => c.query(`SELECT count(*)::int n FROM oge.${table} WHERE tenant_id = $1`, [B.tenantId]));
    expect(fromA.rows[0].n).toBe(0);
  });
  it('no scope set → no rows at all (fail closed)', async () => {
    for (const t of TABLES) expect((await pool.query(`SELECT count(*)::int n FROM oge.${t}`)).rows[0].n).toBe(0);
  });
  it('tenants table: a tenant sees only itself', async () => {
    const r = await withScope(pool, A, c => c.query('SELECT id FROM oge.tenants'));
    expect(r.rows.map(x => x.id)).toEqual([A.tenantId]);
  });
  it('insert with foreign tenant_id is rejected by WITH CHECK', async () => {
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'X','x','apparel')`, [B.tenantId, B.brandId])))
      .rejects.toThrow(/row-level security/);
  });
  it('update of foreign rows affects 0 rows', async () => {
    const r = await withScope(pool, A, c => c.query(`UPDATE oge.products SET title='pwned' WHERE tenant_id=$1`, [B.tenantId]));
    expect(r.rowCount).toBe(0);
    const check = await withScope(pool, B, c => c.query(`SELECT title FROM oge.products WHERE sku='SKU-B'`));
    expect(check.rows[0].title).toBe('B product');
  });
  it('cross-tenant foreign keys are impossible (composite tenant FK)', async () => {
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'X2','x','apparel')`, [A.tenantId, B.brandId])))
      .rejects.toThrow();
  });
  it('forged tenant id that does not exist sees nothing', async () => {
    const r = await withScope(pool, { tenantId: randomUUID() }, c => c.query('SELECT count(*)::int n FROM oge.jobs'));
    expect(r.rows[0].n).toBe(0);
  });
  it('scope does not leak across pooled connections (SET LOCAL)', async () => {
    const single = appPool(1);
    try {
      await withScope(single, A, c => c.query('SELECT 1'));
      const r = await single.query(`SELECT coalesce(current_setting('app.tenant_id', true), '') AS t`);
      expect(r.rows[0].t).toBe('');
    } finally { await single.end(); }
  });
  it('malformed scope ids are rejected before reaching SQL', async () => {
    await expect(withScope(pool, { tenantId: "x' OR 1=1 --" }, c => c.query('SELECT 1'))).rejects.toThrow(/invalid tenant scope/);
  });
});

describe('brand narrowing within one tenant', () => {
  it('brand-scoped session cannot see sibling brand rows', async () => {
    const t = await freshBrand(pool, 'rls-multi');
    const brand2 = randomUUID();
    await withScope(pool, { tenantId: t.tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'Second','EUR','Europe/Berlin')`, [brand2, t.tenantId, `b2-${brand2.slice(0, 8)}`]));
    await withScope(pool, { tenantId: t.tenantId, brandId: brand2 }, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'S2','second','home')`, [t.tenantId, brand2]));
    const narrowed = await withScope(pool, { tenantId: t.tenantId, brandId: t.brandId }, c => c.query('SELECT brand_id FROM oge.products'));
    expect(narrowed.rows).toEqual([]);
    await expect(withScope(pool, { tenantId: t.tenantId, brandId: t.brandId }, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'S3','x','home')`, [t.tenantId, brand2])))
      .rejects.toThrow(/row-level security/);
  });
});

describe('immutability', () => {
  it('audit events, evidence and manifests cannot be updated', async () => {
    await expect(withScope(pool, B, c => c.query(`UPDATE oge.audit_events SET action='x'`))).rejects.toThrow();
    await expect(withScope(pool, B, c => c.query(`UPDATE oge.evidence_records SET verdict='FAIL'`))).rejects.toThrow();
  });
  it('global stop can only be created through the definer function, not inserted directly', async () => {
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.stops(tenant_id, level, reason, requested_by) VALUES (NULL,'global','x','test')`))).rejects.toThrow();
  });
});
