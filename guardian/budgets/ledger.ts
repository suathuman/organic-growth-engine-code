/**
 * Hierarchical atomic budget ledger (spec §4.2): overall -> provider -> brand -> campaign -> job.
 * All mutations run in ONE transaction (withScope, RLS-scoped). Chain rows are locked FOR UPDATE one by one,
 * root first, so concurrent chains sharing ancestors always acquire locks in the same order (no deadlocks).
 * Money = bigint minor units; amounts are passed to PG as decimal strings and compared via BigInt (never lossy).
 *
 * Settle policy (overage): actual <= reserved -> SETTLED, difference released.
 *   actual >  reserved -> we never silently overspend. If every account in the chain can absorb the full actual
 *   (reserved - R + settled + actual <= limit) the reservation is SETTLED with settled_minor = actual and the
 *   result is {status:'OVERAGE', overageMinor}. Otherwise the reservation is SETTLED with settled_minor = R (the
 *   cap; the schema CHECK reserved+settled<=limit makes more impossible) and the result is
 *   {status:'OVERAGE_UNABSORBED', overageMinor = actual - R}. The real provider spend exceeded what the books
 *   can hold: the caller MUST alert / stop spending. The unabsorbed amount is only in the return value
 *   (schema has no column for it); the caller should persist it as an audit event.
 */
import crypto from 'node:crypto';
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';

export class BudgetError extends Error {
  constructor(public readonly code: string, msg: string) { super(msg); this.name = 'BudgetError'; }
}

export type ScopeKind = 'overall' | 'provider' | 'brand' | 'campaign' | 'job';
const RANK: Record<ScopeKind, number> = { overall: 0, provider: 1, brand: 2, campaign: 3, job: 4 };

const HEX64 = /^[0-9a-f]{64}$/;
const CCY = /^[A-Z]{3}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function posInt(n: unknown, what: string): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) throw new BudgetError('INVALID_AMOUNT', `${what} must be a positive safe integer`);
  return n;
}
function nonNegInt(n: unknown, what: string): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || Object.is(n, -0)) throw new BudgetError('INVALID_AMOUNT', `${what} must be a non-negative safe integer`);
  return n;
}
function uuid(v: unknown, what: string): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new BudgetError('INVALID_ID', `${what} must be a uuid`);
  return v;
}

export interface NewAccount {
  parentId: string | null; scopeKind: ScopeKind; scopeRef: string; currency: string;
  limitMinor: number; periodStart: Date; periodEnd: Date;
  /** Brand owning a brand/campaign/job account (0004, review #14b). Defaults to the session brand, then the parent's brand. */
  brandId?: string | null;
}

interface AcctRow { id: string; parent_id: string | null; currency: string; limit_minor: string; reserved_minor: string; settled_minor: string; in_period: boolean }

const ACCT_SQL = `SELECT id, parent_id, currency, limit_minor::text, reserved_minor::text, settled_minor::text,
  (clock_timestamp() >= period_start AND clock_timestamp() < period_end) AS in_period FROM oge.budget_accounts WHERE id = $1`;

