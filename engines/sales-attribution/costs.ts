/**
 * Cost & margin model (master §14.3). Every cost lives in `oge.cost_entries` with provenance:
 *   operator_declared (a human input — never presented as verified) | shopify_admin / shopify_webhook (tied to an ACCEPTED inbox event
 *   of that provider) | budget_ledger (equals a SETTLED budget reservation of the same brand).
 * Per-order contribution reuses `contribution()` from ledger.ts (all ten terms). A term with no data is UNKNOWN and makes the whole
 * margin unknown — it is never coerced to 0. Explicit zeros are recorded as entries (amount 0) or via a stated policy flag.
 * Assumptions (also echoed in report output): sales tax is removed pro rata on the NOT refunded part of the order total; COGS of fully
 * refunded orders is counted as incurred (no restock assumed); platform fees are added when recorded, payment fees are required.
 */
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { contribution } from './ledger.js';
import type { RateBook } from './fx.js';

export const ORDER_COST_KINDS = ['shipping', 'payment_fee', 'platform_fee', 'fulfillment_support', 'return_cost', 'chargeback'] as const;
export type OrderCostKind = (typeof ORDER_COST_KINDS)[number];
export type Provenance = 'operator_declared' | 'shopify_admin' | 'shopify_webhook' | 'budget_ledger';
export interface CostEntry { kind: string; amount: bigint; currency: string; at: Date; provenance: Provenance; variantRef?: string | null; validUntil?: Date | null }

const CCY = /^[A-Z]{3}$/;
function chk(i: { amountMinor: number; currency: string }) {
  if (!Number.isSafeInteger(i.amountMinor) || i.amountMinor < 0) throw new Error('amountMinor must be a non-negative safe integer');
  if (!CCY.test(i.currency)) throw new Error('currency must be ISO 4217 uppercase');
}

/** Operator-declared cost (human input). Order-level kinds need `externalOrderId`; product_cogs needs `variantRef` + `validFrom`. */
export async function declareCost(pool: Pool, scope: Scope, i: { brandId: string; storeId?: string; kind: Exclude<string, 'production_expense'>; variantRef?: string; externalOrderId?: string;
  amountMinor: number; currency: string; validFrom: Date; validUntil?: Date | null; declaredBy: string; sourceRef?: string }): Promise<string> {
  chk(i);
  return withScope(pool, scope, async c => {
    let orderId: string | null = null;
    if (i.externalOrderId) {
      const o = (await c.query(`SELECT id FROM oge.orders WHERE brand_id=$1 AND store_id=$2 AND external_order_id=$3`, [i.brandId, i.storeId, i.externalOrderId])).rows[0];
      if (!o) throw new Error('order not found for this brand/store');
      orderId = o.id;
    }
    const r = await c.query(`INSERT INTO oge.cost_entries(tenant_id, brand_id, store_id, kind, variant_ref, order_id, amount_minor, currency, valid_from, valid_until, provenance, declared_by, source_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'operator_declared',$11,$12) RETURNING id`,
      [scope.tenantId, i.brandId, i.storeId ?? null, i.kind, i.variantRef ?? null, orderId, i.amountMinor, i.currency, i.validFrom, i.validUntil ?? null, i.declaredBy, i.sourceRef ?? null]);
    return r.rows[0].id as string;
  });
}

