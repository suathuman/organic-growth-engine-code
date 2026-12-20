/**
 * Spike / focused e2e: one brand, the REAL publish path through the Runner (publishHandler + reconcile_publications) on IG + YouTube fakes.
 * Verifies the per-account routing adapter, remote-id uniqueness across brands, synthetic-label readback, and exactly-once on the fakes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { put } from '../../infrastructure/storage/cas.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { Runner } from '../../apps/worker/runner.js';
import { ADAPTERS, publishHandler, builtinHandlers } from '../../apps/worker/handlers.js';
import { activateAccount, closeWorld, createWorld, registerAssetWithEvidence, releasePublication, routers, subjectOf, until, SIM_PLATFORMS, type World } from '../fixtures/sim-world.js';

let pool: Pool; let w: World; const op = operatorPool(2); const KEY = crypto.randomBytes(32);
beforeAll(async () => { pool = appPool(10); w = await createWorld(pool, { label: 'spike', brandCount: 2 }); });
afterAll(async () => { for (const k of Object.keys(ADAPTERS)) delete ADAPTERS[k]; if (w) await closeWorld(w); await op.end(); await pool.end(); });

describe('publish path through the Runner (2 brands, IG + YouTube)', () => {
  it('both platforms reach PUBLIC_VERIFIED exactly once per brand; remote ids are unique; labels read back', async () => {
    const R = routers(w); Object.assign(ADAPTERS, { meta: R.meta, google: R.google });
    const pubs: { b: number; platform: string; id: string; jobId?: string }[] = [];
    for (const b of w.brands) {
      for (const pl of SIM_PLATFORMS) await activateAccount(pool, b, pl, subjectOf(b.profile, pl));
      const bytes = crypto.randomBytes(4096); const st = put(b.scope.tenantId, b.scope.brandId, bytes, w.casRoot);
      const asset = await registerAssetWithEvidence(pool, b, st.sha256, st.byteSize, true);
      const briefId = await withScope(pool, b.scope, c => c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
        VALUES ($1,$2,$3,$4,'[{"kind":"corpus_record","ref":"ai-moda#779"}]','sim audience','sim relevance',$5,'hook strategy','retention strategy','conversion objective','{instagram,youtube}','sim') RETURNING id`, [b.scope.tenantId, b.scope.brandId, b.productId, `spike hypothesis for ${b.profile.name} ${Math.random()}`, [b.profile.market]]).then(r => r.rows[0].id as string));
      await humanApproveBrief(op, w.tenant, briefId, 'operator');
      for (const pl of SIM_PLATFORMS) {
        const r = await releasePublication(pool, b, pl, { asset, caption: `${b.profile.name} ${pl} spike ${crypto.randomUUID()}`, briefId });
        const e = await enqueue(pool, b.scope, { kind: 'publish', operation: 'publish_short_video', logicalId: r.logicalEffectKey, revision: 1, payload: { publicationId: r.publicationId, manifestId: r.manifestId, approvalId: r.approvalId }, autonomyClass: 'A2' });
        pubs.push({ b: b.idx, platform: pl, id: r.publicationId, jobId: e.job.id });
      }
    }
    const runner = new Runner(pool, { tenantId: w.tenantId, workerId: 'spike', concurrency: 4, perBrandInFlight: 2, pollMs: 100, leaseMs: 60_000,
      handlers: { ...builtinHandlers(), publish: publishHandler({ signingKey: () => KEY, adapters: { meta: R.meta, google: R.google }, casRoot: w.casRoot }) },
      schedules: [{ name: 'recon-fast', everyMs: 1000, kind: 'reconcile_publications', operation: 'reconcile' }] });
    const run = runner.run();
    const states = async () => (await withScope(pool, w.tenant, c => c.query(`SELECT state, count(*)::int n FROM oge.publications GROUP BY state`))).rows;
    await until(async () => (await states()).every(r => r.state === 'PUBLIC_VERIFIED'), 60_000, states);
    runner.stop(); await run;
    const rows = (await withScope(pool, w.tenant, c => c.query(`SELECT p.brand_id, p.remote_id, pm.canonical::jsonb->>'platform' AS platform, p.observed_labels FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id`))).rows;
    expect(rows).toHaveLength(4); expect(new Set(rows.map(r => r.remote_id)).size).toBe(4);
    for (const r of rows) expect(r.observed_labels).toMatchObject({ own_brand: true, synthetic: true });
    for (const b of w.brands) { expect(b.ig.medias.size).toBe(1); expect(b.yt.videos.size).toBe(1); }
  }, 120_000);
});
