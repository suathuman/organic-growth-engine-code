/** Acceptance G3 regression: a draft citing a superseded/expired research insight is retired (not deleted) so planning continues;
 *  drafts citing an ACTIVE insight are left alone. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { retireStaleDrafts } from '../../engines/planning/next-cycle.js';

let pool: Pool; let S: { tenantId: string; brandId: string };
beforeAll(async () => { pool = appPool(3); S = await freshBrand(pool, 'g3'); });
afterAll(async () => { await pool.end(); });
const insight = (status: 'active' | 'superseded') => withScope(pool, S, async c => {
  const inv = (await c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, cutoff_at) VALUES ($1,$2,'tiktok',$3,now()) RETURNING id::text`, [S.tenantId, S.brandId, `g3-${randomUUID().slice(0, 8)}`])).rows[0].id;
  const id = (await c.query(`INSERT INTO oge.research_insights(tenant_id, brand_id, pattern_key, category, pattern, evidence_refs, confidence, expires_at) VALUES ($1,$2,$3,'outlier_mechanism','Outliers reveal the effect with a flash in the first second',$4,0.6, now()+interval '30 days') RETURNING id`,
    [S.tenantId, S.brandId, `k-${randomUUID().slice(0, 6)}`, JSON.stringify([{ kind: 'research_inventory', ref: inv }])])).rows[0].id as string;
  return id;
});
const draft = (insightId: string) => withScope(pool, S, async c => {
  const prod = (await c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state) VALUES ($1,$2,$3,'P','apparel',1,1000,'USD','IN_STOCK','READY') RETURNING id`, [S.tenantId, S.brandId, `S-${randomUUID().slice(0, 6)}`])).rows[0].id;
  return (await c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, status, created_by)
    VALUES ($1,$2,$3,'A flash reveal in the first second raises hold rate for night commuters',$4,'US urban cyclists 20-35','hero product of the brand','{US}','flash at 0.3 s','reveal then demo','product page visit','{instagram}','draft','llm:brief_draft') RETURNING id`, [S.tenantId, S.brandId, prod, JSON.stringify([{ kind: 'research_insight', ref: insightId }])])).rows[0].id as string;
});
describe('planner: stale-insight drafts', () => {
  it('retires drafts whose insight was superseded; keeps drafts on active insights; nothing deleted', async () => {
    const live = await insight('active'), old = await insight('active');
    const keep = await draft(live), stale = await draft(old);
    await withScope(pool, S, c => c.query(`UPDATE oge.research_insights SET status='superseded' WHERE id=$1`, [old]));   // research moved on
    expect(await retireStaleDrafts(pool, S.tenantId, S.brandId, new Date())).toEqual([stale]);
    const st = (await withScope(pool, S, c => c.query(`SELECT id, status FROM oge.creative_briefs WHERE id = ANY($1)`, [[keep, stale]]))).rows;
    expect(Object.fromEntries(st.map(r => [r.id, r.status]))).toEqual({ [keep]: 'draft', [stale]: 'retired' });
    expect(await retireStaleDrafts(pool, S.tenantId, S.brandId, new Date())).toEqual([]);   // idempotent
  });
});
