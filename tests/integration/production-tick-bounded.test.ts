/**
 * Acceptance G9: `production_tick` must not re-scan every approved brief of the last 30 days on each tick.
 * Load test at 100 and 1 000 briefs through a counting pool wrapper: the number of queries per tick is independent of the number of briefs,
 * wall time is bounded, every pending brief is still reached (cursor), a small brand is not starved by a huge one, settled briefs leave the work list.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { makeWorld, type World } from '../fixtures/fake-community-world.js';
import { seedPublication } from '../fixtures/seed-publication.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { productionHandlers } from '../../apps/worker/production-handlers.js';
import type { Lease } from '../../engines/orchestrator/tasks.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(12); op = operatorPool(6); });
afterAll(async () => { await app.end(); await op.end(); });

/** A Pool whose checked-out clients count every query (tick correctness is unaffected: it only counts). */
function counting(pool: Pool) { const st = { q: 0 }; const wrapped = { connect: async () => { const c = await pool.connect(); return new Proxy(c, { get(t, k, r) { if (k === 'query') return (...a: unknown[]) => { st.q++; return (t.query as (...x: unknown[]) => unknown)(...a); }; const v = Reflect.get(t, k, r); return typeof v === 'function' ? v.bind(t) : v; } }); } } as unknown as Pool; return { pool: wrapped, st }; }

async function brands(n: number): Promise<World[]> {
  const first = await makeWorld(app, op, { label: 'tick', platforms: ['instagram'] }); const ws = [first];
  for (let i = 1; i < n; i++) ws.push(await makeWorld(app, op, { label: 'tick', platforms: ['instagram'], tenant: { tenantId: first.tenantId } }));
  for (const w of ws) await withScope(op, { tenantId: w.tenantId }, c => c.query(`UPDATE oge.brands SET status='ACTIVE' WHERE id=$1`, [w.brandId]));
  return ws;
}
async function seedBriefs(w: World, n: number, status: 'approved' | 'draft' = 'approved'): Promise<string[]> {
  const inv = await withScope(app, w.scope, async c => (await c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, cutoff_at) VALUES ($1,$2,'tiktok',$3,now()) RETURNING id::text`, [w.tenantId, w.brandId, `tt-${randomUUID().slice(0, 8)}`])).rows[0].id as string);
  const ids: string[] = [];
  await withScope(app, w.scope, async c => { for (let i = 0; i < n; i++) ids.push((await c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
    VALUES ($1,$2,$3,$4,$5::jsonb,'seed audience','seed relevance','{US}','seed hook strategy','seed retention','seed objective','{instagram}','tick-seed') RETURNING id`, [w.tenantId, w.brandId, w.products[0]!.id, `Seeded brief ${i} for the bounded production tick load test`, JSON.stringify([{ kind: 'research_inventory', ref: inv }])])).rows[0].id as string); });
  if (status === 'approved') for (let i = 0; i < ids.length; i += 10) await Promise.all(ids.slice(i, i + 10).map(id => humanApproveBrief(op, { tenantId: w.tenantId }, id, 'operator')));
  return ids;
}
const tickHandler = (tick: { perBrand: number; max: number }) => productionHandlers({ genLeaf: async () => null, tick }).handlers.production_tick!;
const run = async (h: ReturnType<typeof tickHandler>, pool: Pool, tenantId: string) => {
  const lease = { jobId: randomUUID(), tenantId, brandId: null, campaignId: null, token: '1', workerId: 't', attempt: 1, kind: 'production_tick', payload: {} } as Lease;
  const t = Date.now(); const r = await h({ pool, lease, scope: { tenantId }, signal: new AbortController().signal }); expect(r.ok).toBe(true);
  return { ms: Date.now() - t, result: (r as { result: Record<string, number> }).result };
};
const jobsOf = (w: World, kind: string) => withScope(app, { tenantId: w.tenantId }, c => c.query(`SELECT count(DISTINCT payload->>'briefId')::int n FROM oge.jobs WHERE kind=$1 AND brand_id=$2`, [kind, w.brandId])).then(r => r.rows[0].n as number);

