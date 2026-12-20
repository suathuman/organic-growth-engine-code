import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fc from 'fast-check';
import { appPool } from '../helpers/db.js';
import { freshBrand } from '../helpers/db.js';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { createAccount, reserve, settle, release, getAccount, newIdempotencyKey, BudgetError } from '../../guardian/budgets/ledger.js';

const CONCURRENCY = 24; // separate pg connections
let pool: Pool;
beforeAll(() => { pool = appPool(CONCURRENCY); });
afterAll(async () => { await pool.end(); });

const past = new Date(Date.now() - 86_400_000 * 30), future = new Date(Date.now() + 86_400_000 * 30);
const acct = (s: Scope, parentId: string | null, scopeKind: any, scopeRef: string, limitMinor: number, extra: any = {}) =>
  createAccount(pool, s, { parentId, scopeKind, scopeRef, currency: 'USD', limitMinor, periodStart: past, periodEnd: future, ...extra });

interface Tree { scope: Scope; root: string; providers: string[]; leaves: string[] }
/** 3 levels: overall(root) -> 2 providers -> 2 campaign leaves each. */
async function tree(label: string, rootLimit: number, provLimit: number, leafLimit: number): Promise<Tree> {
  const { tenantId } = await freshBrand(pool, label);
  const scope = { tenantId };
  const root = await acct(scope, null, 'overall', 'all', rootLimit);
  const providers: string[] = [], leaves: string[] = [];
  for (const p of ['meta', 'tiktok']) {
    const pid = await acct(scope, root, 'provider', p, provLimit); providers.push(pid);
    for (const l of ['c1', 'c2']) leaves.push(await acct(scope, pid, 'campaign', `${p}-${l}`, leafLimit));
  }
  return { scope, root, providers, leaves };
}

/** Exact invariants over a tenant's whole forest, evaluated in SQL as oge_app. */
async function checkInvariants(scope: Scope) {
  const rows = await withScope(pool, scope, async c => (await c.query<{ id: string; reserved_minor: string; settled_minor: string; limit_minor: string; exp_res: string; exp_set: string }>(`
    WITH RECURSIVE sub(anc, id) AS (
      SELECT id, id FROM oge.budget_accounts
      UNION ALL SELECT s.anc, a.id FROM sub s JOIN oge.budget_accounts a ON a.parent_id = s.id)
    SELECT a.id, a.reserved_minor::text, a.settled_minor::text, a.limit_minor::text,
      COALESCE((SELECT sum(r.amount_minor) FROM sub s JOIN oge.budget_reservations r ON r.leaf_account_id = s.id WHERE s.anc = a.id AND r.state = 'RESERVED'),0)::text AS exp_res,
      COALESCE((SELECT sum(r.settled_minor) FROM sub s JOIN oge.budget_reservations r ON r.leaf_account_id = s.id WHERE s.anc = a.id AND r.state = 'SETTLED'),0)::text AS exp_set
    FROM oge.budget_accounts a`)).rows);
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) {
    expect(r.reserved_minor).toBe(r.exp_res);
    expect(r.settled_minor).toBe(r.exp_set);
    expect(BigInt(r.reserved_minor) + BigInt(r.settled_minor)).toBeLessThanOrEqual(BigInt(r.limit_minor));
  }
}

