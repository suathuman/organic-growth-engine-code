/**
 * LOCAL orchestration capacity simulation (queue / fairness / budget) for 1, 10 and 20 brands against FAKE providers through the Runner.
 * THIS IS NOT PROVIDER CAPACITY: no real Higgsfield/Instagram/YouTube/Apify limits, latencies or quotas are modelled. The job handler (`cap_job`)
 * is defined in this script: it reserves budget (guardian ledger), calls the fake generation provider over loopback HTTP, and settles.
 * Run: OGE_DB=oge_test tsx scripts/capacity-sim.ts [--jobs 40] [--runners 3] [--scenarios 1,10,20]   (writes evidence/runs/2026-11-28-e2e/capacity-<ts>-<n>brands.json)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto, { randomUUID } from 'node:crypto';
import { createPool, createTenant, withScope, type Pool } from '../infrastructure/database/db.js';
import { createAccount, reserve, settle, getAccount } from '../guardian/budgets/ledger.js';
import { enqueue } from '../engines/orchestrator/tasks.js';
import { Runner, type Handler } from '../apps/worker/runner.js';
import { CODE_DIR } from '../infrastructure/database/config.js';
import { JsonGenerationAdapter } from '../integrations/generation/json-api-adapter.js';
import { startFakeGenProvider } from '../tests/fixtures/fake-gen-provider.js';

export interface CapOpts { brands: number; jobsPerBrand: number; runners?: number; concurrency?: number; perBrandInFlight?: number; budgetFraction?: number; outDir?: string; label?: string; database?: string; timeoutMs?: number }
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))]! : 0; };

export async function runCapacity(o: CapOpts) {
  const db = o.database ?? process.env.OGE_DB ?? 'oge_test'; const nRunners = o.runners ?? 3; const COST = 10;
  const pool: Pool = createPool('oge_app', db, 30); const fake = await startFakeGenProvider(); fake.faults.pollsToFinish = 1;
  const gen = new JsonGenerationAdapter({ provider: 'fakegen', base: fake.base, token: async () => 'test-token', allowHosts: [], allowLoopback: true, timeoutMs: 3000, minorPerCredit: 5, currency: 'USD' });
  const boot = createPool('oge_operator', db, 1); const tenantId = await createTenant(boot, `cap-${o.brands}-${randomUUID().slice(0, 8)}`); await boot.end(); const T = { tenantId };   // bootstrap act (0035 M1)
  const t0 = new Date(Date.now() - 60_000), t1 = new Date(Date.now() + 30 * 86_400_000);
  const root = await createAccount(pool, T, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 10_000_000, periodStart: t0, periodEnd: t1 });
  const prov = await createAccount(pool, T, { parentId: root, scopeKind: 'provider', scopeRef: 'fakegen', currency: 'USD', limitMinor: 10_000_000, periodStart: t0, periodEnd: t1 });
  const demand = o.jobsPerBrand * COST; const limit = Math.floor(demand * (o.budgetFraction ?? 0.8));            // below demand on purpose: adherence must be able to fail
  const brands: { id: string; leaf: string; scope: { tenantId: string; brandId: string } }[] = [];
  for (let i = 0; i < o.brands; i++) {
    const id = randomUUID();
    await withScope(pool, T, async c => { await c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$4,'USD','UTC')`, [id, tenantId, `cap${i}-${id.slice(0, 6)}`, `Cap ${i}`]); await c.query(`UPDATE oge.brands SET status='ACTIVE' WHERE id=$1`, [id]); });
    const scope = { tenantId, brandId: id }; brands.push({ id, scope, leaf: await createAccount(pool, scope, { parentId: prov, scopeKind: 'brand', scopeRef: id, currency: 'USD', limitMinor: limit, periodStart: t0, periodEnd: t1 }) });
  }
  const leafOf = new Map(brands.map(b => [b.id, b.leaf]));
  let refused = 0, remoteCalls = 0;
  const cap_job: Handler = async ({ pool: p, lease }) => {
    const sc = { tenantId: lease.tenantId, brandId: lease.brandId! };
    const r = await reserve(p, sc, { leafAccountId: leafOf.get(lease.brandId!)!, idempotencyKey: crypto.createHash('sha256').update(lease.jobId).digest('hex'), amountMinor: COST, currency: 'USD' });
    if (r.status !== 'RESERVED' && r.status !== 'EXISTS') { refused++; return { ok: true, result: { refused: r.status } }; }
    const s = await gen.submit('img-fast', { kind: 'image', prompt: `capacity probe ${lease.jobId}`, aspectRatio: '9:16' }, {}, lease.jobId); remoteCalls++;
    if (s.kind !== 'accepted') return { ok: false, retryable: s.kind === 'not_sent' && s.retryable, error: `submit ${s.kind}` };
    await settle(p, sc, r.reservationId!, COST, `fake:${s.remoteId}`); return { ok: true, result: { remote: s.remoteId } };
  };
  const total = o.brands * o.jobsPerBrand; const tStart = Date.now();
  for (const b of brands) for (let i = 0; i < o.jobsPerBrand; i++) await enqueue(pool, b.scope, { kind: 'cap_job', operation: 'cap_job', logicalId: `${b.id}:${i}`, revision: 1, payload: { i }, autonomyClass: 'A1' });
  const enqMs = Date.now() - tStart;
  const runners = Array.from({ length: nRunners }, (_, i) => new Runner(pool, { tenantId, workerId: `cap-${i}`, handlers: { cap_job }, concurrency: o.concurrency ?? 4, perBrandInFlight: o.perBrandInFlight ?? 2, leaseMs: 60_000, pollMs: 50 }));
  const conn: number[] = []; const poolPeak = { total: 0, waiting: 0 };
  const sampler = setInterval(async () => { poolPeak.total = Math.max(poolPeak.total, pool.totalCount); poolPeak.waiting = Math.max(poolPeak.waiting, pool.waitingCount);
    try { conn.push(+(await pool.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=$1`, [db])).rows[0].n); } catch { /* ignore */ } }, 250);
  const tRun = Date.now(); const runs = runners.map(r => r.run());
  const deadline = tRun + (o.timeoutMs ?? 240_000); let open = total;
  while (Date.now() < deadline) { open = (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='cap_job' AND state NOT IN ('SUCCEEDED','FAILED_TERMINAL','DEAD_LETTER')`))).rows[0].n; if (open === 0) break; await new Promise(r => setTimeout(r, 200)); }
  const wall = Date.now() - tRun; runners.forEach(r => r.stop()); await Promise.allSettled(runs); clearInterval(sampler);
  const rows = (await withScope(pool, T, c => c.query(`SELECT brand_id, state, attempts, EXTRACT(EPOCH FROM (updated_at - created_at))*1000 AS lat_ms, EXTRACT(EPOCH FROM (updated_at - $1::timestamptz))*1000 AS done_ms FROM oge.jobs WHERE kind='cap_job'`, [new Date(tStart)]))).rows;
  const lat = rows.map(r => +r.lat_ms); const perBrand = brands.map(b => { const mine = rows.filter(r => r.brand_id === b.id); return Math.max(...mine.map(r => +r.done_ms)); });
  const adherence = []; let overBudget = 0;
  for (const b of brands) { const a = (await getAccount(pool, b.scope, b.leaf))!; adherence.push({ limit: a.limitMinor, reserved: a.reservedMinor, settled: a.settledMinor }); if (a.reservedMinor + a.settledMinor > a.limitMinor) overBudget++; }
  const expectedPerBrand = Math.floor(limit / COST);
  const result = {
    NOTE: 'LOCAL orchestration capacity on fakes (loopback HTTP, real PostgreSQL, real Runner). NOT provider capacity. Handler cap_job is defined in scripts/capacity-sim.ts.',
    config: { brands: o.brands, jobsPerBrand: o.jobsPerBrand, runners: nRunners, concurrencyPerRunner: o.concurrency ?? 4, perBrandInFlight: o.perBrandInFlight ?? 2, budgetFraction: o.budgetFraction ?? 0.8, costMinor: COST, database: db },
    completed: rows.filter(r => r.state === 'SUCCEEDED').length, total, timedOut: open > 0, enqueueMs: enqMs, wallMs: wall, throughputJobsPerS: +(rows.filter(r => r.state === 'SUCCEEDED').length / (wall / 1000)).toFixed(2),
    latencyMs: { p50: Math.round(pct(lat, 0.5)), p95: Math.round(pct(lat, 0.95)), max: Math.round(Math.max(...lat)) },
    fairness: { perBrandCompletionMs: { min: Math.round(Math.min(...perBrand)), max: Math.round(Math.max(...perBrand)), spreadRatio: +(Math.max(...perBrand) / Math.max(1, Math.min(...perBrand))).toFixed(2) } },
    budget: { limitPerBrandMinor: limit, expectedAcceptedPerBrand: expectedPerBrand, acceptedTotalRemoteCalls: remoteCalls, expectedTotalRemote: expectedPerBrand * o.brands, refusedJobs: refused, brandsOverBudget: overBudget, adherent: overBudget === 0 && remoteCalls === expectedPerBrand * o.brands && fake.jobs.size === remoteCalls },
    connections: { poolMax: 30, poolPeakTotal: poolPeak.total, poolPeakWaiting: poolPeak.waiting, pgStatActivityPeak: Math.max(0, ...conn), pgStatActivityMean: conn.length ? +(conn.reduce((a, b) => a + b, 0) / conn.length).toFixed(1) : 0 },
    failuresRetries: { failedTerminal: rows.filter(r => r.state === 'FAILED_TERMINAL').length, deadLetter: rows.filter(r => r.state === 'DEAD_LETTER').length, jobsWithRetries: rows.filter(r => r.attempts > 1).length, runnerStats: runners.map(r => r.stats) },
    knownLimit: 'Real generation runs through ONE tenant-level generation_tick job with LIMIT 200 and serial per-job HTTP (apps/worker/handlers.ts generation_tick); this script bypasses it, so that ceiling is not measured here.',
  };
  const dir = o.outDir ?? path.join(CODE_DIR, 'evidence/runs/2026-11-28-e2e'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${o.label ?? 'capacity'}-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${o.brands}brands.json`);
  if (fs.existsSync(file)) throw new Error(`refusing to overwrite ${file}`);
  fs.writeFileSync(file, JSON.stringify(result, null, 1));
  await fake.close(); await pool.end();
  return { ...result, file };
}

if (process.argv[1]?.endsWith('capacity-sim.ts')) {
  const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };
  for (const n of arg('scenarios', '1,10,20').split(',').map(Number)) {
    const r = await runCapacity({ brands: n, jobsPerBrand: Number(arg('jobs', '40')), runners: Number(arg('runners', '3')) });
    console.log(`[capacity] ${n} brands: ${r.completed}/${r.total} jobs, ${r.throughputJobsPerS} jobs/s, p50 ${r.latencyMs.p50} ms p95 ${r.latencyMs.p95} ms, spread ${r.fairness.perBrandCompletionMs.spreadRatio}, budget adherent ${r.budget.adherent}, pg conns peak ${r.connections.pgStatActivityPeak} -> ${r.file}`);
  }
}
