/**
 * Commercial KPIs (Extension 003): daily, rolling 7-day and 30-day — genuine paid orders, cancellations, refunds, revenue,
 * attributed revenue and operating profit. Only orders that came from a verified webhook exist in `oge.orders` (DB trigger),
 * test orders are excluded, and money is never mixed across currencies. Profit is reported only when every cost input is
 * known — otherwise it is `null` with the reason (never an optimistic guess). The 100/day milestone is a status flag, not a claim.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';

export interface WindowKpi {
  window: '1d' | '7d' | '30d'; from: string; to: string; currency: string;
  genuinePaidOrders: number; avgDailyPaidOrders: number; cancelledOrders: number; refundedOrders: number; partiallyRefundedOrders: number;
  grossRevenueMinor: string; refundedMinor: string; netRevenueMinor: string; attributedNetRevenueMinor: string;
  costsKnown: boolean; operatingProfitMinor: string | null; profitNullReason: string | null; spendMinor: string;
}
export interface KpiReport { asOf: string; windows: WindowKpi[]; milestone100Daily: { last1d: boolean; rolling7dAvg: boolean }; note: string }

const DAYS = { '1d': 1, '7d': 7, '30d': 30 } as const;
export async function kpis(pool: Pool, scope: Scope, asOf: Date = new Date()): Promise<KpiReport> {
  return withScope(pool, scope, async c => {
    const windows: WindowKpi[] = [];
    for (const w of ['1d', '7d', '30d'] as const) {
      const from = new Date(asOf.getTime() - DAYS[w] * 86_400_000);
      const rows = (await c.query(`
        SELECT currency,
          count(*) FILTER (WHERE financial_status IN ('paid','partially_refunded') AND cancelled_at IS NULL) AS paid,  -- fully refunded ≠ genuine paid order
          count(*) FILTER (WHERE cancelled_at IS NOT NULL) AS cancelled,
          count(*) FILTER (WHERE financial_status = 'refunded') AS refunded,
          count(*) FILTER (WHERE financial_status = 'partially_refunded') AS partial,
          coalesce(sum(total_minor) FILTER (WHERE financial_status IN ('paid','partially_refunded','refunded') AND cancelled_at IS NULL), 0)::text AS gross,
          coalesce(sum(refunded_minor) FILTER (WHERE cancelled_at IS NULL), 0)::text AS refunded_amt,
          coalesce(sum(total_minor - refunded_minor) FILTER (WHERE financial_status IN ('paid','partially_refunded','refunded') AND cancelled_at IS NULL AND attributed_publication_id IS NOT NULL), 0)::text AS attributed,
          bool_and(cogs_minor IS NOT NULL AND shipping_cost_minor IS NOT NULL AND fees_minor IS NOT NULL) FILTER (WHERE financial_status IN ('paid','partially_refunded','refunded') AND cancelled_at IS NULL) AS costs_known,
          coalesce(sum(coalesce(cogs_minor,0) + coalesce(shipping_cost_minor,0) + coalesce(fees_minor,0)) FILTER (WHERE financial_status IN ('paid','partially_refunded','refunded') AND cancelled_at IS NULL), 0)::text AS costs
        FROM oge.orders WHERE NOT is_test AND ordered_at >= $1 AND ordered_at < $2 GROUP BY currency ORDER BY currency`, [from, asOf])).rows;
      // OGE spend in the window (settled ledger amounts; currency per budget account)
      const spend = (await c.query(`SELECT a.currency, coalesce(sum(l.amount_minor),0)::text AS s FROM oge.budget_ledger l JOIN oge.budget_reservations r ON r.id=l.reservation_id
          JOIN oge.budget_accounts a ON a.id=r.leaf_account_id WHERE l.kind='SETTLE' AND l.at >= $1 AND l.at < $2 GROUP BY a.currency`, [from, asOf])).rows;
      const spendBy = new Map(spend.map(s => [String(s.currency).trim(), BigInt(s.s)]));
      for (const r of rows) {
        const cur = String(r.currency).trim(); const gross = BigInt(r.gross), ref = BigInt(r.refunded_amt), net = gross - ref, sp = spendBy.get(cur) ?? 0n;
        const known = r.costs_known === true;
        windows.push({ window: w, from: from.toISOString(), to: asOf.toISOString(), currency: cur, genuinePaidOrders: Number(r.paid), avgDailyPaidOrders: Number(r.paid) / DAYS[w],
          cancelledOrders: Number(r.cancelled), refundedOrders: Number(r.refunded), partiallyRefundedOrders: Number(r.partial),
          grossRevenueMinor: gross.toString(), refundedMinor: ref.toString(), netRevenueMinor: net.toString(), attributedNetRevenueMinor: BigInt(r.attributed).toString(),
          costsKnown: known, operatingProfitMinor: known ? (net - BigInt(r.costs) - sp).toString() : null, profitNullReason: known ? null : 'missing cogs/shipping/fees on some orders', spendMinor: sp.toString() });
      }
    }
    const paid = (w: string) => windows.filter(x => x.window === w).reduce((a, x) => a + x.genuinePaidOrders, 0);
    return { asOf: asOf.toISOString(), windows, milestone100Daily: { last1d: paid('1d') >= 100, rolling7dAvg: paid('7d') / 7 >= 100 },
      note: 'Measured from verified webhook orders only; excludes test and cancelled orders; refunds reduce net revenue; no projections.' };
  });
}

// ====================================================================================================================
// Commerce report (Ext 003 + master §14.3): daily / weekly / monthly per brand, per store, and across brands.
// Added beside `kpis()` (kept unchanged for its callers/tests). Differences: periods are LOCAL calendar days/weeks/months of the
// brand timezone (DST-correct: a 23h/25h day is still one day), money is converted per order with the FX rate valid at ORDER time,
// costs come from `cost_entries` (UNKNOWN propagates — never 0), attribution classes are explicit, and every money field that
// cannot be computed is `null`. The 100 paid orders/day figure is a milestone to measure progress against, not a forecast.
// ====================================================================================================================
import { loadRates, type RateBook } from './fx.js';
import { loadCogs, orderMargin, syncProductionExpensesIn, type CostEntry, type MarginPolicy, type Provenance } from './costs.js';

export type Granularity = 'day' | 'week' | 'month';
export interface ReportOptions {
  granularity: Granularity;
  /** Local calendar dates (brand timezone), from inclusive, to EXCLUSIVE: 'YYYY-MM-DD'. */
  fromDate: string; toDate: string;
  reportingCurrency?: string; brandIds?: string[]; policy?: MarginPolicy;
  /** Explicit, reported assumption: periods without any `fixed_operating` entry have 0 fixed cost (default: operating profit UNKNOWN there). */
  fixedOperatingZeroDeclared?: boolean; maxRateAgeMs?: number; milestonePerDay?: number;
}
export interface StoreBucket { storeId: string; shopDomain: string; currency: string; paidOrders: number; grossMinor: string; netMinor: string;
  conversion: { sessions: string | null; sessionDaysCovered: number; sessionDaysTotal: number; conversionBp: number | null; reason: string | null } }