/** Copies SETTLED budget reservations of a brand (Higgsfield/Apify/… spend) into cost_entries (idempotent; DB trigger re-checks equality). */
export async function syncProductionExpenses(pool: Pool, scope: Scope, brandId: string): Promise<number> {
  return withScope(pool, scope, c => syncProductionExpensesIn(c, brandId));
}
/** Same, inside the caller's transaction (the report calls it so un-synced settled spend can never read as 0). */
export async function syncProductionExpensesIn(c: Client, brandId: string): Promise<number> {
  return (await c.query(`
    INSERT INTO oge.cost_entries(tenant_id, brand_id, kind, budget_reservation_id, provider, amount_minor, currency, valid_from, provenance)
    SELECT r.tenant_id, r.brand_id, 'production_expense', r.id,
      (WITH RECURSIVE up AS (SELECT a.id, a.parent_id, a.scope_kind, a.scope_ref FROM oge.budget_accounts a WHERE a.id = r.leaf_account_id
         UNION ALL SELECT p.id, p.parent_id, p.scope_kind, p.scope_ref FROM oge.budget_accounts p JOIN up ON p.id = up.parent_id)
       SELECT scope_ref FROM up WHERE scope_kind = 'provider' LIMIT 1),
      r.settled_minor, btrim(r.currency), l.at, 'budget_ledger'
    FROM oge.budget_reservations r JOIN LATERAL (SELECT max(at) AS at FROM oge.budget_ledger x WHERE x.reservation_id = r.id AND x.kind = 'SETTLE') l ON true
    WHERE r.state = 'SETTLED' AND r.brand_id = $1 AND r.settled_minor > 0 AND l.at IS NOT NULL
    ON CONFLICT DO NOTHING`, [brandId])).rowCount ?? 0;
}

// ---------------------------------------------------------------- COGS lookup
export class CogsBook {
  private m = new Map<string, CostEntry[]>();
  constructor(rows: { storeId: string; variantRef: string; amount: bigint; currency: string; validFrom: Date; validUntil: Date | null; provenance: Provenance }[]) {
    for (const r of rows) { const k = `${r.storeId}|${r.variantRef}`; const a = this.m.get(k) ?? [];
      a.push({ kind: 'product_cogs', amount: r.amount, currency: r.currency, at: r.validFrom, validUntil: r.validUntil, provenance: r.provenance, variantRef: r.variantRef }); this.m.set(k, a); }
  }
  /** Unit cost valid at `at`: latest validFrom <= at whose window has not closed. Undefined = unknown. */
  at(storeId: string, variantRef: string, at: Date): CostEntry | undefined {
    let hit: CostEntry | undefined;
    for (const e of this.m.get(`${storeId}|${variantRef}`) ?? []) if (e.at <= at && (!e.validUntil || at < e.validUntil) && (!hit || e.at > hit.at)) hit = e;
    return hit;
  }
}
export async function loadCogs(c: Client, brandId: string | null): Promise<CogsBook> {
  const rows = (await c.query(`SELECT store_id, variant_ref, amount_minor::text AS a, currency, valid_from, valid_until, provenance FROM oge.cost_entries WHERE kind='product_cogs' AND ($1::uuid IS NULL OR brand_id=$1)`, [brandId])).rows;
  return new CogsBook(rows.map(r => ({ storeId: r.store_id, variantRef: r.variant_ref, amount: BigInt(r.a), currency: String(r.currency).trim(), validFrom: r.valid_from, validUntil: r.valid_until, provenance: r.provenance })));
}

// ---------------------------------------------------------------- per-order margin
export interface MarginOrder { storeId: string; currency: string; orderedAt: Date; totalMinor: bigint; refundedMinor: bigint; taxMinor: bigint | null; lines: { variantRef: string | null; quantity: number }[] }
export interface MarginPolicy { /** Explicit, recorded assumption that fulfilment/support variable cost is zero when no entry exists (default: unknown). */ fulfillmentSupportZeroDeclared?: boolean }
export type MarginResult =
  | { known: true; contributionMinor: bigint; netSalesMinor: bigint; currency: string; basis: 'verified' | 'includes_declared_inputs'; components: Record<string, string> }
  | { known: false; missing: string[]; currency: string };

const MAXN = BigInt(Number.MAX_SAFE_INTEGER);
const divRound = (n: bigint, d: bigint) => (2n * n + d) / (2n * d);

