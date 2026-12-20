/**
 * H4 / 0037 test helpers that build a REAL provenance chain through the production roles — never a bypass:
 *  - approvedBrief: product + draft brief written by the app role, approved through humanApproveBrief on the operator role (brief_guard allows only that);
 *  - proveGeneration: a generation job for an approved brief (app role: PLANNED → SUBMITTING → SUBMITTED with a remote id), then
 *    SUCCEEDED with the asset's sha256 as output by the Guardian role (0036: the only role that may record success).
 */
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { operatorPool } from './db.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { sharedGuardianPool } from './signers.js';

type BrandScope = { tenantId: string; brandId: string };

export async function approvedBrief(pool: Pool, s: BrandScope): Promise<string> {
  const id = await withScope(pool, s, async c => {
    const prod = (await c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state)
      VALUES ($1,$2,$3,'Chain product','apparel',1,4900,'USD','IN_STOCK','READY') RETURNING id`, [s.tenantId, s.brandId, `CHAIN-${randomUUID().slice(0, 8)}`])).rows[0].id;
    return (await c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, status, created_by)
      VALUES ($1,$2,$3,'A texture close-up in the first second lifts the 3s hold rate for this audience','[{"kind":"corpus_record","ref":"ai-moda#779"}]','US streetwear buyers 18-30','hero product','{US}','texture macro first','single reveal','product page visit','{instagram}','draft','test') RETURNING id`,
      [s.tenantId, s.brandId, prod])).rows[0].id as string;
  });
  const op = operatorPool(1); try { await humanApproveBrief(op, { tenantId: s.tenantId }, id, 'operator'); } finally { await op.end(); }   // the production approval act
  return id;
}

/** Records a Guardian-completed generation job whose output is `sha256` (the asset must be / will be registered ai_generated). */
export async function proveGeneration(pool: Pool, s: BrandScope, sha256: string, byteSize: number, briefId?: string): Promise<string> {
  const brief = briefId ?? await approvedBrief(pool, s);
  const jobId = await withScope(pool, s, async c => {
    const idem = randomUUID().replace(/-/g, '').padEnd(64, '0');
    const j = (await c.query(`INSERT INTO oge.generation_jobs(tenant_id, brand_id, provider, model, kind, request, request_sha256, idempotency_key, estimated_minor, currency, status, creative_brief_id)
      VALUES ($1,$2,'fakegen','m1','image','{}',$3,$4,1,'USD','PLANNED',$5) RETURNING id`, [s.tenantId, s.brandId, '0'.repeat(64), idem, brief])).rows[0].id as string;
    await c.query(`UPDATE oge.generation_jobs SET status='SUBMITTING' WHERE id=$1`, [j]);
    await c.query(`UPDATE oge.generation_jobs SET status='SUBMITTED', remote_id=$2, submitted_at=now() WHERE id=$1`, [j, `chain-${randomUUID()}`]);
    return j;
  });
  await withScope(sharedGuardianPool(), s, c => c.query(`UPDATE oge.generation_jobs SET status='SUCCEEDED', outputs=$2, actual_minor=1, finished_at=now() WHERE id=$1`,
    [jobId, JSON.stringify([{ sha256, byteSize, mime: 'video/mp4' }])]));
  // a brief this helper opened only for the proof is done once its content exists (approved → produced): it must not count as an
  // OPEN brief for the planner (open_brief_cap) — that would change the behaviour the calling test measures
  if (!briefId) await withScope(pool, s, c => c.query(`UPDATE oge.creative_briefs SET status='produced' WHERE id=$1`, [brief]));
  return jobId;
}