describe('budget ledger (PostgreSQL, oge_app)', () => {
  it('createAccount enforces currency and limit vs parent', async () => {
    const t = await tree('acct', 1000, 600, 300);
    await expect(createAccount(pool, t.scope, { parentId: t.root, scopeKind: 'provider', scopeRef: 'x', currency: 'EUR', limitMinor: 10, periodStart: past, periodEnd: future })).rejects.toMatchObject({ code: 'CURRENCY_MISMATCH' });
    await expect(acct(t.scope, t.root, 'provider', 'big', 1001)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDS_PARENT' });
    await expect(acct(t.scope, t.root, 'overall', 'bad', 5)).rejects.toBeInstanceOf(BudgetError);
    await expect(acct(t.scope, t.providers[0]!, 'provider', 'same-rank', 5)).rejects.toMatchObject({ code: 'INVALID_HIERARCHY' });
  });

  it('invalid amounts are rejected', async () => {
    const t = await tree('amt', 1000, 600, 300);
    for (const bad of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '5', true, false, null, undefined, 1n, {}, [5]] as unknown[]) {
      await expect(reserve(pool, t.scope, { leafAccountId: t.leaves[0]!, idempotencyKey: newIdempotencyKey(), amountMinor: bad as number, currency: 'USD' })).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
    }
    await expect(reserve(pool, t.scope, { leafAccountId: t.leaves[0]!, idempotencyKey: 'zz', amountMinor: 5, currency: 'USD' })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(reserve(pool, t.scope, { leafAccountId: t.leaves[0]!, idempotencyKey: newIdempotencyKey(), amountMinor: 5, currency: 'EUR' })).rejects.toMatchObject({ code: 'CURRENCY_MISMATCH' });
    await checkInvariants(t.scope);
    expect(await getAccount(pool, t.scope, t.root)).toMatchObject({ reservedMinor: 0 });
  });

  it('idempotent replay and conflict', async () => {
    const t = await tree('idem', 1000, 600, 300);
    const key = newIdempotencyKey();
    const a = await reserve(pool, t.scope, { leafAccountId: t.leaves[0]!, idempotencyKey: key, amountMinor: 100, currency: 'USD' });
    expect(a.status).toBe('RESERVED');
    const b = await reserve(pool, t.scope, { leafAccountId: t.leaves[0]!, idempotencyKey: key, amountMinor: 100, currency: 'USD' });
    expect(b).toMatchObject({ status: 'EXISTS', reservationId: a.reservationId });
    expect((await getAccount(pool, t.scope, t.root))!.reservedMinor).toBe(100);
    expect((await reserve(pool, t.scope, { leafAccountId: t.leaves[0]!, idempotencyKey: key, amountMinor: 101, currency: 'USD' })).status).toBe('CONFLICT');
    expect((await reserve(pool, t.scope, { leafAccountId: t.leaves[1]!, idempotencyKey: key, amountMinor: 100, currency: 'USD' })).status).toBe('CONFLICT');
    expect((await getAccount(pool, t.scope, t.root))!.reservedMinor).toBe(100);
    // parallel same-key replays across two leaves: exactly one wins
    const k2 = newIdempotencyKey();
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => reserve(pool, t.scope, { leafAccountId: t.leaves[i % 2 === 0 ? 0 : 1]!, idempotencyKey: k2, amountMinor: 10, currency: 'USD' })));
    expect(rs.filter(r => r.status === 'RESERVED')).toHaveLength(1);
    expect(rs.every(r => ['RESERVED', 'EXISTS', 'CONFLICT'].includes(r.status))).toBe(true);
    await checkInvariants(t.scope);
  });

  it('limits at every level of the chain', async () => {
    const t = await tree('lim', 500, 300, 200);
    const R = (leaf: number, n: number) => reserve(pool, t.scope, { leafAccountId: t.leaves[leaf]!, idempotencyKey: newIdempotencyKey(), amountMinor: n, currency: 'USD' });
    expect((await R(0, 201)).status).toBe('INSUFFICIENT');      // leaf limit
    expect((await R(0, 200)).status).toBe('RESERVED');
    expect((await R(1, 101)).status).toBe('INSUFFICIENT');      // provider 300
    expect((await R(1, 100)).status).toBe('RESERVED');
    expect((await R(2, 200)).status).toBe('RESERVED');          // other provider; root now 500
    expect((await R(3, 1)).status).toBe('INSUFFICIENT');        // root exhausted
    await checkInvariants(t.scope);
  });

  it('period expiry blocks reserve (past and not-yet-started)', async () => {
    const { tenantId } = await freshBrand(pool, 'period'); const scope = { tenantId };
    const expired = await createAccount(pool, scope, { parentId: null, scopeKind: 'overall', scopeRef: 'old', currency: 'USD', limitMinor: 1000, periodStart: new Date(Date.now() - 2e6), periodEnd: new Date(Date.now() - 1e6) });
    const later = await createAccount(pool, scope, { parentId: null, scopeKind: 'overall', scopeRef: 'new', currency: 'USD', limitMinor: 1000, periodStart: new Date(Date.now() + 1e6), periodEnd: new Date(Date.now() + 2e6) });
    for (const id of [expired, later]) {
      const r = await reserve(pool, scope, { leafAccountId: id, idempotencyKey: newIdempotencyKey(), amountMinor: 1, currency: 'USD' });
      expect(r).toMatchObject({ status: 'INSUFFICIENT', reason: 'PERIOD' });
    }
    // an expired ancestor blocks an otherwise valid child
    const child = await createAccount(pool, scope, { parentId: expired, scopeKind: 'provider', scopeRef: 'p', currency: 'USD', limitMinor: 10, periodStart: past, periodEnd: future });
    expect((await reserve(pool, scope, { leafAccountId: child, idempotencyKey: newIdempotencyKey(), amountMinor: 1, currency: 'USD' })).reason).toBe('PERIOD');
    await checkInvariants(scope);
  });

  it('settle / release paths', async () => {
    const t = await tree('settle', 1000, 600, 300);
    const R = async (leaf: number, n: number) => (await reserve(pool, t.scope, { leafAccountId: t.leaves[leaf]!, idempotencyKey: newIdempotencyKey(), amountMinor: n, currency: 'USD' })).reservationId!;
    // under-settle releases difference
    const a = await R(0, 100);
    expect(await settle(pool, t.scope, a, 60, 'u-1')).toMatchObject({ status: 'SETTLED' });
    expect(await getAccount(pool, t.scope, t.root)).toMatchObject({ reservedMinor: 0, settledMinor: 60 });
    expect(await settle(pool, t.scope, a, 60, 'u-1')).toMatchObject({ status: 'SETTLED', replay: true });
    expect((await settle(pool, t.scope, a, 61, 'u-1')).status).toBe('CONFLICT');
    expect((await settle(pool, t.scope, a, 60, 'u-2')).status).toBe('CONFLICT');
    expect(await getAccount(pool, t.scope, t.root)).toMatchObject({ reservedMinor: 0, settledMinor: 60 });
    expect((await release(pool, t.scope, a)).status).toBe('INVALID_STATE');
    // release
    const b = await R(0, 100);
    expect(await getAccount(pool, t.scope, t.leaves[0]!)).toMatchObject({ reservedMinor: 100, settledMinor: 60 });
    expect((await release(pool, t.scope, b)).status).toBe('RELEASED');
    expect(await release(pool, t.scope, b)).toMatchObject({ status: 'RELEASED', replay: true });
    expect((await settle(pool, t.scope, b, 1, 'u-3')).status).toBe('INVALID_STATE');
    expect(await getAccount(pool, t.scope, t.root)).toMatchObject({ reservedMinor: 0, settledMinor: 60 });
    expect((await settle(pool, t.scope, '00000000-0000-4000-8000-000000000000', 1, 'x')).status).toBe('NOT_FOUND');
    // exact settle, zero settle
    const c = await R(1, 50); expect((await settle(pool, t.scope, c, 50, 'u-4')).status).toBe('SETTLED');
    const z = await R(1, 50); expect((await settle(pool, t.scope, z, 0, 'u-5')).status).toBe('SETTLED');
    await checkInvariants(t.scope);
  });

  it('overage: absorbed when every ancestor has headroom, otherwise capped + flagged', async () => {
    const t = await tree('overage', 1000, 600, 300);
    const R = async (leaf: number, n: number) => (await reserve(pool, t.scope, { leafAccountId: t.leaves[leaf]!, idempotencyKey: newIdempotencyKey(), amountMinor: n, currency: 'USD' })).reservationId!;
    const a = await R(0, 100);
    expect(await settle(pool, t.scope, a, 150, 'o-1')).toMatchObject({ status: 'OVERAGE', overageMinor: 50 });
    expect(await getAccount(pool, t.scope, t.leaves[0]!)).toMatchObject({ reservedMinor: 0, settledMinor: 150 });
    expect(await settle(pool, t.scope, a, 150, 'o-1')).toMatchObject({ status: 'OVERAGE', overageMinor: 50, replay: true });
    // leaf limit 300: 150 settled; reserve 100 more -> reserved 100, settled 150; actual 200 would need 350 > 300
    const b = await R(0, 100);
    const rb = await settle(pool, t.scope, b, 200, 'o-2');
    expect(rb).toMatchObject({ status: 'OVERAGE_UNABSORBED', overageMinor: 100 });
    expect(await getAccount(pool, t.scope, t.leaves[0]!)).toMatchObject({ reservedMinor: 0, settledMinor: 250 }); // capped at reserved
    expect(await settle(pool, t.scope, b, 200, 'o-2')).toMatchObject({ status: 'OVERAGE_UNABSORBED', replay: true });
    await checkInvariants(t.scope);
  });

  it('cross-tenant isolation (RLS): B cannot see or reserve A account', async () => {
    const A = await tree('xa', 1000, 600, 300);
    const B = await tree('xb', 1000, 600, 300);
    expect(await getAccount(pool, B.scope, A.leaves[0]!)).toBeNull();
    await expect(reserve(pool, B.scope, { leafAccountId: A.leaves[0]!, idempotencyKey: newIdempotencyKey(), amountMinor: 1, currency: 'USD' })).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
    await expect(acct(B.scope, A.root, 'provider', 'steal', 1)).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
    const ra = (await reserve(pool, A.scope, { leafAccountId: A.leaves[0]!, idempotencyKey: newIdempotencyKey(), amountMinor: 10, currency: 'USD' })).reservationId!;
    expect((await settle(pool, B.scope, ra, 10, 'x')).status).toBe('NOT_FOUND');
    expect((await release(pool, B.scope, ra)).status).toBe('NOT_FOUND');
    expect(await getAccount(pool, A.scope, A.root)).toMatchObject({ reservedMinor: 10 });
    // B reusing A's idempotency key is independent (keys are per tenant)
    const key = newIdempotencyKey();
    expect((await reserve(pool, A.scope, { leafAccountId: A.leaves[1]!, idempotencyKey: key, amountMinor: 5, currency: 'USD' })).status).toBe('RESERVED');
    expect((await reserve(pool, B.scope, { leafAccountId: B.leaves[1]!, idempotencyKey: key, amountMinor: 5, currency: 'USD' })).status).toBe('RESERVED');
    await checkInvariants(A.scope); await checkInvariants(B.scope);
  });

  it('concurrent race over 3-level hierarchy, 2 tenants, no overspend, exact invariants', async () => {
    const A = await tree('ca', 2000, 1100, 700);
    const B = await tree('cb', 1500, 800, 500);
    const jobs: Promise<{ t: Tree; leaf: number; amt: number; r: Awaited<ReturnType<typeof reserve>> }>[] = [];
    for (let i = 0; i < 240; i++) {
      const t = i % 2 === 0 ? A : B; const leaf = (i * 7 + (i >> 2)) % 4; const amt = 5 + ((i * 37) % 60);
      jobs.push(reserve(pool, t.scope, { leafAccountId: t.leaves[leaf]!, idempotencyKey: newIdempotencyKey(), amountMinor: amt, currency: 'USD' }).then(r => ({ t, leaf, amt, r })));
    }
    const res = await Promise.all(jobs);
    expect(res.some(x => x.r.status === 'INSUFFICIENT')).toBe(true); // demand exceeded supply
    for (const t of [A, B]) {
      const ok = res.filter(x => x.t === t && x.r.status === 'RESERVED');
      const total = ok.reduce((s, x) => s + x.amt, 0);
      const root = await getAccount(pool, t.scope, t.root);
      expect(root!.reservedMinor).toBe(total);
      expect(root!.reservedMinor).toBeLessThanOrEqual(root!.limitMinor);
      for (const id of [...t.providers, ...t.leaves]) { const a = await getAccount(pool, t.scope, id); expect(a!.reservedMinor).toBeLessThanOrEqual(a!.limitMinor); }
      await checkInvariants(t.scope);
      // randomly settle/release half concurrently (both release and settle contend on the same chains)
      const ops = ok.map((x, i) => i % 3 === 0 ? release(pool, t.scope, x.r.reservationId!) : settle(pool, t.scope, x.r.reservationId!, i % 3 === 1 ? x.amt : Math.max(0, x.amt - 3), `ref-${i}`));
      await Promise.all(ops);
      await checkInvariants(t.scope);
    }
  });

  it('property: random amount sets never overspend and invariants hold (fixed seed)', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 400 }), { minLength: 5, maxLength: 40 }),
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 40, maxLength: 40 }),
      async (amounts, leafPick) => {
        const t = await tree('prop', 1000, 600, 350);
        const res = await Promise.all(amounts.map((amt, i) => reserve(pool, t.scope, { leafAccountId: t.leaves[leafPick[i]!]!, idempotencyKey: newIdempotencyKey(), amountMinor: amt, currency: 'USD' })));
        const ok = res.map((r, i) => ({ r, amt: amounts[i]! })).filter(x => x.r.status === 'RESERVED');
        const root = (await getAccount(pool, t.scope, t.root))!;
        expect(root.reservedMinor).toBe(ok.reduce((s, x) => s + x.amt, 0));
        expect(root.reservedMinor).toBeLessThanOrEqual(1000);
        // anything refused must really not have fit at the time: final free capacity < smallest refused is NOT guaranteed
        // (order-dependent), but a refused amount larger than total limit must always be refused.
        res.forEach((r, i) => { if (amounts[i]! > 350) expect(r.status).toBe('INSUFFICIENT'); });
        await Promise.all(ok.map((x, i) => i % 2 ? release(pool, t.scope, x.r.reservationId!) : settle(pool, t.scope, x.r.reservationId!, Math.floor(x.amt / 2), `p-${i}`)));
        await checkInvariants(t.scope);
      }), { seed: 20260101, numRuns: 8 });
  });
});