/** `entries` = this order's order-level cost entries (any currency); converted into the order currency at ORDER time. */
export function orderMargin(o: MarginOrder, entries: CostEntry[], cogs: CogsBook, fx: RateBook, policy: MarginPolicy = {}): MarginResult {
  const missing: string[] = []; const cur = o.currency; let declared = false;
  const conv = (e: CostEntry, why: string): bigint | null => {
    const r = fx.convert(e.amount, e.currency, cur, o.orderedAt);
    if (!r.known) { missing.push(`fx_${r.reason.toLowerCase()}:${e.currency}>${cur}(${why})`); return null; }
    if (e.provenance === 'operator_declared') declared = true;
    return r.minor;
  };
  const sum = (kind: string, required: boolean): bigint | null => {
    const es = entries.filter(e => e.kind === kind);
    if (!es.length) { if (required) missing.push(`${kind}_unknown`); return required ? null : 0n; }
    let t = 0n; for (const e of es) { const v = conv(e, kind); if (v === null) return null; t += v; } return t;
  };
  // COGS: every line needs a valid unit cost at order time
  let landed: bigint | null = 0n;
  if (!o.lines.length) { missing.push('cogs_unknown:no_order_lines'); landed = null; }
  for (const l of o.lines) {
    if (!l.variantRef) { missing.push('cogs_unknown:line_without_variant'); landed = null; continue; }
    const u = cogs.at(o.storeId, l.variantRef, o.orderedAt);
    if (!u) { missing.push(`cogs_unknown:variant ${l.variantRef}`); landed = null; continue; }
    const v = conv(u, `cogs ${l.variantRef}`); if (v === null) { landed = null; continue; }
    if (landed !== null) landed += v * BigInt(l.quantity);
  }
  if (o.taxMinor === null) missing.push('sales_tax_unknown');
  const shipping = sum('shipping', true), pay = sum('payment_fee', true), plat = sum('platform_fee', false), ret = sum('return_cost', false), cb = sum('chargeback', false);
  let ful = sum('fulfillment_support', !policy.fulfillmentSupportZeroDeclared);
  if (entries.every(e => e.kind !== 'fulfillment_support') && policy.fulfillmentSupportZeroDeclared) ful = 0n;
  if (missing.length || landed === null || shipping === null || pay === null || plat === null || ret === null || cb === null || ful === null || o.taxMinor === null)
    return { known: false, missing, currency: cur };
  const taxKept = o.totalMinor > 0n ? divRound(o.taxMinor * (o.totalMinor - o.refundedMinor), o.totalMinor) : 0n;
  const big = [o.totalMinor, o.refundedMinor, cb, taxKept, landed, shipping, pay + plat, ful, ret].some(x => x > MAXN);
  if (big) return { known: false, missing: ['overflow'], currency: cur };
  const r = contribution({ capturedSalesMinor: Number(o.totalMinor), refundsMinor: Number(o.refundedMinor), chargebacksMinor: Number(cb), salesTaxCollectedMinor: Number(taxKept),
    landedCogsMinor: Number(landed), shippingMinor: Number(shipping), variableFeesMinor: Number(pay + plat), fulfillmentSupportMinor: Number(ful + ret),
    contentCostMinor: 0, campaignCostMinor: 0 }); // content/campaign cost are PERIOD-level (allocated in the report), recorded here as explicit zero; returns handling sits in fulfilment/support
  if (!r.known) return { known: false, missing: [...r.missing, ...r.invalid], currency: cur };
  return { known: true, contributionMinor: BigInt(r.contributionMinor), netSalesMinor: BigInt(r.recognizedNetSalesMinor), currency: cur, basis: !declared ? 'verified' : 'includes_declared_inputs',
    components: { cogs: landed.toString(), shipping: shipping.toString(), fees: (pay + plat).toString(), fulfillmentSupport: ful.toString(), returns: ret.toString(), chargebacks: cb.toString(), taxKept: taxKept.toString() } };
}
