/**
 * Command Wall (ADR-023): the spend meter. Reads the hierarchical budget ledger (guardian/budgets/ledger.ts) and says it
 * the way an operator reads it: the share LEFT as a ring, the average burn per day, how long the rest lasts at that pace,
 * and whether what is left still covers one typical reservation ("lowRun").
 *
 * Display rules (learned from a competitor's public description, ADR-023 §3):
 *  - the share shown is what is LEFT: 100 only while nothing is used; never 100 once something is used; never 0 while
 *    anything is left (min 1); 0 only when nothing is left.
 *  - amounts are minor units (bigint) and are never rounded up: a figure never says more than there is.
 * Read-only. Never reserves, settles or releases anything.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';

/** Share of `limit` that is left after `used`, under the rules above. null when there is no limit to measure against. */
export function ringPercent(limit: bigint, used: bigint): number | null {
  if (limit <= 0n) return null;
  if (used <= 0n) return 100;
  const left = limit - used;
  if (left <= 0n) return 0;
  const pct = Number((left * 100n) / limit);            // floor
  return Math.min(99, Math.max(1, pct));
}

/** Median of positive amounts (as bigint), or null for none. */
export function median(xs: bigint[]): bigint | null {
  const s = xs.filter(x => x > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2n;
}

export interface BudgetLine {
  id: string; parentId: string | null; scopeKind: string; scopeRef: string; brandId: string | null; currency: string;
  limitMinor: string; reservedMinor: string; settledMinor: string; leftMinor: string;
  leftPct: number | null;
  /** Settled spend per day over the last `windowDays` (floor), minor units. */
  burnPerDayMinor: string;
  /** Whole days the rest lasts at that pace (floor); null when nothing was spent in the window. */
  runwayDays: number | null;
  /** Median of the last 20 reservations on this account (a "typical run"), minor units; null when none. */
  typicalRunMinor: string | null;
  /** What is left no longer covers one typical run: the next one will most likely be refused (WAIT_BUDGET). */
  lowRun: boolean;
  periodEnd: string;
  tone: 'ok' | 'low' | 'empty';
}

export interface BudgetView { generatedAt: string; windowDays: number; lines: BudgetLine[] }

export async function loadBudget(pool: Pool, scope: Scope, now: Date, windowDays = 7): Promise<BudgetView> {
  if (!Number.isSafeInteger(windowDays) || windowDays < 1 || windowDays > 90) throw new Error('windowDays must be 1..90');
  const since = new Date(now.getTime() - windowDays * 86_400_000);
  const rows = await withScope(pool, scope, async c => (await c.query(`
    SELECT a.id, a.parent_id, a.scope_kind, a.scope_ref, a.brand_id, a.currency, a.limit_minor::text, a.reserved_minor::text, a.settled_minor::text, a.period_end,
      COALESCE((SELECT sum(l.amount_minor) FROM oge.budget_ledger l JOIN oge.budget_reservations r ON r.id = l.reservation_id
                 WHERE r.leaf_account_id = a.id AND l.kind = 'SETTLE' AND l.at >= $2 AND l.at < $1), 0)::text AS settled_window,
      ARRAY(SELECT r.amount_minor::text FROM oge.budget_reservations r WHERE r.leaf_account_id = a.id ORDER BY r.created_at DESC LIMIT 20) AS recent
    FROM oge.budget_accounts a
    WHERE a.period_start <= $1 AND a.period_end > $1
    ORDER BY CASE a.scope_kind WHEN 'overall' THEN 0 WHEN 'provider' THEN 1 WHEN 'brand' THEN 2 WHEN 'campaign' THEN 3 ELSE 4 END, a.scope_ref`, [now, since])).rows);

  const lines: BudgetLine[] = rows.map(r => {
    const limit = BigInt(r.limit_minor), reserved = BigInt(r.reserved_minor), settled = BigInt(r.settled_minor);
    const used = reserved + settled;
    const left = limit - used > 0n ? limit - used : 0n;
    const burn = BigInt(r.settled_window) / BigInt(windowDays);
    const typical = median((r.recent as string[]).map(x => BigInt(x)));
    const lowRun = typical !== null && left < typical;
    const leftPct = ringPercent(limit, used);
    return {
      id: r.id, parentId: r.parent_id, scopeKind: r.scope_kind, scopeRef: r.scope_ref, brandId: r.brand_id, currency: r.currency,
      limitMinor: limit.toString(), reservedMinor: reserved.toString(), settledMinor: settled.toString(), leftMinor: left.toString(),
      leftPct,
      burnPerDayMinor: burn.toString(),
      runwayDays: burn > 0n ? Number(left / burn) : null,
      typicalRunMinor: typical === null ? null : typical.toString(),
      lowRun,
      periodEnd: (r.period_end as Date).toISOString(),
      tone: left === 0n && limit > 0n ? 'empty' : lowRun || (leftPct !== null && leftPct < 20) ? 'low' : 'ok',
    };
  });
  return { generatedAt: now.toISOString(), windowDays, lines };
}
