/**
 * Review #9 (composite tenant/brand FKs, claim evidence) and #14b (strict brand scoping, budget brand subtrees) — migration 0004.
 * Oracle: a row may only reference parents of the same tenant AND brand; a brand-narrowed session sees/writes only its brand.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asReviewer, freshBrand } from '../helpers/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { createAccount, reserve, newIdempotencyKey, getAccount } from '../../guardian/budgets/ledger.js';

let pool: Pool;
let A: { tenantId: string; brandId: string }; let A2: string; let B: { tenantId: string; brandId: string };
const T = () => ({ tenantId: A.tenantId });
beforeAll(async () => {
  pool = appPool(6);
  A = await freshBrand(pool, 'rc-a'); B = await freshBrand(pool, 'rc-b');
  A2 = randomUUID(); // second brand of tenant A
  await withScope(pool, T(), c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'A2','USD','America/New_York')`, [A2, A.tenantId, `a2-${A2.slice(0, 8)}`]));
});
afterAll(async () => { await pool.end(); });

const product = (brandId: string) => withScope(pool, T(), c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,$3,'p','apparel') RETURNING id`, [A.tenantId, brandId, `S-${randomUUID().slice(0, 6)}`]).then(r => r.rows[0].id as string));
const evidence = (brandId: string | null, kind = 'product_claim') => withScope(pool, T(), c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,$3,'claim','x','test','t','PASS', now()+interval '1 day') RETURNING id`, [A.tenantId, brandId, kind]).then(r => r.rows[0].id as string));
const claim = (brandId: string, productId: string, ev: string[]) => withScope(pool, T(), c => c.query(`INSERT INTO oge.product_claims(tenant_id, brand_id, product_id, product_revision, claim, status, evidence_ids) VALUES ($1,$2,$3,1,'water reactive','verified',$4)`, [A.tenantId, brandId, productId, ev]));

describe('#9 composite foreign keys', () => {
  it('a claim cannot point at another brand’s product (same tenant)', async () => {
    const p2 = await product(A2);
    await expect(claim(A.brandId, p2, [])).rejects.toThrow(/foreign key/);
    await expect(claim(A2, p2, [])).resolves.toBeDefined();
  });
  it('claim evidence must be product_claim evidence of the same brand', async () => {
    const p = await product(A.brandId);
    await expect(claim(A.brandId, p, [await evidence(A2)])).rejects.toThrow(/not product_claim evidence/);
    await expect(claim(A.brandId, p, [await evidence(null)])).rejects.toThrow(/not product_claim evidence/);
    await expect(claim(A.brandId, p, [await evidence(A.brandId, 'label')])).rejects.toThrow(/not product_claim evidence/);
    await expect(claim(A.brandId, p, [randomUUID()])).rejects.toThrow(/not product_claim evidence/);
    const ok = await evidence(A.brandId);
    await expect(claim(A.brandId, p, [ok, ok])).rejects.toThrow(/duplicate/);
    await expect(claim(A.brandId, p, [ok])).resolves.toBeDefined();
  });
  it('capability cannot bind an account of another brand', async () => {
    const acct = await withScope(pool, T(), c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id) VALUES ($1,$2,'instagram',$3) RETURNING id`, [A.tenantId, A2, `ig-${randomUUID()}`]).then(r => r.rows[0].id));
    await expect(withScope(pool, T(), c => c.query(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, paid, policy_version, valid_until)
      VALUES ($1,$2,$3,'meta','instagram','publish_short_video','v','DESIGNED',false,1,now()+interval '1 day')`, [A.tenantId, A.brandId, acct]))).rejects.toThrow(/foreign key/);
  });
  it('cross-tenant id reference is rejected (no FK existence oracle)', async () => {
    const now = new Date(), end = new Date(Date.now() + 86400_000);
    const bRoot = await createAccount(pool, { tenantId: B.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 100, periodStart: now, periodEnd: end });
    await expect(withScope(pool, T(), c => c.query(`INSERT INTO oge.budget_reservations(tenant_id, leaf_account_id, idempotency_key, amount_minor, currency) VALUES ($1,$2,$3,1,'USD')`, [A.tenantId, bRoot, newIdempotencyKey()]))).rejects.toThrow(/foreign key/);
    await expect(withScope(pool, T(), c => c.query(`INSERT INTO oge.budget_accounts(tenant_id, parent_id, scope_kind, scope_ref, currency, limit_minor, period_start, period_end) VALUES ($1,$2,'provider','x','USD',1,now(),now()+interval '1 day')`, [A.tenantId, bRoot]))).rejects.toThrow();
  });
});

describe('#14b strict brand scoping', () => {
  it('tenant-wide (NULL-brand) jobs are invisible and unwritable for a brand session', async () => {
    const j = (await enqueue(pool, T(), { kind: 'test', operation: 'op', logicalId: `tw-${randomUUID()}`, revision: 1, payload: {}, autonomyClass: 'A0' })).job.id;
    expect((await withScope(pool, A, c => c.query(`SELECT 1 FROM oge.jobs WHERE id=$1`, [j]))).rowCount).toBe(0);
    expect((await withScope(pool, T(), c => c.query(`SELECT 1 FROM oge.jobs WHERE id=$1`, [j]))).rowCount).toBe(1);
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id) VALUES ($1,NULL,'x','y','z','w')`, [A.tenantId]))).rejects.toThrow(/row-level security/);
  });
  it('brand session cannot create tenant-wide or foreign-brand evidence, but can read tenant-wide evidence', async () => {
    await expect(asReviewer(A, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,NULL,'rights','a','x','t','t','PASS',now()+interval '1 day')`, [A.tenantId]))).rejects.toThrow(/row-level security/);
    await expect(asReviewer(A, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,'rights','a','x','t','t','PASS',now()+interval '1 day')`, [A.tenantId, A2]))).rejects.toThrow(/row-level security/);
    const tw = await evidence(null, 'research');
    expect((await withScope(pool, A, c => c.query(`SELECT 1 FROM oge.evidence_records WHERE id=$1`, [tw]))).rowCount).toBe(1);
  });
  it('budget: brand sees tenant ancestors and its own subtree only; cannot change limits or create tenant-wide accounts', async () => {
    const now = new Date(), end = new Date(Date.now() + 86400_000);
    const root = await createAccount(pool, T(), { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 1000, periodStart: now, periodEnd: end });
    const prov = await createAccount(pool, T(), { parentId: root, scopeKind: 'provider', scopeRef: 'meta', currency: 'USD', limitMinor: 800, periodStart: now, periodEnd: end });
    const bA = await createAccount(pool, A, { parentId: prov, scopeKind: 'brand', scopeRef: A.brandId, currency: 'USD', limitMinor: 300, periodStart: now, periodEnd: end });
    const bA2 = await createAccount(pool, T(), { parentId: prov, scopeKind: 'brand', scopeRef: A2, brandId: A2, currency: 'USD', limitMinor: 300, periodStart: now, periodEnd: end });
    expect(await getAccount(pool, A, bA2)).toBeNull();                 // other brand's subtree invisible
    expect(await getAccount(pool, A, root)).not.toBeNull();            // ancestors visible (root-first lock chain)
    await expect(createAccount(pool, A, { parentId: null, scopeKind: 'overall', scopeRef: 'x', currency: 'USD', limitMinor: 1, periodStart: now, periodEnd: end })).rejects.toThrow(/row-level security/);
    await expect(createAccount(pool, A, { parentId: bA2, scopeKind: 'campaign', scopeRef: 'c', currency: 'USD', limitMinor: 1, periodStart: now, periodEnd: end })).rejects.toThrow(/not found|parent brand/);
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.budget_accounts SET limit_minor = 999999 WHERE id=$1`, [root]))).rejects.toThrow(/cannot change budget limits/);
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.budget_accounts SET brand_id=$2 WHERE id=$1`, [prov, A.brandId]))).rejects.toThrow(/immutable/);
    // Reservation in the brand session works and carries the brand; the other brand cannot see it.
    const r = await reserve(pool, A, { leafAccountId: bA, idempotencyKey: newIdempotencyKey(), amountMinor: 50, currency: 'USD' });
    expect(r.status).toBe('RESERVED');
    const row = await withScope(pool, T(), c => c.query(`SELECT brand_id FROM oge.budget_reservations WHERE id=$1`, [r.reservationId]).then(x => x.rows[0]));
    expect(row.brand_id).toBe(A.brandId);
    expect((await withScope(pool, { tenantId: A.tenantId, brandId: A2 }, c => c.query(`SELECT 1 FROM oge.budget_reservations WHERE id=$1`, [r.reservationId]))).rowCount).toBe(0);
    expect((await getAccount(pool, T(), root))!.reservedMinor).toBe(50);
  });
});
