/**
 * Owner follow-up 2026-12-02: every LLM call of the community pipeline (comment classifier second opinion, reply phrasing, objection replies) goes
 * through the budget ledger like the brief drafter: reserve on the brand's anthropic leaf BEFORE the call, settle with the provider-reported cost.
 * The monthly hard cap (owner: 75 USD, shared with all other LLM use) is the limit of the anthropic PROVIDER account above the brand leaves
 * (overall → provider → brand): a reservation that would cross it is refused. No leaf, a refused reservation or an overage the books cannot absorb
 * → LlmBudgetUnavailable, and the callers fall back to their deterministic path (rules / templates / human).
 */
import { newIdempotencyKey, release, reserve, settle } from '../../guardian/budgets/ledger.js';
import type { Pool } from '../../infrastructure/database/db.js';
import type { LlmGateway, LlmResult, LlmTask } from './llm-gateway.js';

export class LlmBudgetUnavailable extends Error { constructor(msg: string) { super(msg); this.name = 'LlmBudgetUnavailable'; } }

export function meteredGateway(inner: LlmGateway, pool: Pool, scope: { tenantId: string; brandId: string }, leafOf: (brandId: string) => Promise<string | null>, o: { reserveMinor?: number } = {}): LlmGateway {
  return {
    get configured() { return inner.configured; },
    async complete<T>(t: LlmTask<T>): Promise<LlmResult<T>> {
      const leaf = await leafOf(scope.brandId); if (!leaf) throw new LlmBudgetUnavailable('no anthropic budget account for this brand');
      const res = await reserve(pool, scope, { leafAccountId: leaf, idempotencyKey: newIdempotencyKey(), amountMinor: o.reserveMinor ?? 10, currency: 'USD' });
      if (res.status !== 'RESERVED') throw new LlmBudgetUnavailable(`LLM budget: ${res.status}${res.reason ? ':' + res.reason : ''}`);
      let r: LlmResult<T>;
      try { r = await inner.complete(t); } catch (e) { await release(pool, scope, res.reservationId!).catch(() => undefined); throw e; }
      const st = await settle(pool, scope, res.reservationId!, r.costMinor, `anthropic:${r.requestId ?? r.promptSha256}`);
      if (st.status !== 'SETTLED' && st.status !== 'OVERAGE') throw new LlmBudgetUnavailable(`LLM cost settlement ${st.status}${st.reason ? ': ' + st.reason : ''}`);
      return r;
    },
  };
}