export async function createAccount(pool: Pool, scope: Scope, a: NewAccount): Promise<string> {
  if (!(a.scopeKind in RANK)) throw new BudgetError('INVALID_SCOPE_KIND', 'bad scopeKind');
  if (typeof a.scopeRef !== 'string' || a.scopeRef.length === 0) throw new BudgetError('INVALID_SCOPE_REF', 'scopeRef required');
  if (typeof a.currency !== 'string' || !CCY.test(a.currency)) throw new BudgetError('INVALID_CURRENCY', 'currency must be ISO 4217 uppercase');
  nonNegInt(a.limitMinor, 'limitMinor');
  if (!(a.periodStart instanceof Date) || !(a.periodEnd instanceof Date) || !(a.periodEnd > a.periodStart)) throw new BudgetError('INVALID_PERIOD', 'periodEnd must be after periodStart');
  if (a.parentId !== null) uuid(a.parentId, 'parentId');
  if ((a.scopeKind === 'overall') !== (a.parentId === null)) throw new BudgetError('INVALID_HIERARCHY', 'only overall accounts have no parent');
  if (a.brandId != null) uuid(a.brandId, 'brandId');
  const brandable = a.scopeKind === 'brand' || a.scopeKind === 'campaign' || a.scopeKind === 'job';
  if (!brandable && a.brandId) throw new BudgetError('INVALID_HIERARCHY', 'overall/provider accounts are tenant-wide');
  return withScope(pool, scope, async c => {
    let parentBrand: string | null = null;
    if (a.parentId !== null) {
      const p = (await c.query<{ currency: string; limit_minor: string; scope_kind: ScopeKind; brand_id: string | null }>(
        'SELECT currency, limit_minor::text, scope_kind, brand_id FROM oge.budget_accounts WHERE id = $1 FOR UPDATE', [a.parentId])).rows[0];
      if (!p) throw new BudgetError('ACCOUNT_NOT_FOUND', 'parent account not found');
      if (p.currency.trim() !== a.currency) throw new BudgetError('CURRENCY_MISMATCH', 'child currency must equal parent');
      if (BigInt(a.limitMinor) > BigInt(p.limit_minor)) throw new BudgetError('LIMIT_EXCEEDS_PARENT', 'child limit exceeds parent limit');
      if (RANK[a.scopeKind] <= RANK[p.scope_kind]) throw new BudgetError('INVALID_HIERARCHY', 'child scopeKind must be deeper than parent');
      parentBrand = p.brand_id;
    }
    const brandId = brandable ? (a.brandId ?? parentBrand ?? scope.brandId ?? null) : null;
    if (parentBrand && brandId !== parentBrand) throw new BudgetError('INVALID_HIERARCHY', 'child must belong to the parent brand');
    const r = await c.query<{ id: string }>(
      `INSERT INTO oge.budget_accounts(tenant_id, parent_id, scope_kind, scope_ref, currency, limit_minor, period_start, period_end, brand_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [scope.tenantId, a.parentId, a.scopeKind, a.scopeRef, a.currency, String(a.limitMinor), a.periodStart, a.periodEnd, brandId]);
    return r.rows[0]!.id;
  });
}

/** Root-first ids of the chain ending at leaf (non-locking; parent_id is immutable). */
async function chainIds(c: Client, leafId: string): Promise<string[]> {
  const r = await c.query<{ id: string }>(
    `WITH RECURSIVE ch AS (
       SELECT id, parent_id, 0 AS d FROM oge.budget_accounts WHERE id = $1
       UNION ALL SELECT a.id, a.parent_id, ch.d + 1 FROM oge.budget_accounts a JOIN ch ON a.id = ch.parent_id WHERE ch.d < 16)
     SELECT id FROM ch ORDER BY d DESC`, [leafId]);
  return r.rows.map(x => x.id);
}

/** Locks chain rows FOR UPDATE sequentially in root-first order; returns the fresh (post-lock) rows. */
async function lockChain(c: Client, leafId: string): Promise<AcctRow[]> {
  const ids = await chainIds(c, leafId);
  if (ids.length === 0) throw new BudgetError('ACCOUNT_NOT_FOUND', 'account not found');
  const rows: AcctRow[] = [];
  for (const id of ids) {
    const r = (await c.query<AcctRow>(`${ACCT_SQL} FOR UPDATE`, [id])).rows[0];
    if (!r) throw new BudgetError('ACCOUNT_NOT_FOUND', 'account in chain not visible');
    rows.push(r);
  }
  return rows;
}

export type ReserveStatus = 'RESERVED' | 'EXISTS' | 'INSUFFICIENT' | 'CONFLICT';
export interface ReserveResult { status: ReserveStatus; reservationId?: string; reason?: string; state?: string }

export interface ReserveInput { leafAccountId: string; idempotencyKey: string; amountMinor: number; currency: string }

export async function reserve(pool: Pool, scope: Scope, i: ReserveInput): Promise<ReserveResult> {
  const amount = posInt(i.amountMinor, 'amountMinor');
  if (typeof i.idempotencyKey !== 'string' || !HEX64.test(i.idempotencyKey)) throw new BudgetError('INVALID_KEY', 'idempotencyKey must be 64 lowercase hex');
  if (typeof i.currency !== 'string' || !CCY.test(i.currency)) throw new BudgetError('INVALID_CURRENCY', 'currency invalid');
  const leaf = uuid(i.leafAccountId, 'leafAccountId');
  const amt = BigInt(amount);

  return withScope(pool, scope, async c => {
    // Serialize all attempts with the same (tenant,key) regardless of leaf: makes check-then-insert race free.
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${scope.tenantId}:${i.idempotencyKey}`]);
    const ex = (await c.query<{ id: string; leaf_account_id: string; amount: string; currency: string; state: string }>(
      'SELECT id, leaf_account_id, amount_minor::text AS amount, currency, state FROM oge.budget_reservations WHERE idempotency_key = $1', [i.idempotencyKey])).rows[0];
    if (ex) {
      const same = ex.leaf_account_id === leaf && BigInt(ex.amount) === amt && ex.currency.trim() === i.currency;
      return same ? { status: 'EXISTS', reservationId: ex.id, state: ex.state } : { status: 'CONFLICT', reservationId: ex.id, reason: 'idempotency key reused with different payload' };
    }
    const chain = await lockChain(c, leaf);
    const leafRow = chain[chain.length - 1]!;
    if (leafRow.currency.trim() !== i.currency) throw new BudgetError('CURRENCY_MISMATCH', 'currency differs from account currency');
    for (const a of chain) {
      if (!a.in_period) return { status: 'INSUFFICIENT', reason: 'PERIOD' };
      if (BigInt(a.limit_minor) - BigInt(a.reserved_minor) - BigInt(a.settled_minor) < amt) return { status: 'INSUFFICIENT', reason: 'LIMIT' };
    }
    await c.query("SELECT set_config('app.ledger_op', '1', true)"); // audit H4: amounts move only via the ledger
    await c.query('UPDATE oge.budget_accounts SET reserved_minor = reserved_minor + $1 WHERE id = ANY($2::uuid[])', [String(amount), chain.map(a => a.id)]);
    const r = await c.query<{ id: string }>(
      `INSERT INTO oge.budget_reservations(tenant_id, leaf_account_id, idempotency_key, amount_minor, currency) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [scope.tenantId, leaf, i.idempotencyKey, String(amount), i.currency]);
    const id = r.rows[0]!.id;
    await c.query(`INSERT INTO oge.budget_ledger(tenant_id, reservation_id, kind, amount_minor) VALUES ($1,$2,'RESERVE',$3)`, [scope.tenantId, id, String(amount)]);
    return { status: 'RESERVED', reservationId: id };
  });
}

interface ResRow { id: string; leaf_account_id: string; amount: string; state: string; settled: string | null; ref: string | null; actual: string | null }
async function lockReservation(c: Client, id: string): Promise<ResRow | undefined> {
  return (await c.query<ResRow>(
    `SELECT id, leaf_account_id, amount_minor::text AS amount, state, settled_minor::text AS settled, provider_usage_ref AS ref, actual_minor::text AS actual
       FROM oge.budget_reservations WHERE id = $1 FOR UPDATE`, [id])).rows[0];
}

export type SettleStatus = 'SETTLED' | 'OVERAGE' | 'OVERAGE_UNABSORBED' | 'CONFLICT' | 'NOT_FOUND' | 'INVALID_STATE';
export interface SettleResult { status: SettleStatus; overageMinor?: number; replay?: boolean; reason?: string }

export async function settle(pool: Pool, scope: Scope, reservationId: string, actualMinor: number, providerUsageRef: string): Promise<SettleResult> {
  const actual = nonNegInt(actualMinor, 'actualMinor');
  uuid(reservationId, 'reservationId');
  if (typeof providerUsageRef !== 'string' || providerUsageRef.length === 0) throw new BudgetError('INVALID_REF', 'providerUsageRef required');
  return withScope(pool, scope, async c => {
    const r = await lockReservation(c, reservationId);
    if (!r) return { status: 'NOT_FOUND' };
    const R = BigInt(r.amount); const A = BigInt(actual);
    if (r.state === 'SETTLED') {
      const s = BigInt(r.settled!);
      if (r.ref !== providerUsageRef) return { status: 'CONFLICT', reason: 'already settled with a different usage ref' };
      // Audit M-3: a replay must carry exactly the originally reported actual amount.
      if (r.actual !== null && BigInt(r.actual) !== A) return { status: 'CONFLICT', reason: 'already settled with a different actual amount' };
      if (A <= R && s === A) return { status: 'SETTLED', replay: true };
      if (A > R && s === A) return { status: 'OVERAGE', overageMinor: Number(A - R), replay: true };
      if (A > R && s === R) return { status: 'OVERAGE_UNABSORBED', overageMinor: Number(A - R), replay: true };
      return { status: 'CONFLICT', reason: 'already settled with a different amount' };
    }
    if (r.state !== 'RESERVED') {
      // Audit M-3: real spend reported after a release is never dropped silently — it is recorded for reconciliation/alerting.
      await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'ledger','budget.late_usage','budget_reservation',$3,$4)`,
        [scope.tenantId, scope.brandId ?? null, r.id, JSON.stringify({ state: r.state, actualMinor: actual, providerUsageRef })]);
      return { status: 'INVALID_STATE', reason: r.state };
    }
    const dup = await c.query(`SELECT 1 FROM oge.budget_reservations WHERE provider_usage_ref=$1 AND id<>$2`, [providerUsageRef, r.id]);
    if (dup.rowCount) return { status: 'CONFLICT', reason: 'usage ref already settled another reservation' };
    const chain = await lockChain(c, r.leaf_account_id);
    let settledAmt = A <= R ? A : R;
    let status: SettleStatus = 'SETTLED';
    let overage = 0n;
    if (A > R) {
      overage = A - R;
      const absorbable = chain.every(a => BigInt(a.reserved_minor) - R + BigInt(a.settled_minor) + A <= BigInt(a.limit_minor));
      if (absorbable) { settledAmt = A; status = 'OVERAGE'; } else { status = 'OVERAGE_UNABSORBED'; }
    }
    await c.query("SELECT set_config('app.ledger_op', '1', true)"); // audit H4: amounts move only via the ledger
    await c.query('UPDATE oge.budget_accounts SET reserved_minor = reserved_minor - $1, settled_minor = settled_minor + $2 WHERE id = ANY($3::uuid[])',
      [r.amount, String(settledAmt), chain.map(a => a.id)]);
    await c.query(`UPDATE oge.budget_reservations SET state='SETTLED', settled_minor=$2, provider_usage_ref=$3, actual_minor=$4 WHERE id=$1`, [r.id, String(settledAmt), providerUsageRef, String(A)]);
    if (status === 'OVERAGE_UNABSORBED') // Audit M-3: persisted in the same transaction, not only in the return value
      await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'ledger','budget.overage_unabsorbed','budget_reservation',$3,$4)`,
        [scope.tenantId, scope.brandId ?? null, r.id, JSON.stringify({ reservedMinor: r.amount, actualMinor: actual, unabsorbedMinor: String(A - R), providerUsageRef })]);
    await c.query(`INSERT INTO oge.budget_ledger(tenant_id, reservation_id, kind, amount_minor) VALUES ($1,$2,'SETTLE',$3)`, [scope.tenantId, r.id, String(settledAmt)]);
    if (R > settledAmt) await c.query(`INSERT INTO oge.budget_ledger(tenant_id, reservation_id, kind, amount_minor) VALUES ($1,$2,'RELEASE',$3)`, [scope.tenantId, r.id, String(R - settledAmt)]);
    return status === 'SETTLED' ? { status } : { status, overageMinor: Number(overage) };
  });
}

export type ReleaseStatus = 'RELEASED' | 'NOT_FOUND' | 'INVALID_STATE';
export async function release(pool: Pool, scope: Scope, reservationId: string): Promise<{ status: ReleaseStatus; replay?: boolean; reason?: string }> {
  uuid(reservationId, 'reservationId');
  return withScope(pool, scope, async c => {
    const r = await lockReservation(c, reservationId);
    if (!r) return { status: 'NOT_FOUND' };
    if (r.state === 'RELEASED') return { status: 'RELEASED', replay: true };
    if (r.state !== 'RESERVED') return { status: 'INVALID_STATE', reason: r.state };
    const chain = await lockChain(c, r.leaf_account_id);
    await c.query("SELECT set_config('app.ledger_op', '1', true)"); // audit H4: amounts move only via the ledger
    await c.query('UPDATE oge.budget_accounts SET reserved_minor = reserved_minor - $1 WHERE id = ANY($2::uuid[])', [r.amount, chain.map(a => a.id)]);
    await c.query(`UPDATE oge.budget_reservations SET state='RELEASED' WHERE id=$1`, [r.id]);
    await c.query(`INSERT INTO oge.budget_ledger(tenant_id, reservation_id, kind, amount_minor) VALUES ($1,$2,'RELEASE',$3)`, [scope.tenantId, r.id, r.amount]);
    return { status: 'RELEASED' };
  });
}

/** Read-only snapshot for callers/tests. */
export async function getAccount(pool: Pool, scope: Scope, id: string): Promise<{ limitMinor: number; reservedMinor: number; settledMinor: number } | null> {
  uuid(id, 'id');
  return withScope(pool, scope, async c => {
    const r = (await c.query<{ l: string; r: string; s: string }>('SELECT limit_minor::text l, reserved_minor::text r, settled_minor::text s FROM oge.budget_accounts WHERE id=$1', [id])).rows[0];
    return r ? { limitMinor: Number(r.l), reservedMinor: Number(r.r), settledMinor: Number(r.s) } : null;
  });
}

export const newIdempotencyKey = (): string => crypto.randomBytes(32).toString('hex');
