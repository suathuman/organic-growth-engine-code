/**
 * H4 remainder (0037, ADR-026): forged-chain tests. The app role (what a compromised worker holds) must not be able to
 *  - plan generation without an APPROVED brief of the same brand, or re-bind a job to another brief afterwards;
 *  - launder disclosure through an edit (non-synthetic edit of synthetic sources) or attach sources to a non-edit;
 *  - rewrite or delete lineage.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { approvedBrief } from '../helpers/chain.js';
import { planGeneration } from '../../engines/production/generation.js';

let pool: Pool; let S: { tenantId: string; brandId: string }; let other = '';
beforeAll(async () => {
  pool = appPool(4); S = await freshBrand(pool, 'chain');
  other = randomUUID();
  await withScope(pool, { tenantId: S.tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'Other','USD','America/New_York')`, [other, S.tenantId, `o-${other.slice(0, 8)}`]));
});
afterAll(async () => { await pool.end(); });

const draftBrief = async (brandId = S.brandId) => withScope(pool, { ...S, brandId }, async c => {
  const prod = (await c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state) VALUES ($1,$2,$3,'P','apparel',1,100,'USD','IN_STOCK','READY') RETURNING id`, [S.tenantId, brandId, `D-${randomUUID().slice(0, 8)}`])).rows[0].id;
  return (await c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
    VALUES ($1,$2,$3,'A texture close-up in the first second lifts the 3s hold rate for this audience','[{"kind":"corpus_record","ref":"ai-moda#779"}]','US streetwear buyers 18-30','hero product','{US}','texture macro first','single reveal','product page visit','{instagram}','t') RETURNING id`, [S.tenantId, brandId, prod])).rows[0].id as string;
});
const insertJob = (briefId: string | null) => withScope(pool, S, c => c.query(`INSERT INTO oge.generation_jobs(tenant_id, brand_id, provider, model, kind, request, request_sha256, idempotency_key, estimated_minor, currency, status, creative_brief_id)
  VALUES ($1,$2,'fakegen','m','image','{}',$3,$4,1,'USD','PLANNED',$5) RETURNING id`, [S.tenantId, S.brandId, '0'.repeat(64), crypto.randomBytes(32).toString('hex'), briefId]));
const asset = (sha: string, origin: string, synthetic: boolean) => withScope(pool, S, c => c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,10,'video/mp4','k',$4,$5)`, [S.tenantId, S.brandId, sha, origin, synthetic]));
const edge = (d: string, s: string) => withScope(pool, S, c => c.query(`INSERT INTO oge.asset_lineage(tenant_id, brand_id, derived_sha256, source_sha256) VALUES ($1,$2,$3,$4)`, [S.tenantId, S.brandId, d, s]));
const sha = () => crypto.randomBytes(32).toString('hex');

describe('H4 brief gate on generation jobs', () => {
  it('no brief, a DRAFT brief, or another brand\'s approved brief → refused by the DB', async () => {
    await expect(insertJob(null)).rejects.toThrow(/approved creative brief/);
    await expect(insertJob(await draftBrief())).rejects.toThrow(/approved creative brief/);
    await expect(insertJob(await approvedBrief(pool, { tenantId: S.tenantId, brandId: other }))).rejects.toThrow(/approved creative brief|row-level|violates/);
  });
  it('an approved brief of the brand opens the gate; the binding is immutable afterwards', async () => {
    const j = (await insertJob(await approvedBrief(pool, S))).rows[0].id;
    const b2 = await approvedBrief(pool, S);
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.generation_jobs SET creative_brief_id=$2 WHERE id=$1`, [j, b2]))).rejects.toThrow(/immutable/);
  });
  it('planGeneration refuses a draft brief BEFORE reserving budget (no job row, no reservation)', async () => {
    const d = await draftBrief();
    const ad = { capabilities: async () => { throw new Error('must not be reached'); } } as never;
    const r = await planGeneration(pool, S, { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 }, request: { kind: 'image', prompt: 'x', aspectRatio: '9:16' } as never, leafAccountId: randomUUID(), briefId: d });
    expect(r.status).toBe('NO_BRIEF');
    expect((await withScope(pool, S, c => c.query(`SELECT count(*)::int n FROM oge.generation_jobs WHERE creative_brief_id=$1`, [d]))).rows[0].n).toBe(0);
  });
});

describe('H4 asset lineage', () => {
  it('a non-synthetic edit of synthetic material cannot record its source (disclosure is not laundered)', async () => {
    const src = sha(), out = sha(); await asset(src, 'ai_generated', true); await asset(out, 'edited', false);
    await expect(edge(out, src)).rejects.toThrow(/must itself be registered synthetic/);
  });
  it('only an edited asset has sources; self-edges are refused', async () => {
    const a = sha(), b = sha(); await asset(a, 'ai_generated', true); await asset(b, 'owned_footage', false);
    await expect(edge(a, b)).rejects.toThrow(/only an edited asset/);
    const e = sha(); await asset(e, 'edited', true); await expect(edge(e, e)).rejects.toThrow(/check constraint|violates/);
  });
  it('lineage is append-only for the app role (no UPDATE, no DELETE)', async () => {
    const src = sha(), out = sha(); await asset(src, 'ai_generated', true); await asset(out, 'edited', true); await edge(out, src);
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.asset_lineage SET source_sha256=$2 WHERE derived_sha256=$1`, [out, sha()]))).rejects.toThrow(/permission denied/);
    await expect(withScope(pool, S, c => c.query(`DELETE FROM oge.asset_lineage WHERE derived_sha256=$1`, [out]))).rejects.toThrow(/permission denied/);
  });
});
