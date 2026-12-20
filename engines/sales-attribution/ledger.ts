// Order money ledger in integer minor units (spec §14.1/§14.2). Strict, fail closed.
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';

export const EVENT_KINDS = ['paid', 'refund', 'cancel', 'chargeback'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface LedgerEvent {
  id: string; kind: EventKind; amountMinor: number; currency: string;
  orderId: string; brandScope: string; authenticated: boolean;
}
export interface LedgerScope { orderId: string; brandScope: string; currency: string }

export type LedgerResult =
  | {
      ok: true;
      paidMinor: number; refundedMinor: number; canceledMinor: number; chargebackMinor: number;
      netMinor: number; acceptedIds: string[]; deduped: number; ignored: number;
    }
  | { ok: false; reason: 'malformed_event' | 'id_conflict' | 'needs_reconciliation' | 'invalid_scope' | 'overflow'; detail?: string };

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);
const MAX = BigInt(Number.MAX_SAFE_INTEGER);

export function computeLedger(events: unknown, scope: LedgerScope): LedgerResult {
  if (!scope || typeof scope.orderId !== 'string' || scope.orderId === '' || typeof scope.brandScope !== 'string' ||
    scope.brandScope === '' || typeof scope.currency !== 'string' || !/^[A-Z]{3}$/.test(scope.currency)) {
    return { ok: false, reason: 'invalid_scope' };
  }
  if (!Array.isArray(events)) return { ok: false, reason: 'malformed_event', detail: 'events_not_array' };
  const seen = new Map<string, string>();
  const sums: Record<EventKind, bigint> = { paid: 0n, refund: 0n, cancel: 0n, chargeback: 0n };
  let deduped = 0;
  let ignored = 0;
  for (let i = 0; i < events.length; i++) {
    const e = events[i] as unknown;
    if (typeof e !== 'object' || e === null || Array.isArray(e)) return { ok: false, reason: 'malformed_event', detail: `index:${i}` };
    const r = e as Record<string, unknown>;
    // Out-of-scope or unauthenticated: ignored, never counted. `authenticated` must be exactly true.
    if (r.orderId !== scope.orderId || r.brandScope !== scope.brandScope || r.authenticated !== true) { ignored++; continue; }
    if (typeof r.id !== 'string' || r.id === '') return { ok: false, reason: 'malformed_event', detail: `id:${i}` };
    if (typeof r.kind !== 'string' || !(EVENT_KINDS as readonly string[]).includes(r.kind)) return { ok: false, reason: 'malformed_event', detail: `kind:${r.id}` };
    if (!isInt(r.amountMinor) || r.amountMinor < 0) return { ok: false, reason: 'malformed_event', detail: `amount:${r.id}` };
    if (r.currency !== scope.currency) return { ok: false, reason: 'malformed_event', detail: `currency:${r.id}` };
    const payload = canonicalJson({
      id: r.id, kind: r.kind, amountMinor: r.amountMinor, currency: r.currency,
      orderId: r.orderId, brandScope: r.brandScope, authenticated: true,
    });
    const prev = seen.get(r.id);
    if (prev !== undefined) {
      if (prev !== payload) return { ok: false, reason: 'id_conflict', detail: r.id };
      deduped++;
      continue;
    }
    seen.set(r.id, payload);
    sums[r.kind as EventKind] += BigInt(r.amountMinor);
  }
  const reversals = sums.refund + sums.cancel + sums.chargeback;
  if (sums.paid > MAX || reversals > MAX) return { ok: false, reason: 'overflow' };
  if (reversals > sums.paid) return { ok: false, reason: 'needs_reconciliation' };
  return {
    ok: true,
    paidMinor: Number(sums.paid), refundedMinor: Number(sums.refund), canceledMinor: Number(sums.cancel),
    chargebackMinor: Number(sums.chargeback), netMinor: Number(sums.paid - reversals),
    acceptedIds: [...seen.keys()], deduped, ignored,
  };
}

export const CONTRIBUTION_TERMS = [
  'capturedSalesMinor', 'refundsMinor', 'chargebacksMinor', 'salesTaxCollectedMinor',
  'landedCogsMinor', 'shippingMinor', 'variableFeesMinor', 'fulfillmentSupportMinor',
  'contentCostMinor', 'campaignCostMinor',
] as const;
export type ContributionTerm = (typeof CONTRIBUTION_TERMS)[number];
export type ContributionResult =
  | { known: true; recognizedNetSalesMinor: number; contributionMinor: number }
  | { known: false; missing: string[]; invalid: string[] };

/**
 * contribution = (captured - refunds - chargebacks - sales_tax_collected)
 *   - landed_COGS - shipping - variable_fees - fulfillment/support - content_cost - campaign_cost
 * Every term is required (pass 0 explicitly, e.g. tax 0 if captured is already tax-exclusive).
 * Missing/null/undefined -> unknown; non-integer or negative -> invalid. Never returns a guessed number.
 */
export function contribution(terms: Partial<Record<ContributionTerm, unknown>>): ContributionResult {
  const missing: string[] = [];
  const invalid: string[] = [];
  const v = {} as Record<ContributionTerm, number>;
  const t = (terms ?? {}) as Record<string, unknown>;
  for (const k of CONTRIBUTION_TERMS) {
    const x = t[k];
    if (x === undefined || x === null) missing.push(k);
    else if (!isInt(x) || x < 0) invalid.push(k);
    else v[k] = x;
  }
  if (missing.length || invalid.length) return { known: false, missing, invalid };
  const net = BigInt(v.capturedSalesMinor) - BigInt(v.refundsMinor) - BigInt(v.chargebacksMinor) - BigInt(v.salesTaxCollectedMinor);
  const c = net - BigInt(v.landedCogsMinor) - BigInt(v.shippingMinor) - BigInt(v.variableFeesMinor) -
    BigInt(v.fulfillmentSupportMinor) - BigInt(v.contentCostMinor) - BigInt(v.campaignCostMinor);
  const lim = MAX;
  if (net > lim || net < -lim || c > lim || c < -lim) return { known: false, missing: [], invalid: ['overflow'] };
  return { known: true, recognizedNetSalesMinor: Number(net), contributionMinor: Number(c) };
}

/** ceil(fixed / perOrderContribution); null when contribution <= 0 or inputs malformed. */
export function breakEvenOrders(fixedMinor: unknown, perOrderContributionMinor: unknown): number | null {
  if (!isInt(fixedMinor) || fixedMinor < 0 || !isInt(perOrderContributionMinor) || perOrderContributionMinor <= 0) return null;
  const q = (BigInt(fixedMinor) + BigInt(perOrderContributionMinor) - 1n) / BigInt(perOrderContributionMinor);
  return Number(q);
}