export interface BucketTotals {
  paidOrders: number; cancelledOrders: number; fullyRefundedOrders: number; partiallyRefundedOrders: number; testOrdersExcluded: number;
  attributedOrders: number; ambiguousOrders: number; unattributedOrders: number; ordersWithKnownMargin: number; ordersWithUnknownMargin: number; ordersFxUnknown: number;
  byCurrency: Record<string, { grossMinor: string; refundsMinor: string; netMinor: string }>;
  /** reporting-currency money; null = UNKNOWN (a required rate/cost is missing) */
  grossMinor: string | null; refundsMinor: string | null; netRevenueMinor: string | null; attributedNetRevenueMinor: string | null; attributedShareBp: number | null;
  contributionMinor: string | null; contributionKnownSubtotalMinor: string; productionExpenseMinor: string | null; fixedOperatingMinor: string | null; operatingProfitMinor: string | null;
  unknownReasons: string[];
}
export interface ReportBucket { period: string; startUtc: string; endUtc: string; daysInPeriod: number; partial: boolean; totals: BucketTotals; stores: StoreBucket[];
  milestone: { targetPerDay: number; avgDailyPaidOrders: string; progressBp: number; met: boolean } }
export interface BrandReport { brandId: string; slug: string; timezone: string; reportingCurrency: string; buckets: ReportBucket[] }
export interface CommerceReport { granularity: Granularity; brands: BrandReport[]; portfolio: { reportingCurrency: string; buckets: Omit<ReportBucket, 'stores'>[] } | null; portfolioNote: string | null;
  unallocatedSharedProduction: Record<string, string>; assumptions: string[]; note: string }

