/**
 * Worker runtime under five-brand concurrent load on real PG (capabilities 20/21): two runners in parallel, one very busy brand,
 * abandoned leases from a "crashed" worker. Oracle: each job succeeds exactly once; every side effect stays in its job's brand;
 * small brands finish before the busy brand (fairness); abandoned work is recovered and completed; recurring jobs never double.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { claim, enqueue } from '../../engines/orchestrator/tasks.js';
import { Runner, type Handler } from '../../apps/worker/runner.js';

let pool: Pool; let tenantId = ''; const brands: string[] = [];
beforeAll(async () => {
  pool = appPool(16);
  const s = await freshBrand(pool, 'five'); tenantId = s.tenantId; brands.push(s.brandId);
  for (let i = 1; i < 5; i++) { const id = randomUUID(); brands.push(id);
    await withScope(pool, { tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$4,'USD','America/New_York')`, [id, tenantId, `b${i}-${id.slice(0, 6)}`, `Brand ${i}`])); }
});
afterAll(async () => { await pool.end(); });

const work: Handler = async ({ pool: p, lease }) => {
  await new Promise(r => setTimeout(r, 15));
  await withScope(p, { tenantId: lease.tenantId, brandId: lease.brandId }, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'runner-test','work.done','job',$3,'{}')`, [lease.tenantId, lease.brandId, lease.jobId]));
  return { ok: true };
};
const until = async (cond: () => Promise<boolean>, ms = 90_000) => { const t = Date.now(); while (!(await cond())) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 200)); } };

describe('worker runtime: five brands, two runners', () => {
  it('exactly-once, brand-isolated effects, fairness under a busy brand, abandoned-lease recovery, idempotent schedules', async () => {
    const busy = brands[0]!; const ids: Record<string, string> = {};
    for (const [bi, b] of brands.entries()) for (let i = 0; i < (bi === 0 ? 120 : 12); i++) {
      const r = await enqueue(pool, { tenantId, brandId: b }, { kind: 'work', operation: 'work', logicalId: `${b}-${i}`, revision: 1, payload: {}, autonomyClass: 'A0' }); ids[r.job.id] = b;
    }
    // a crashed worker: claims 3 jobs and never finishes them (lease 1.5 s)
    for (let i = 0; i < 3; i++) await claim(pool, { tenantId, brandId: brands[2] }, 'crashed-worker', 1500, ['work']);
    const mk = (w: string) => new Runner(pool, { tenantId, workerId: w, handlers: { work }, concurrency: 4, perBrandInFlight: 2, leaseMs: 5000, pollMs: 100,
      schedules: [{ name: 'tick', everyMs: 3_600_000, kind: 'noop', operation: 'tick' }] });
    const H = 3_600_000; const t0 = Date.now();
    const r1 = mk('w1'), r2 = mk('w2'); const done = Promise.all([r1.run(), r2.run()]);
    await until(async () => (await withScope(pool, { tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='work' AND state <> 'SUCCEEDED'`))).rows[0].n === 0);
    r1.stop(); r2.stop(); await done; const t1 = Date.now();
    const rows = (await withScope(pool, { tenantId }, c => c.query(`SELECT a.object_id AS job, a.brand_id, a.at FROM oge.audit_events a WHERE a.action='work.done' ORDER BY a.at`))).rows;
    // exactly once
    expect(rows.length).toBe(Object.keys(ids).length); expect(new Set(rows.map(r => r.job)).size).toBe(rows.length);
    // brand isolation of effects
    for (const r of rows) expect(r.brand_id).toBe(ids[r.job]);
    // fairness: every small brand NOT affected by the crashed worker completes before the busy brand's last job. Brand 2 is
    // excluded on purpose: 3 of its jobs were held by the crashed worker until lease expiry (that is recovery latency, asserted below).
    const lastBusy = Math.max(...rows.filter(r => r.brand_id === busy).map(r => +r.at));
    for (const b of [brands[1]!, brands[3]!, brands[4]!]) expect(Math.max(...rows.filter(r => r.brand_id === b).map(r => +r.at))).toBeLessThan(lastBusy);
    // abandoned leases were recovered (attempts ≥ 2 on those jobs) and both runners did work
    const re = (await withScope(pool, { tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='work' AND attempts >= 2`))).rows[0].n;
    expect(re).toBeGreaterThanOrEqual(3); expect(r1.stats.succeeded).toBeGreaterThan(0); expect(r2.stats.succeeded).toBeGreaterThan(0);
    // recurring schedule enqueued once per period even with two runners. A run that crosses an hour boundary legitimately
    // spans two periods (seen at 2026-12-01T23:00Z), so the oracle is: exactly one job per period the run touched.
    const periods = Math.floor(t1 / H) - Math.floor(t0 / H) + 1;
    // (the boundary may also fall after the last schedule tick, so a period the run touched need not have a job: 1 ≤ n ≤ periods;
    // "never twice per period" is the unique idempotency key itself)
    const noop = (await withScope(pool, { tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='noop'`))).rows[0].n as number;
    expect(noop).toBeGreaterThanOrEqual(1); expect(noop).toBeLessThanOrEqual(periods);
  }, 120_000);
  it('a brand STOP halts that brand only; others keep running', async () => {
    const stopped = brands[3]!;
    await withScope(pool, { tenantId }, c => c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'brand',$2,'test','operator')`, [tenantId, stopped]));
    for (const b of brands) await enqueue(pool, { tenantId, brandId: b }, { kind: 'work', operation: 'work', logicalId: `stop-${b}`, revision: 1, payload: {}, autonomyClass: 'A0' });
    const r = new Runner(pool, { tenantId, handlers: { work }, concurrency: 4, pollMs: 100 });
    const p = r.run();
    await until(async () => (await withScope(pool, { tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='work' AND state='QUEUED'`))).rows[0].n === 1, 30_000);
    r.stop(); await p;
    const left = (await withScope(pool, { tenantId }, c => c.query(`SELECT brand_id FROM oge.jobs WHERE kind='work' AND state='QUEUED'`))).rows;
    expect(left.map(x => x.brand_id)).toEqual([stopped]);
  }, 60_000);
});

describe('worker runtime with the REAL built-in handlers and schedules', () => {
  it('schedules + executes generation_tick / kpi_snapshot / storage_health / reconcile_publications; nothing fails; restart does not double-schedule', async () => {
    const { builtinHandlers, defaultSchedules } = await import('../../apps/worker/handlers.js');
    const s = await freshBrand(pool, 'builtin');
    // run until every scheduled job is terminal (condition, not a fixed cycle count: a loaded DB needs more cycles)
    const mk = () => new Runner(pool, { tenantId: s.tenantId, handlers: builtinHandlers(), schedules: defaultSchedules(), pollMs: 100 });
    const r = mk(); const run = r.run(); const t0 = Date.now();
    while (Date.now() - t0 < 45_000) {
      const open = (await withScope(pool, { tenantId: s.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE state NOT IN ('SUCCEEDED','FAILED_TERMINAL','DEAD_LETTER')`))).rows[0].n;
      const all = (await withScope(pool, { tenantId: s.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs`))).rows[0].n;
      if (all >= 4 && open === 0) break; await new Promise(x => setTimeout(x, 100));
    }
    r.stop(); await run;
    const jobs = (await withScope(pool, { tenantId: s.tenantId }, c => c.query(`SELECT kind, state, last_error FROM oge.jobs ORDER BY kind`))).rows;
    expect(jobs.map(j => [j.kind, j.state])).toEqual([['generation_tick', 'SUCCEEDED'], ['kpi_snapshot', 'SUCCEEDED'], ['reconcile_publications', 'SUCCEEDED'], ['storage_health', 'SUCCEEDED']]);
    const kpi = (await withScope(pool, { tenantId: s.tenantId }, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='kpi.snapshot'`))).rows;
    expect(kpi).toHaveLength(1); expect(kpi[0].detail).toHaveProperty('windows');
    const r2 = new Runner(pool, { tenantId: s.tenantId, handlers: builtinHandlers(), schedules: defaultSchedules(), pollMs: 100, maxCycles: 4 }); await r2.run();   // "restart" in the same periods
    expect((await withScope(pool, { tenantId: s.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs`))).rows[0].n).toBe(4);
  }, 60_000);
});

describe('handler scope guards (re-audit H8)', () => {
  it('media_analyze refuses another brand\'s inventory item and paths outside the research root; tenant-only handlers refuse brand jobs', async () => {
    const { builtinHandlers } = await import('../../apps/worker/handlers.js');
    const h = builtinHandlers(); const a = brands[0]!, b = brands[1]!;
    const invB = (await withScope(pool, { tenantId, brandId: b }, c => c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, cutoff_at) VALUES ($1,$2,'tiktok',$3,now()) RETURNING id`, [tenantId, b, `h8-${randomUUID().slice(0, 6)}`]))).rows[0].id;
    const lease = (brandId: string, payload: unknown) => ({ jobId: randomUUID(), tenantId, brandId, campaignId: null, token: '1', workerId: 't', attempt: 1, kind: 'media_analyze', payload });
    const ctx = (l: ReturnType<typeof lease>) => ({ pool, lease: l, scope: { tenantId, brandId: l.brandId }, signal: new AbortController().signal });
    expect(await h.media_analyze!(ctx(lease(a, { inventoryId: invB, file: 'ai-moda/x.mp4' })))).toMatchObject({ ok: false, error: expect.stringMatching(/not in this job scope/) });
    expect(await h.media_analyze!(ctx(lease(b, { inventoryId: invB, file: '../../../etc/hosts' })))).toMatchObject({ ok: false, error: expect.stringMatching(/file not allowed/) });
    expect(h.kpi_snapshot!.tenantOnly && h.generation_tick!.tenantOnly && h.storage_health!.tenantOnly && h.reconcile_publications!.tenantOnly).toBe(true);
  });
});
