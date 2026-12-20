/** Experiments + lessons on real PG: balanced randomized assignment per stratum, frozen design, DB-measured fixed-age outcomes,
 *  lessons only from concluded experiments, expiry and rollback. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { activeLessons, assign, designExperiment, evaluateExperiment, linkPublication, monitorAndRollback, recordLesson, startExperiment } from '../../engines/learning/experiments.js';

let pool: Pool; let S: { tenantId: string; brandId: string };
beforeAll(async () => { pool = appPool(4); S = await freshBrand(pool, 'exp'); });
afterAll(async () => { await pool.end(); });
const D = { hypothesis: 'A texture-macro hook in the first second raises 48h views versus a wide establishing shot', variable: 'hook_family' as const, arms: ['wide', 'macro'], controlArm: 'wide', primaryMetric: 'views_48h' as const, minUnitsPerArm: 8, createdBy: 'learning-engine' };

async function publish(arm: string, unit: string, exp: string, views: number, account: string) {
  await withScope(pool, S, async c => {
    const man = (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,'{}',$4) RETURNING id`, [S.tenantId, S.brandId, crypto.randomBytes(32).toString('hex'), crypto.randomBytes(32).toString('hex')])).rows[0].id;
    const rid = `ig-${randomUUID().slice(0, 8)}`;
    const pub = (await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, remote_id, verified_at) VALUES ($1,$2,$3,'PUBLIC_VERIFIED',$4, now() - interval '60 hours') RETURNING id`, [S.tenantId, S.brandId, man, rid])).rows[0].id;
    await linkPublication(pool, S, exp, unit, pub);
    void arm; void account;
    return rid;
  }).then(rid => withScope(pool, { tenantId: S.tenantId }, c => c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value) VALUES
      ($1,'instagram',$2, now() - interval '13 hours','views','ig:views',$3), ($1,'instagram',$2, now(),'views','ig:views',$4)`, [S.tenantId, rid, views, views * 50])));
}

describe('experiments', () => {
  it('randomized assignment is balanced per stratum, idempotent, and the design is frozen once running', async () => {
    const e = await designExperiment(pool, S, D); await startExperiment(pool, S, e);
    const per: Record<string, Record<string, number>> = {};
    for (let i = 0; i < 40; i++) { const st = { platform: 'instagram', account: i % 2 ? 'a' : 'b' }; const arm = await assign(pool, S, e, `u${i}`, st); (per[st.account] ??= {})[arm] = (per[st.account]![arm] ?? 0) + 1; }
    expect(per).toEqual({ a: { wide: 10, macro: 10 }, b: { wide: 10, macro: 10 } });
    expect(await assign(pool, S, e, 'u3', { platform: 'instagram', account: 'a' })).toBe(await assign(pool, S, e, 'u3', { platform: 'instagram', account: 'a' }));
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.experiments SET arms='["wide","macro","x"]' WHERE id=$1`, [e]))).rejects.toThrow(/frozen/);
  });
  it('measured outcomes → concluded decision → established lesson; uses the 48 h snapshot, not the latest', async () => {
    const e = await designExperiment(pool, S, D); await startExperiment(pool, S, e);
    for (let i = 0; i < 24; i++) { const acct = i % 2 ? 'a' : 'b'; const arm = await assign(pool, S, e, `p${i}`, { platform: 'instagram', account: acct });
      await publish(arm, `p${i}`, e, Math.round((arm === 'macro' ? 2.2 : 1) * (acct === 'a' ? 3000 : 900) * (0.85 + (i % 5) * 0.075)), acct); }
    await expect(recordLesson(pool, S, { statement: 'Macro texture hooks beat wide shots for this brand on Instagram', status: 'established', experimentId: e, validDays: 90 })).rejects.toThrow(/concluded/);
    const [a] = await evaluateExperiment(pool, S, e, { conclude: true });
    expect(a!.decision).toBe('treatment_better'); expect(a!.relative!).toBeGreaterThan(0.8); expect(a!.relative!).toBeLessThan(1.8);   // ≈ +120 %, from 48h values (latest are 50× larger)
    expect(a!.causal).toBe(true);
    const l = await recordLesson(pool, S, { statement: 'Macro texture hooks beat wide shots for this brand on Instagram', status: 'established', experimentId: e, effect: a, validDays: 90 });
    expect((await activeLessons(pool, S)).map(x => x.id)).toContain(l);
    expect(await monitorAndRollback(pool, S, e, [100, 120, 90, 80, 110], [1000, 1100, 900, 950, 1050])).toBe('rolled_back');
    expect((await activeLessons(pool, S)).map(x => x.id)).not.toContain(l);
  });
  it('no detectable difference cannot establish a lesson; mere accumulation stays a hypothesis; lessons expire', async () => {
    const e = await designExperiment(pool, S, { ...D, minUnitsPerArm: 5 }); await startExperiment(pool, S, e);
    for (let i = 0; i < 12; i++) { const arm = await assign(pool, S, e, `n${i}`, { platform: 'instagram', account: 'a' }); await publish(arm, `n${i}`, e, 1000 + (i % 4) * 300, 'a'); }
    const [a] = await evaluateExperiment(pool, S, e, { conclude: true }); expect(a!.decision).toBe('no_detectable_difference');
    await expect(recordLesson(pool, S, { statement: 'Hook family has an effect on views for this brand', status: 'established', experimentId: e, validDays: 30 })).rejects.toThrow(/no detectable difference/);
    await expect(withScope(pool, S, c => c.query(`INSERT INTO oge.lessons(tenant_id, brand_id, statement, status, valid_until) VALUES ($1,$2,'Viral posts usually have fast cuts in the first second','established', now()+interval '1 day')`, [S.tenantId, S.brandId]))).rejects.toThrow(/concluded experiment|check constraint/);   // trigger (or CHECK) refuses a lesson without experiment
    const h = await recordLesson(pool, S, { statement: 'Observed: top outliers use a product close-up in the first second', status: 'hypothesis', validDays: 1 });
    await withScope(pool, S, c => c.query(`UPDATE oge.lessons SET valid_until = now() - interval '1 minute' WHERE id=$1`, [h]));
    expect((await activeLessons(pool, S)).map(x => x.id)).not.toContain(h);
  });
  it('a brief cannot cite an experiment that does not exist for this brand (simulation gap 6, 0026)', async () => {
    const other = await freshBrand(pool, 'exp-other');
    const foreign = await designExperiment(pool, other, D);
    const prod = (await withScope(pool, S, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state) VALUES ($1,$2,$3,'P','apparel',1,1000,'USD','IN_STOCK','READY') RETURNING id`, [S.tenantId, S.brandId, `SKU-${randomUUID().slice(0, 6)}`]))).rows[0].id;
    const ins = (ref: string) => withScope(pool, S, c => c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, status, created_by)
      VALUES ($1,$2,$3,'Macro hooks outperform wide shots for this audience in the first second',$4,'US streetwear buyers 18-30','hero product of the brand','{US}','texture macro in first second','single reveal, no cuts','product page visit','{instagram}','draft','test')`, [S.tenantId, S.brandId, prod, JSON.stringify([{ kind: 'experiment', ref }])]));
    await expect(ins(randomUUID())).rejects.toThrow(/experiment .* not found/);
    await expect(ins(foreign)).rejects.toThrow(/experiment .* not found/);                    // another brand's experiment
    const own = await designExperiment(pool, S, D); await expect(ins(own)).resolves.toBeDefined();
  });
});