type M = bigint | null;
const addM = (a: M, b: M): M => (a === null || b === null ? null : a + b);
const str = (v: M) => (v === null ? null : v.toString());

interface Acc { t: Omit<BucketTotals, 'byCurrency' | 'unknownReasons' | 'grossMinor' | 'refundsMinor' | 'netRevenueMinor' | 'attributedNetRevenueMinor' | 'attributedShareBp' | 'contributionMinor' | 'contributionKnownSubtotalMinor' | 'productionExpenseMinor' | 'fixedOperatingMinor' | 'operatingProfitMinor'>;
  by: Map<string, { g: bigint; r: bigint }>; gross: M; refunds: M; net: M; attributed: M; contribution: M; contribSub: bigint; production: M; fixed: M; reasons: Set<string> }
const newAcc = (): Acc => ({ t: { paidOrders: 0, cancelledOrders: 0, fullyRefundedOrders: 0, partiallyRefundedOrders: 0, testOrdersExcluded: 0, attributedOrders: 0, ambiguousOrders: 0, unattributedOrders: 0, ordersWithKnownMargin: 0, ordersWithUnknownMargin: 0, ordersFxUnknown: 0 },
  by: new Map(), gross: 0n, refunds: 0n, net: 0n, attributed: 0n, contribution: 0n, contribSub: 0n, production: 0n, fixed: 0n, reasons: new Set() });
function finish(a: Acc): BucketTotals {
  const profit = addM(addM(a.contribution, a.production === null ? null : -a.production), a.fixed === null ? null : -a.fixed);
  const share = a.net !== null && a.attributed !== null && a.net > 0n ? Number((a.attributed * 10000n) / a.net) : null;
  return { ...a.t, byCurrency: Object.fromEntries([...a.by].map(([k, v]) => [k, { grossMinor: v.g.toString(), refundsMinor: v.r.toString(), netMinor: (v.g - v.r).toString() }])),
    grossMinor: str(a.gross), refundsMinor: str(a.refunds), netRevenueMinor: str(a.net), attributedNetRevenueMinor: str(a.attributed), attributedShareBp: share,
    contributionMinor: str(a.contribution), contributionKnownSubtotalMinor: a.contribSub.toString(), productionExpenseMinor: str(a.production), fixedOperatingMinor: str(a.fixed), operatingProfitMinor: str(profit),
    unknownReasons: [...a.reasons].sort() };
}
function merge(into: Acc, from: Acc) {
  for (const k of Object.keys(into.t) as (keyof Acc['t'])[]) into.t[k] += from.t[k];
  for (const [k, v] of from.by) { const x = into.by.get(k) ?? { g: 0n, r: 0n }; x.g += v.g; x.r += v.r; into.by.set(k, x); }
  into.gross = addM(into.gross, from.gross); into.refunds = addM(into.refunds, from.refunds); into.net = addM(into.net, from.net); into.attributed = addM(into.attributed, from.attributed);
  into.contribution = addM(into.contribution, from.contribution); into.contribSub += from.contribSub; into.production = addM(into.production, from.production); into.fixed = addM(into.fixed, from.fixed);
  for (const r of from.reasons) into.reasons.add(r);
}

