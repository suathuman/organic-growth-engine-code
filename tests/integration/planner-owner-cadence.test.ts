/** O7 owner cadence, DB side: the latest `brand.owner_overrides` audit row is read by the planner (source + date kept), per-platform daily counts
 *  come from the database, and an invalid override document is ignored (defaults apply). Runs against oge_test only. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { makeWorld } from '../fixtures/fake-community-world.js';
import { readBrandInputs } from '../../engines/planning/next-cycle.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });
const DOC = { schema: 'oge.owner_overrides.v1', brandSlug: 'world', source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', cadence: { fromAccountAgeDay: 4, postsPerPlatformPerDay: 4 } };

describe('owner cadence from the database', () => {
  it('reads the latest override row and per-platform 24 h counts', async () => {
    const w = await makeWorld(app, op, { label: 'oc', platforms: ['instagram', 'tiktok'] });
    expect((await readBrandInputs(app, w.tenantId, w.brandId, new Date())).ownerCadence).toBeNull();
    const audit = (d: unknown) => withScope(app, w.scope, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2::uuid,'operator:test','brand.owner_overrides','brand',$2::text,$3::jsonb)`, [w.tenantId, w.brandId, JSON.stringify(d)]));
    await audit(DOC);
    const inv = await withScope(app, w.scope, async c => (await c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, cutoff_at) VALUES ($1,$2,'tiktok',$3,now()) RETURNING id::text`, [w.tenantId, w.brandId, `tt-${randomUUID().slice(0, 8)}`])).rows[0].id as string);
    await withScope(app, w.scope, async c => { for (let k = 0; k < 2; k++) await c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
      VALUES ($1,$2,$3,$4,$5::jsonb,'seed audience','seed relevance','{US}','seed hook strategy','seed retention','seed objective','{tiktok}','oc-seed')`, [w.tenantId, w.brandId, w.products[0]!.id, `Seeded tiktok brief ${k} for the per-platform counter`, JSON.stringify([{ kind: 'research_inventory', ref: inv }])]); });
    const i = await readBrandInputs(app, w.tenantId, w.brandId, new Date());
    expect(i.ownerCadence).toEqual({ fromAccountAgeDay: 4, postsPerPlatformPerDay: 4, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02' });
    expect(Object.fromEntries(i.platforms.map(p => [p.platform, p.today]))).toEqual({ instagram: 0, tiktok: 2 });
    const { enqueue } = await import('../../engines/orchestrator/tasks.js');
    const jb = await enqueue(app, w.scope, { kind: 'brief_draft', operation: 'planner.brief', logicalId: `planner:brief:${w.brandId}:x:tiktok:0`, revision: 1, payload: { platform: 'tiktok' }, autonomyClass: 'A1' });
    await withScope(app, w.scope, c => c.query(`UPDATE oge.jobs SET state='FAILED_TERMINAL' WHERE id=$1`, [jb.job.id]));          // a terminally failed draft still advances the slot index
    expect((await readBrandInputs(app, w.tenantId, w.brandId, new Date())).platforms.find(p => p.platform === 'tiktok')).toMatchObject({ today: 2, slotBase: 1 });
    await audit({ ...DOC, cadence: { fromAccountAgeDay: 4, postsPerPlatformPerDay: 99 } });          // invalid → ignored, defaults apply
    expect((await readBrandInputs(app, w.tenantId, w.brandId, new Date())).ownerCadence).toBeNull();
  });
});

describe('recordOwnerOverrides (operator act)', () => {
  it('dry run writes nothing; apply writes once (idempotent); the planner then sees it', async () => {
    const { recordOwnerOverrides } = await import('../../apps/operator/owner-overrides.js');
    const w = await makeWorld(app, op, { label: 'oc2', platforms: ['instagram'] });
    const slug = (await withScope(app, { tenantId: w.tenantId }, c => c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [w.brandId]))).rows[0].slug as string;
    const doc = { ...DOC, brandSlug: slug };
    expect(await recordOwnerOverrides(op, w.tenantId, doc, { dryRun: true, actor: 'operator:test' })).toMatchObject({ written: false, reason: 'dry_run' });
    expect((await readBrandInputs(app, w.tenantId, w.brandId, new Date())).ownerCadence).toBeNull();
    expect(await recordOwnerOverrides(op, w.tenantId, doc, { dryRun: false, actor: 'operator:test' })).toMatchObject({ written: true });
    expect(await recordOwnerOverrides(op, w.tenantId, doc, { dryRun: false, actor: 'operator:test' })).toMatchObject({ written: false, reason: 'identical_to_latest' });
    expect((await readBrandInputs(app, w.tenantId, w.brandId, new Date())).ownerCadence?.source).toBe('owner chat 2026-12-02');
    await expect(recordOwnerOverrides(op, w.tenantId, { ...doc, decidedAt: 'yesterday' }, { dryRun: true, actor: 'operator:test' })).rejects.toThrow();
  });
});