describe('audit M-3: ledger integrity', async () => {
  const L = await import('../../guardian/budgets/ledger.js');
  const { appPool: ap, freshBrand: fb } = await import('../helpers/db.js');
  const { withScope: ws } = await import('../../infrastructure/database/db.js');
  it('replay with a different actual, a reused usage ref, late usage after release and unabsorbed overage are all caught + recorded', async () => {
    const p = ap(2); const s = await fb(p, 'm3'); const T = { tenantId: s.tenantId };
    try {
      const now = new Date(), end = new Date(Date.now() + 86400_000);
      const root = await L.createAccount(p, T, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 100, periodStart: now, periodEnd: end });
      const res = async (amt: number) => (await L.reserve(p, T, { leafAccountId: root, idempotencyKey: L.newIdempotencyKey(), amountMinor: amt, currency: 'USD' })).reservationId!;
      // unabsorbed overage: reserve 60, actual 150 (> limit) → settled at 60, audit row persisted
      const r1 = await res(60);
      expect((await L.settle(p, T, r1, 150, 'usage-1')).status).toBe('OVERAGE_UNABSORBED');
      expect((await L.settle(p, T, r1, 60, 'usage-1')).status).toBe('CONFLICT');       // replay must repeat the exact actual
      expect((await L.settle(p, T, r1, 150, 'usage-1'))).toMatchObject({ status: 'OVERAGE_UNABSORBED', replay: true });
      // a usage ref can settle only one reservation
      const r2 = await res(10);
      expect((await L.settle(p, T, r2, 5, 'usage-1'))).toMatchObject({ status: 'CONFLICT', reason: /another reservation/ });
      // late usage after release is recorded, not dropped
      const r3 = await res(5); await L.release(p, T, r3);
      expect((await L.settle(p, T, r3, 4, 'usage-3')).status).toBe('INVALID_STATE');
      const acts = await ws(p, T, c => c.query(`SELECT action FROM oge.audit_events WHERE action LIKE 'budget.%' ORDER BY id`).then(r => r.rows.map(x => x.action)));
      expect(acts).toEqual(['budget.overage_unabsorbed', 'budget.late_usage']);
    } finally { await p.end(); }
  });
});