const fmts = new Map<string, Intl.DateTimeFormat>();
export function localDate(d: Date, tz: string): string {
  let f = fmts.get(tz); if (!f) { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); fmts.set(tz, f); }
  return f.format(d);
}
const D = (s: string) => { const [y, m, d] = s.split('-').map(Number) as [number, number, number]; return Date.UTC(y, m - 1, d); };
const S = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (s: string, n: number) => S(D(s) + n * 86_400_000);
export function bucketStart(date: string, g: Granularity): string {
  if (g === 'day') return date;
  if (g === 'week') return addDays(date, -((new Date(D(date)).getUTCDay() + 6) % 7)); // ISO week: Monday
  return `${date.slice(0, 7)}-01`;
}
export function nextBucket(start: string, g: Granularity): string {
  if (g === 'day') return addDays(start, 1); if (g === 'week') return addDays(start, 7);
  const y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7)); return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function commerceReport(pool: Pool, scope: Scope, o: ReportOptions): Promise<CommerceReport> {
  if (!DATE_RE.test(o.fromDate) || !DATE_RE.test(o.toDate) || o.toDate <= o.fromDate) throw new Error('fromDate/toDate must be YYYY-MM-DD with toDate > fromDate');
  const target = o.milestonePerDay ?? 100;
  return withScope(pool, scope, async c => {
    const fx = await loadRates(c, o.maxRateAgeMs);
    const brands = (await c.query(`SELECT id, slug, timezone, default_currency FROM oge.brands WHERE NOT is_reference AND ($1::uuid[] IS NULL OR id = ANY($1)) ORDER BY slug`, [o.brandIds ?? null])).rows;
    const mid = new Map<string, Date>();
    const midnight = async (date: string, tz: string) => { const k = `${tz}|${date}`; let v = mid.get(k); if (!v) { v = (await c.query(`SELECT ($1::date::timestamp AT TIME ZONE $2) AS t`, [date, tz])).rows[0].t as Date; mid.set(k, v); } return v; };
    const rangeUtc: [number, number][] = []; const out: BrandReport[] = []; const accs = new Map<string, Map<string, { acc: Acc; startUtc: Date; endUtc: Date; days: number; partial: boolean }>>();
    const rcurrencies = new Set<string>();
    for (const b of brands) {
      const tz = b.timezone as string; const rc = (o.reportingCurrency ?? String(b.default_currency).trim()); rcurrencies.add(rc);
      const from = await midnight(o.fromDate, tz), to = await midnight(o.toDate, tz); rangeUtc.push([from.getTime(), to.getTime()]);
      // bucket skeleton (empty periods are reported: a day with 0 orders matters for the milestone)
      const buckets = new Map<string, { acc: Acc; startUtc: Date; endUtc: Date; days: number; partial: boolean; startDate: string; endDate: string }>();
      for (let d = o.fromDate; d < o.toDate; d = addDays(d, 1)) {
        const bs = bucketStart(d, o.granularity); if (buckets.has(bs)) continue;
        const sDate = bs < o.fromDate ? o.fromDate : bs; const nb = nextBucket(bs, o.granularity); const eDate = nb > o.toDate ? o.toDate : nb;
        buckets.set(bs, { acc: newAcc(), startUtc: await midnight(sDate, tz), endUtc: await midnight(eDate, tz), days: (D(eDate) - D(sDate)) / 86_400_000, partial: bs < o.fromDate || nb > o.toDate, startDate: sDate, endDate: eDate });
      }
      const stores = (await c.query(`SELECT id, shop_domain, shop_currency FROM oge.store_connections WHERE brand_id=$1 ORDER BY shop_domain`, [b.id])).rows;
      const orders = (await c.query(`SELECT o.id, o.store_id, o.ordered_at, o.financial_status, o.cancelled_at, o.is_test, o.currency, o.total_minor::text AS total, o.refunded_minor::text AS refunded, x.tax_minor::text AS tax
        FROM oge.orders o LEFT JOIN oge.order_extras x ON x.order_id = o.id WHERE o.brand_id=$1 AND o.ordered_at >= $2 AND o.ordered_at < $3 ORDER BY o.ordered_at, o.id`, [b.id, from, to])).rows;
      const ids = orders.map(r => r.id);
      const lines = new Map<string, { variantRef: string | null; quantity: number }[]>();
      for (const r of (await c.query(`SELECT order_id, variant_ref, quantity FROM oge.order_lines WHERE brand_id=$1 AND quantity > 0 AND order_id = ANY($2::uuid[])`, [b.id, ids])).rows) { const a = lines.get(r.order_id) ?? []; a.push({ variantRef: r.variant_ref, quantity: r.quantity }); lines.set(r.order_id, a); }
      const costs = new Map<string, CostEntry[]>();
      for (const r of (await c.query(`SELECT order_id, kind, amount_minor::text AS a, currency, valid_from, provenance FROM oge.cost_entries WHERE brand_id=$1 AND order_id = ANY($2::uuid[])`, [b.id, ids])).rows) {
        const a = costs.get(r.order_id) ?? []; a.push({ kind: r.kind, amount: BigInt(r.a), currency: String(r.currency).trim(), at: r.valid_from, provenance: r.provenance as Provenance }); costs.set(r.order_id, a); }
      const attr = new Map<string, { credited: boolean; ambiguous: boolean }>();
      for (const r of (await c.query(`SELECT order_id, attribution_class, credited FROM oge.attribution_links WHERE brand_id=$1 AND attribution_class <> 'SUPERSEDED' AND order_id = ANY($2::uuid[])`, [b.id, ids])).rows) {
        const a = attr.get(r.order_id) ?? { credited: false, ambiguous: false }; if (r.credited) a.credited = true; if (r.attribution_class === 'AMBIGUOUS') a.ambiguous = true; attr.set(r.order_id, a); }
      const cogs = await loadCogs(c, b.id);
      const storeAcc = new Map<string, Map<string, { paid: number; gross: bigint; net: bigint }>>(); // bucket -> store -> native
      const storeById = new Map<string, { id: string; shop_domain: string; shop_currency: string }>(stores.map(s => [s.id, s]));

      for (const r of orders) {
        const bs = bucketStart(localDate(r.ordered_at, tz), o.granularity); const bk = buckets.get(bs)!; const a = bk.acc;
        const cur = String(r.currency).trim(); const total = BigInt(r.total), refunded = BigInt(r.refunded);
        if (r.is_test) { a.t.testOrdersExcluded++; continue; }
        if (r.cancelled_at) { a.t.cancelledOrders++; continue; }
        const st = r.financial_status as string;
        if (!['paid', 'partially_refunded', 'refunded'].includes(st)) continue;
        const genuine = st !== 'refunded';
        if (genuine) a.t.paidOrders++; if (st === 'refunded') a.t.fullyRefundedOrders++; if (st === 'partially_refunded') a.t.partiallyRefundedOrders++;
        const nat = a.by.get(cur) ?? { g: 0n, r: 0n }; nat.g += total; nat.r += refunded; a.by.set(cur, nat);
        const sm = storeAcc.get(bs) ?? new Map(); const se = sm.get(r.store_id) ?? { paid: 0, gross: 0n, net: 0n }; if (genuine) se.paid++; se.gross += total; se.net += total - refunded; sm.set(r.store_id, se); storeAcc.set(bs, sm);
        const conv = (v: bigint, what: string): M => { const x = fx.convert(v, cur, rc, r.ordered_at); if (!x.known) { a.reasons.add(`fx_${x.reason.toLowerCase()}:${cur}>${rc}`); return null; } void what; return x.minor; };
        const g = conv(total, 'gross'), rf = conv(refunded, 'refunds'), nt = conv(total - refunded, 'net');
        if (g === null) a.t.ordersFxUnknown++;
        a.gross = addM(a.gross, g); a.refunds = addM(a.refunds, rf); a.net = addM(a.net, nt);
        const at = attr.get(r.id);
        if (genuine) { if (at?.credited) a.t.attributedOrders++; else if (at?.ambiguous) a.t.ambiguousOrders++; else a.t.unattributedOrders++; }
        if (at?.credited) a.attributed = addM(a.attributed, nt);
        const m = orderMargin({ storeId: r.store_id, currency: cur, orderedAt: r.ordered_at, totalMinor: total, refundedMinor: refunded, taxMinor: r.tax === null ? null : BigInt(r.tax), lines: lines.get(r.id) ?? [] }, costs.get(r.id) ?? [], cogs, fx, o.policy);
        if (!m.known) { a.t.ordersWithUnknownMargin++; a.contribution = null; for (const x of m.missing) a.reasons.add(x.replace(/ [0-9]+$/, '')); }
        else {
          a.t.ordersWithKnownMargin++;
          const cv = fx.convert(m.contributionMinor, cur, rc, r.ordered_at);
          if (!cv.known) { a.contribution = null; a.reasons.add(`fx_${cv.reason.toLowerCase()}:${cur}>${rc}`); }
          else { a.contribution = addM(a.contribution, cv.minor); a.contribSub += cv.minor; }
        }
      }
      // period-level costs: production (by incurred instant) and fixed operating (pro rata by overlap)
      await syncProductionExpensesIn(c, b.id); // settled brand spend is copied (idempotent) so it can never read as 0 merely because nobody synced it
      for (const r of (await c.query(`SELECT amount_minor::text AS a, currency, valid_from FROM oge.cost_entries WHERE brand_id=$1 AND kind='production_expense' AND valid_from >= $2 AND valid_from < $3`, [b.id, from, to])).rows) {
        const bk = buckets.get(bucketStart(localDate(r.valid_from, tz), o.granularity))!;
        const x = fx.convert(BigInt(r.a), String(r.currency).trim(), rc, r.valid_from);
        if (!x.known) { bk.acc.production = null; bk.acc.reasons.add(`fx_${x.reason.toLowerCase()}:${String(r.currency).trim()}>${rc}(production)`); } else bk.acc.production = addM(bk.acc.production, x.minor);
      }
      const fixedRows = (await c.query(`SELECT amount_minor::text AS a, currency, valid_from, valid_until FROM oge.cost_entries WHERE brand_id=$1 AND kind='fixed_operating' AND valid_from < $3 AND valid_until > $2`, [b.id, from, to])).rows;
      for (const r of fixedRows) {
        const span = BigInt(r.valid_until.getTime() - r.valid_from.getTime());
        for (const bk of buckets.values()) {
          const lo = Math.max(bk.startUtc.getTime(), r.valid_from.getTime()), hi = Math.min(bk.endUtc.getTime(), r.valid_until.getTime()); if (hi <= lo) continue;
          const x = fx.convert(BigInt(r.a), String(r.currency).trim(), rc, bk.startUtc);
          if (!x.known) { bk.acc.fixed = null; bk.acc.reasons.add(`fx_${x.reason.toLowerCase()}:${String(r.currency).trim()}>${rc}(fixed)`); }
          else bk.acc.fixed = addM(bk.acc.fixed, (x.minor * BigInt(hi - lo) * 2n + span) / (2n * span));
        }
      }
      if (!o.fixedOperatingZeroDeclared) for (const bk of buckets.values()) { // coverage: union of declared validity windows must span the whole period, else UNKNOWN (never 0)
        const iv = fixedRows.map(r => [Math.max(bk.startUtc.getTime(), r.valid_from.getTime()), Math.min(bk.endUtc.getTime(), r.valid_until.getTime())] as const).filter(([l, h]) => h > l).sort((x, y) => x[0] - y[0]);
        let cur = bk.startUtc.getTime(); for (const [l, h] of iv) { if (l > cur) break; cur = Math.max(cur, h); }
        if (cur < bk.endUtc.getTime()) { bk.acc.fixed = null; bk.acc.reasons.add('fixed_operating_not_declared'); }
      }
      const sessions = new Map<string, Map<string, bigint>>();
      for (const r of (await c.query(`SELECT store_id, day::text AS day, sessions::text AS s FROM oge.store_sessions WHERE brand_id=$1 AND day >= $2::date AND day < $3::date`, [b.id, o.fromDate, o.toDate])).rows) { const m = sessions.get(r.store_id) ?? new Map(); m.set(r.day, BigInt(r.s)); sessions.set(r.store_id, m); }

      const reportBuckets: ReportBucket[] = [];
      const acc = new Map<string, { acc: Acc; startUtc: Date; endUtc: Date; days: number; partial: boolean }>();
      for (const [bs, bk] of [...buckets].sort(([x], [y]) => (x < y ? -1 : 1))) {
        acc.set(bs, bk);
        const sb: StoreBucket[] = stores.map(s => {
          const n = storeAcc.get(bs)?.get(s.id) ?? { paid: 0, gross: 0n, net: 0n };
          let covered = 0, sum = 0n; for (let d = bk.startDate; d < bk.endDate; d = addDays(d, 1)) { const v = sessions.get(s.id)?.get(d); if (v !== undefined) { covered++; sum += v; } }
          const complete = covered === bk.days; const conv = complete && sum > 0n ? Number((BigInt(n.paid) * 10000n) / sum) : null;
          return { storeId: s.id, shopDomain: s.shop_domain, currency: String(s.shop_currency).trim(), paidOrders: n.paid, grossMinor: n.gross.toString(), netMinor: n.net.toString(),
            conversion: { sessions: complete ? sum.toString() : null, sessionDaysCovered: covered, sessionDaysTotal: bk.days, conversionBp: conv,
              reason: complete ? (sum === 0n ? 'zero_sessions' : null) : covered === 0 ? 'sessions_not_provided' : 'sessions_partially_provided' } };
        });
        void storeById;
        const totals = finish(bk.acc); const avg = bk.days > 0 ? (BigInt(totals.paidOrders) * 100n) / BigInt(bk.days) : 0n;
        reportBuckets.push({ period: bs, startUtc: bk.startUtc.toISOString(), endUtc: bk.endUtc.toISOString(), daysInPeriod: bk.days, partial: bk.partial, totals, stores: sb,
          milestone: { targetPerDay: target, avgDailyPaidOrders: `${avg / 100n}.${String(avg % 100n).padStart(2, '0')}`, progressBp: Number((BigInt(totals.paidOrders) * 10000n) / (BigInt(bk.days || 1) * BigInt(target))),
            met: BigInt(totals.paidOrders) >= BigInt(bk.days) * BigInt(target) } });
      }
      accs.set(b.id, acc);
      out.push({ brandId: b.id, slug: b.slug, timezone: tz, reportingCurrency: rc, buckets: reportBuckets });
    }
    // across brands: only when a single reporting currency applies (no silent mixing)
    let portfolio: CommerceReport['portfolio'] = null; let portfolioNote: string | null = null;
    if (out.length > 1) {
      if (rcurrencies.size !== 1) portfolioNote = 'brands have different reporting currencies; pass reportingCurrency to get a portfolio roll-up';
      else {
        const merged = new Map<string, { acc: Acc; days: number; start: string; end: string; partial: boolean }>();
        for (const [bid, m] of accs) for (const [bs, bk] of m) {
          const x = merged.get(bs) ?? { acc: newAcc(), days: bk.days, start: bk.startUtc.toISOString(), end: bk.endUtc.toISOString(), partial: bk.partial }; merge(x.acc, bk.acc); merged.set(bs, x); void bid; }
        portfolio = { reportingCurrency: [...rcurrencies][0]!, buckets: [...merged].sort(([x], [y]) => (x < y ? -1 : 1)).map(([bs, x]) => { const t = finish(x.acc);
          return { period: bs, startUtc: x.start, endUtc: x.end, daysInPeriod: x.days, partial: x.partial, totals: t,
            milestone: { targetPerDay: target, avgDailyPaidOrders: (t.paidOrders / (x.days || 1)).toFixed(2), progressBp: Math.floor(t.paidOrders * 10000 / ((x.days || 1) * target)), met: t.paidOrders >= (x.days || 1) * target } }; }) };
        portfolioNote = 'bucket labels are local dates of each brand\'s own timezone; UTC bounds shown are the first brand\'s';
      }
    }
    const lo = new Date(Math.min(...[...rangeUtc.map(x => x[0])], Date.parse(`${o.fromDate}T00:00:00Z`))), hi = new Date(Math.max(...[...rangeUtc.map(x => x[1])], Date.parse(`${o.toDate}T00:00:00Z`)));
    const shared = scope.brandId ? [] : (await c.query(`SELECT btrim(r.currency) AS cur, sum(r.settled_minor)::text AS s FROM oge.budget_reservations r
      JOIN LATERAL (SELECT max(at) AS at FROM oge.budget_ledger x WHERE x.reservation_id = r.id AND x.kind='SETTLE') l ON true
      WHERE r.brand_id IS NULL AND r.state='SETTLED' AND l.at >= $1 AND l.at < $2 GROUP BY 1`, [lo, hi])).rows;
    return { granularity: o.granularity, brands: out, portfolio, portfolioNote, unallocatedSharedProduction: Object.fromEntries(shared.map(r => [r.cur, r.s])),
      assumptions: ['genuine paid order = paid or partially refunded, not test, not cancelled (fully refunded and cancelled are counted separately)',
        'sales tax removed pro rata on the non-refunded part of the order total; COGS of fully refunded orders counted as incurred', 'order-level costs and money are converted at the FX rate valid at ORDER time; missing/stale rate => UNKNOWN (null)',
        `fulfilment/support variable cost ${o.policy?.fulfillmentSupportZeroDeclared ? 'explicitly declared 0 when no entry exists' : 'required per order (missing => margin UNKNOWN)'}`,
        'production expense = SETTLED brand budget reservations, counted in the local period of settlement; tenant-wide (brand-less) reservations are NOT allocated to brands (see unallocatedSharedProduction)',
        o.fixedOperatingZeroDeclared ? 'periods without a fixed_operating entry are explicitly treated as 0 fixed cost' : 'operating profit is UNKNOWN (null) for periods not fully covered by declared fixed_operating entries (declare 0 explicitly or pass fixedOperatingZeroDeclared)',
        'fixed operating costs are prorated by time overlap with each period (±1 minor unit rounding per period)',
        'platform/app fees are included only when recorded as platform_fee entries; absence is treated as "none" (payment fees, by contrast, are required)',
        'unallocatedSharedProduction covers settlements inside the report window only'],
      note: `The ${target} paid orders/day figure is a commercial milestone to measure progress against — an objective, not a forecast or a guarantee.` };
  });
}