describe('G9 production_tick is bounded', () => {
  it('queries per tick do not grow with the number of briefs (100 vs 1 000), time is bounded, and the cursor still reaches every brief', async () => {
    const h = tickHandler({ perBrand: 8, max: 30 });
    const small = await brands(5); for (const w of small) await seedBriefs(w, 20);                         // 100 briefs
    const cs = counting(app); const r100 = await run(h, cs.pool, small[0]!.tenantId);
    const big = await brands(5); for (const w of big) await seedBriefs(w, 200);                            // 1 000 briefs
    const cb = counting(app); const r1000 = await run(h, cb.pool, big[0]!.tenantId);
    expect(r100.result.examined).toBe(30); expect(r1000.result.examined).toBe(30);
    expect(cb.st.q).toBeLessThanOrEqual(cs.st.q + 6);            // same bound at 10x the briefs (only fixed per-tick overhead may differ)
    expect(cb.st.q).toBeLessThan(30 * 14 + 20);                  // ≤ ~14 queries per examined brief + the list queries
    expect(r1000.ms).toBeLessThan(5000);
    // correctness: ⌈1000/30⌉ = 34 ticks reach every brief (each pending brief got its prompt_compile job exactly once)
    for (let i = 0; i < 40; i++) await run(h, app, big[0]!.tenantId);
    for (const w of big) expect(await jobsOf(w, 'prompt_compile')).toBe(200);
  }, 300_000);

  it('fairness: a brand with 10 briefs is served in the first tick although another brand has 400 older ones', async () => {
    const [huge, small] = await brands(2) as [World, World];
    await seedBriefs(huge, 400); await seedBriefs(small, 10);
    const h = tickHandler({ perBrand: 12, max: 24 }); const r = await run(h, app, huge.tenantId);
    expect(r.result.examined).toBe(22);                          // 12 from the huge brand + all 10 of the small one, interleaved
    expect(await jobsOf(small, 'prompt_compile')).toBe(10);
    expect(await jobsOf(huge, 'prompt_compile')).toBe(12);
  }, 120_000);

  it('a settled brief (every passing asset released on every active account) leaves the work list; drafts and retired briefs never enter it', async () => {
    const [w] = await brands(1) as [World]; const [released, pending] = await seedBriefs(w, 2) as [string, string]; const [draft] = await seedBriefs(w, 1, 'draft') as [string];
    const sha = 'a'.repeat(64);
    await withScope(app, w.scope, async c => {
      const rec = (stage: string, detail: unknown, id: string) => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'worker',$3,'creative_brief',$4,$5)`, [w.tenantId, w.brandId, `production.${stage}`, id, JSON.stringify(detail)]);
      await rec('prompt_compiled', {}, released); await rec('generation_planned', {}, released); await rec('edit_assembled', { assetSha256: sha, genJobId: 'g', qc: { pass: true } }, released);
    });
    await seedPublication(app, { scope: w.scope, account: w.accounts.instagram!, productId: w.products[0]!.id, remoteId: null, state: 'LOCAL_SCHEDULED', briefId: released, assetSha: sha });
    const h = tickHandler({ perBrand: 10, max: 10 });
    const r1 = await run(h, app, w.tenantId); expect(r1.result.examined).toBe(2); expect(r1.result.settled).toBe(1);
    const r2 = await run(h, app, w.tenantId); expect(r2.result.examined).toBe(1);                         // only the pending brief is still examined
    const cur = (id: string) => withScope(app, w.scope, c => c.query(`SELECT settled, settled_reason FROM oge.production_cursor WHERE brief_id=$1`, [id])).then(r => r.rows[0]);
    expect(await cur(released)).toEqual({ settled: true, settled_reason: 'released' }); expect(await cur(pending)).toMatchObject({ settled: false });
    expect(await cur(draft)).toBeUndefined();
    await withScope(app, w.scope, c => c.query(`UPDATE oge.creative_briefs SET status='retired' WHERE id=$1`, [pending]));
    expect(await cur(pending)).toEqual({ settled: true, settled_reason: 'status' });
  }, 120_000);
});
