/**
 * FX conversion for commercial figures. Rates are INPUTS recorded with a source and an as-of instant (`oge.fx_rates`); code never fetches
 * them. Convention: 1 base = `rate` quote, valid from `as_of` until the next row of the pair. Conversion of an amount at time T uses the
 * newest rate with as_of <= T (the rate valid at order time); a missing or too-old rate yields UNKNOWN — never 0, never "latest".
 * All arithmetic is exact (BigInt over decimal strings); minor-unit exponents differ per currency (JPY 0, KWD 3, default 2).
 */
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { EXP } from '../../integrations/shopify/orders.js';

export const minorExponent = (cur: string): number => EXP[cur] ?? 2;
export const DEFAULT_MAX_RATE_AGE_MS = 10 * 86_400_000; // covers weekends + a holiday for daily reference-rate publishers

export interface RateRow { base: string; quote: string; rate: string; asOf: Date; source: string }
export type FxResult = { known: true; minor: bigint; rate: { base: string; quote: string; rate: string; asOf: string; source: string; inverse: boolean } | null }
  | { known: false; reason: 'NO_RATE' | 'STALE_RATE' };

const DEC = /^(\d{1,12})(?:\.(\d{1,12}))?$/;
/** Exact decimal string → fraction (num/den). Rejects non-positive and malformed rates. */
export function parseRate(s: string): { num: bigint; den: bigint } {
  const m = DEC.exec(String(s).trim()); if (!m) throw new Error(`malformed fx rate ${s}`);
  const frac = m[2] ?? ''; const num = BigInt(m[1]! + frac); if (num <= 0n) throw new Error('fx rate must be > 0');
  return { num, den: 10n ** BigInt(frac.length) };
}
const roundDiv = (n: bigint, d: bigint): bigint => { // round half away from zero
  const neg = (n < 0n) !== (d < 0n); const a = n < 0n ? -n : n, b = d < 0n ? -d : d;
  const q = (2n * a + b) / (2n * b); return neg ? -q : q;
};

export class RateBook {
  private byPair = new Map<string, RateRow[]>();
  constructor(rows: RateRow[], private maxAgeMs = DEFAULT_MAX_RATE_AGE_MS) {
    for (const r of rows) { const k = `${r.base}>${r.quote}`; const a = this.byPair.get(k) ?? []; a.push(r); this.byPair.set(k, a); }
    for (const a of this.byPair.values()) a.sort((x, y) => x.asOf.getTime() - y.asOf.getTime());
  }
  private valid(base: string, quote: string, at: Date): RateRow | 'STALE' | undefined {
    const a = this.byPair.get(`${base}>${quote}`); if (!a) return undefined;
    let hit: RateRow | undefined; for (const r of a) if (r.asOf.getTime() <= at.getTime()) hit = r; else break;
    if (!hit) return undefined;
    return at.getTime() - hit.asOf.getTime() > this.maxAgeMs ? 'STALE' : hit;
  }
  /** Rate usable at `at` (direct pair, else the inverse of the opposite pair), or why not. */
  rateAt(from: string, to: string, at: Date): { row: RateRow; inverse: boolean } | { reason: 'NO_RATE' | 'STALE_RATE' } {
    const d = this.valid(from, to, at), i = this.valid(to, from, at);
    // newest valid direction wins; a stale-only answer is reported as stale
    if (d && d !== 'STALE' && i && i !== 'STALE') return d.asOf >= i.asOf ? { row: d, inverse: false } : { row: i, inverse: true };
    if (d && d !== 'STALE') return { row: d, inverse: false };
    if (i && i !== 'STALE') return { row: i, inverse: true };
    return { reason: d === 'STALE' || i === 'STALE' ? 'STALE_RATE' : 'NO_RATE' };
  }
  convert(minor: bigint, from: string, to: string, at: Date): FxResult {
    if (from === to) return { known: true, minor, rate: null };
    const r = this.rateAt(from, to, at);
    if ('reason' in r) return { known: false, reason: r.reason };
    const { num, den } = parseRate(r.row.rate);
    const sh = BigInt(minorExponent(to) - minorExponent(from));
    let n = minor * (r.inverse ? den : num), d = r.inverse ? num : den;
    if (sh >= 0n) n *= 10n ** sh; else d *= 10n ** -sh;
    return { known: true, minor: roundDiv(n, d), rate: { base: r.row.base, quote: r.row.quote, rate: r.row.rate, asOf: r.row.asOf.toISOString(), source: r.row.source, inverse: r.inverse } };
  }
}

export async function loadRates(c: Client, maxAgeMs?: number): Promise<RateBook> {
  const rows = (await c.query(`SELECT base_currency, quote_currency, rate::text AS rate, as_of, source FROM oge.fx_rates`)).rows;
  return new RateBook(rows.map(r => ({ base: String(r.base_currency).trim(), quote: String(r.quote_currency).trim(), rate: r.rate, asOf: r.as_of, source: r.source })), maxAgeMs);
}

/** Records an operator/feed-supplied rate (tenant session only). Idempotent per (pair, as_of): a different rate for the same instant is an error. */
export async function recordRate(pool: Pool, scope: Scope, r: { base: string; quote: string; rate: string; asOf: Date; source: string; sourceRef?: string }): Promise<void> {
  parseRate(r.rate);
  await withScope(pool, scope, async c => {
    const ins = await c.query(`INSERT INTO oge.fx_rates(tenant_id, base_currency, quote_currency, rate, as_of, source, source_ref) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (tenant_id, base_currency, quote_currency, as_of) DO NOTHING RETURNING 1`, [scope.tenantId, r.base, r.quote, r.rate, r.asOf, r.source, r.sourceRef ?? null]);
    if (!ins.rowCount) {
      const ex = (await c.query(`SELECT rate::text AS rate FROM oge.fx_rates WHERE tenant_id=$1 AND base_currency=$2 AND quote_currency=$3 AND as_of=$4`, [scope.tenantId, r.base, r.quote, r.asOf])).rows[0];
      if (!ex || parseRate(ex.rate).num * parseRate(r.rate).den !== parseRate(r.rate).num * parseRate(ex.rate).den) throw new Error('fx rate already recorded for this instant with a different value');
    }
  });
}
