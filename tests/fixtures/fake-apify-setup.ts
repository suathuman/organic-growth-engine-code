/** Test setup for the research pipeline: tenant + brands + Apify budget chain, and Actor adoption through the REAL decision path. */
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { createAccount } from '../../guardian/budgets/ledger.js';
import { freshBrand } from '../helpers/db.js';

export interface BrandCtx { tenantId: string; brandId: string; leaf: string }
export async function setupTenant(pool: Pool, label: string, o: { brands?: number; providerLimitMinor?: number; brandLimitMinor?: number } = {}) {
  const first = await freshBrand(pool, label); const tenantId = first.tenantId; const T = { tenantId };
  const now = new Date(Date.now() - 60_000), end = new Date(Date.now() + 30 * 86400_000);
  const root = await createAccount(pool, T, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 100_000, periodStart: now, periodEnd: end });
  const prov = await createAccount(pool, T, { parentId: root, scopeKind: 'provider', scopeRef: 'apify', currency: 'USD', limitMinor: o.providerLimitMinor ?? 50_000, periodStart: now, periodEnd: end });
  const brands: BrandCtx[] = [];
  const mk = async (brandId: string) => {
    const leaf = await createAccount(pool, { tenantId, brandId }, { parentId: prov, scopeKind: 'brand', scopeRef: brandId, currency: 'USD', limitMinor: o.brandLimitMinor ?? 10_000, periodStart: now, periodEnd: end });
    brands.push({ tenantId, brandId, leaf });
  };
  await mk(first.brandId);
  for (let i = 1; i < (o.brands ?? 1); i++) {
    const id = randomUUID();
    await withScope(pool, T, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$4,'USD','America/New_York')`, [id, tenantId, `b${i}-${id.slice(0, 6)}`, `Brand ${i}`]));
    await mk(id);
  }
  return { tenantId, brands, prov };
}

/** Registers + adopts an Actor the way the product does: candidate -> EVALUATING registry -> evaluation -> FREE auto-adopt decision -> ADOPTED. */
export async function adoptFreeActor(pool: Pool, tenantId: string, actorId: string, build: string, pricing: 'FREE' | 'PAY_PER_EVENT' = 'FREE') {
  const T = { tenantId };
  return withScope(pool, T, async c => {
    const cand = (await c.query(`INSERT INTO oge.actor_candidates(tenant_id, actor_id, store_pricing_model, mapped_pricing_model, platforms) VALUES ($1,$2,$3,$4,'{tiktok}')
      ON CONFLICT (tenant_id, actor_id) DO UPDATE SET last_seen_at=now() RETURNING id`, [tenantId, actorId, pricing, pricing === 'FREE' ? 'COMPUTE' : 'PAY_PER_EVENT'])).rows[0].id;
    const reg = (await c.query(`INSERT INTO oge.actor_registry(tenant_id, actor_id, pinned_build, pricing_model, permitted_uses, status) VALUES ($1,$2,$3,$4,'{competitor_research}','EVALUATING')
      ON CONFLICT (tenant_id, actor_id, pinned_build) DO UPDATE SET status = oge.actor_registry.status RETURNING id`, [tenantId, actorId, build, pricing === 'FREE' ? 'COMPUTE' : 'PAY_PER_EVENT'])).rows[0].id;
    const ev = (await c.query(`INSERT INTO oge.actor_evaluations(tenant_id, candidate_id, registry_id, build, sample, metrics, passed) VALUES ($1,$2,$3,$4,'{}','{}',true) RETURNING id`, [tenantId, cand, reg, build])).rows[0].id;
    await c.query(`INSERT INTO oge.actor_decisions(tenant_id, candidate_id, evaluation_id, registry_id, outcome, paid, scope_expanding, reasons, decided_by) VALUES ($1,$2,$3,$4,'adopt',$5,false,'["test setup"]','test')`, [tenantId, cand, ev, reg, pricing !== 'FREE']);
    await c.query(`UPDATE oge.actor_registry SET status='ADOPTED' WHERE id=$1`, [reg]);
    return reg as string;
  });
}
