/**
 * Review #9 follow-up: FK errors must not reveal whether an id exists in ANOTHER tenant/brand. Oracle: inserting a reference to
 * a random (non-existent) id and to a real foreign id must fail with the SAME constraint name.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { createAccount, newIdempotencyKey } from '../../guardian/budgets/ledger.js';

let pool: Pool;
beforeAll(() => { pool = appPool(3); });
afterAll(async () => { await pool.end(); });
const fail = async (fn: () => Promise<unknown>) => { try { await fn(); return 'NO_ERROR'; } catch (e) { return (e as { constraint?: string }).constraint ?? (e as Error).message; } };

it('cross-tenant: reservation leaf id — random vs real foreign id give the same error', async () => {
  const A = await freshBrand(pool, 'o-a'); const B = await freshBrand(pool, 'o-b');
  const now = new Date(), end = new Date(Date.now() + 86400_000);
  const bRoot = await createAccount(pool, { tenantId: B.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 100, periodStart: now, periodEnd: end });
  const ins = (leaf: string) => () => withScope(pool, { tenantId: A.tenantId }, c => c.query(`INSERT INTO oge.budget_reservations(tenant_id, leaf_account_id, idempotency_key, amount_minor, currency) VALUES ($1,$2,$3,1,'USD')`, [A.tenantId, leaf, newIdempotencyKey()]));
  const r1 = await fail(ins(randomUUID())); const r2 = await fail(ins(bRoot));
  console.log('fk-oracle reservation', r1, r2);
  expect(r1).not.toBe('NO_ERROR'); expect(r2).toBe(r1);
});
it('cross-brand: claim product id — random vs real other-brand product give the same error', async () => {
  const A = await freshBrand(pool, 'o-c'); const T = { tenantId: A.tenantId }; const A2 = randomUUID();
  await withScope(pool, T, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'x','USD','America/New_York')`, [A2, A.tenantId, `x-${A2.slice(0, 8)}`]));
  const p2 = await withScope(pool, T, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'S','p','apparel') RETURNING id`, [A.tenantId, A2]).then(r => r.rows[0].id));
  const ins = (pid: string) => () => withScope(pool, A, c => c.query(`INSERT INTO oge.product_claims(tenant_id, brand_id, product_id, product_revision, claim) VALUES ($1,$2,$3,1,'c')`, [A.tenantId, A.brandId, pid]));
  const r1 = await fail(ins(randomUUID())); const r2 = await fail(ins(p2));
  console.log('fk-oracle claim', r1, r2);
  expect(r1).not.toBe('NO_ERROR'); expect(r2).toBe(r1);
});
