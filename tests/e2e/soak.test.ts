/**
 * PROLONGED RUNTIME (soak): the production runtime (buildRuntime + Runner, all schedules, background principals) runs for a sustained period under continuous synthetic
 * load for FIVE brands. Duration: SOAK_MINUTES (default 3; the acceptance run uses 12). Warm-up = the first 20 % (excluded from growth measurements).
 * Load (setup-side, non-autonomous, labelled as such): every brand gets a signed, scheduled release every SOAK_PERIOD_MS (default 3000) which the runtime publishes through
 * the routed adapter → reconcile → fixed-age analytics snapshots; the autonomous planner/production chain keeps running next to it.
 * THRESHOLDS ARE FIXED HERE, BEFORE ANY RUN (never tuned afterwards):
 *   heap retained after GC (end vs end-of-warm-up) ≤ 160 MB and ≤ 0.4 MB per completed publication; RSS growth ≤ 450 MB;
 *   DB connections (pg_stat_activity of the test DB) never above 70 and end ≤ warm-up + 6;
 *   publish latency (job created → finished): median of the last quarter ≤ 3 × median of the first post-warm-up quarter + 1500 ms; p95 ≤ 20 s;
 *   error rate (FAILED_TERMINAL/DEAD_LETTER/QUARANTINED over all jobs) = 0; stuck jobs (non-terminal, untouched for > 90 s after the load stopped and drained) = 0;
 *   duplicate remote effects = 0 (per brand: fake media count == PUBLIC_VERIFIED publications; outbox keys unique).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import v8 from 'node:v8';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { Runner } from '../../apps/worker/runner.js';
import { buildRuntime } from '../../apps/worker/launch/registry.js';
import { CODE_DIR } from '../../infrastructure/database/config.js';
import { ssdOnlyStorageGuard } from '../fixtures/acceptance-world.js';
import crypto from 'node:crypto';
import { setupWorld, startPrincipals, runtimeDeps, jobCounts, type Setup, type Principals } from '../helpers/runtime-world.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { put as casPut } from '../../infrastructure/storage/cas.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { operatorPool } from '../helpers/db.js';
import { registerAssetWithEvidence, releasePublication, type BrandWorld } from '../fixtures/sim-world.js';

const MINUTES = Number(process.env.SOAK_MINUTES ?? 3); const PERIOD = Number(process.env.SOAK_PERIOD_MS ?? 3000); const SAMPLE_MS = 5000;
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
// count only this run's connections: another session may test on the same database at the same time (wp2d 10:51 CET overlapped a wp3 acceptance run)
const APP_TAG = `soak${STAMP}`; process.env.OGE_PG_APP_TAG = APP_TAG;
const EVIDENCE = path.join(CODE_DIR, 'evidence/runs/2026-11-29-acceptance'); fs.mkdirSync(EVIDENCE, { recursive: true });
v8.setFlagsFromString('--expose_gc'); const gc = vm.runInNewContext('gc') as () => void;
const MB = 1024 * 1024;
/** Synthetic load: ONE approved brief per brand (created once by the operator role), then a stream of signed, scheduled releases (fresh asset + evidence + manifest + approval + publication + `publish` job) against it.
 *  A brief per release (tests/helpers/runtime-world seedPublish) would grow production_tick's scan set by ~100 briefs/min — a separate scalability finding recorded in the report, not what this soak measures. */
const briefOf = new Map<string, string>();
async function seedRelease(pool: Pool, s: Setup, b: BrandWorld, tag: string) {
  if (!briefOf.has(b.brandId)) {
    const op = operatorPool(1);
    try { const inv = (await withScope(pool, b.scope, c => c.query(`SELECT id::text FROM oge.research_inventory LIMIT 1`))).rows[0].id as string;
      const id = (await withScope(pool, b.scope, c => c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,'{instagram,youtube}','soak-seed') RETURNING id`, [b.scope.tenantId, b.brandId, b.productId, 'Soak load: one approved brief per brand, many releases', JSON.stringify([{ kind: 'research_inventory', ref: inv }]), 'seed audience', 'seed relevance', [b.profile.market], 'seed hook', 'seed retention', 'seed objective']))).rows[0].id as string;
      await humanApproveBrief(op, s.w.tenant, id, 'operator'); briefOf.set(b.brandId, id); } finally { await op.end(); }
  }
  const stored = casPut(b.scope.tenantId, b.brandId, Buffer.from(`soak-asset:${b.profile.slug}:${tag}:${crypto.randomUUID()}`), s.w.casRoot);
  const asset = await registerAssetWithEvidence(pool, b, stored.sha256, stored.byteSize, true);
  const rel = await releasePublication(pool, b, 'instagram', { asset, caption: `Soak ${tag} ${b.profile.slug}`, briefId: briefOf.get(b.brandId)! });
  await enqueue(pool, b.scope, { kind: 'publish', operation: 'publish_short_video', logicalId: rel.logicalEffectKey, revision: 1, payload: { publicationId: rel.publicationId, manifestId: rel.manifestId, approvalId: rel.approvalId }, autonomyClass: 'A2', maxAttempts: 8 });
}
let pool: Pool; let s: Setup; let pr: Principals; let runner: Runner; let run: Promise<void>; let T: { tenantId: string };
const q = <R = any>(sql: string, p: unknown[] = []) => withScope(pool, T, c => c.query(sql, p)).then(r => r.rows as R[]);
const pct = (xs: number[], p: number) => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))]! : 0; };
const median = (xs: number[]) => pct(xs, 0.5);
const writeEvidence = (name: string, obj: unknown) => { const f = path.join(EVIDENCE, name); if (fs.existsSync(f)) fs.copyFileSync(f, path.join(EVIDENCE, name.replace(/\.json$/, `.prev-${STAMP}.json`))); fs.writeFileSync(f, JSON.stringify(obj, null, 1)); };

beforeAll(async () => {
  pool = appPool(30); s = await setupWorld(pool, { brandCount: 5, label: 'soak', platforms: ['instagram'], accountAgeDays: 45 /* not a warm-up suite: a release per brand every 3 s (ADR-029) */ }); T = s.w.tenant; pr = startPrincipals(pool, s);
  const rt = await buildRuntime(pool, runtimeDeps(s, { storageGuard: ssdOnlyStorageGuard(s.tmp), analytics: { clock: () => new Date(Date.now() + 1.25 * 3_600_000) }, runner: { pollMs: 80, concurrency: 6, leaseMs: 4000 } }));
  runner = new Runner(pool, rt.runnerOptions); run = runner.run();
}, 120_000);
afterAll(async () => { runner?.stop(); await run; await pr?.stop(); await s?.close(); await pool?.end(); }, 120_000);

describe(`soak: ${MINUTES} min, 5 brands, continuous load`, () => {
  it('bounded memory / connections / latency, zero errors, zero stuck jobs, zero duplicate effects', async () => {
    const samples: { t: number; heap: number; rss: number; conns: number; queued: number; running: number; done: number }[] = []; const t0 = Date.now(); const endLoad = t0 + MINUTES * 60_000; const warmEnd = t0 + 0.2 * MINUTES * 60_000;
    let seeded = 0; let seedErrors = 0; const loadErrors: string[] = [];
    const sampler = setInterval(async () => {
      try { gc(); const m = process.memoryUsage(); const st = (await q(`SELECT count(*) FILTER (WHERE state='QUEUED')::int queued, count(*) FILTER (WHERE state IN ('CLAIMED','RUNNING'))::int running, count(*) FILTER (WHERE state='SUCCEEDED')::int done FROM oge.jobs`))[0];
        const conns = (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND application_name LIKE '%-' || $1`, [APP_TAG]))).rows[0].n as number;
        samples.push({ t: Date.now() - t0, heap: m.heapUsed, rss: m.rss, conns, queued: st.queued, running: st.running, done: st.done }); } catch (e) { loadErrors.push(`sampler: ${(e as Error).message}`); }
    }, SAMPLE_MS);
    // continuous load: one scheduled release per brand per period (each brand on its own loop → independent pacing)
    await Promise.all(s.w.brands.map(async (b, i) => { await new Promise(r => setTimeout(r, i * (PERIOD / 5)));
      for (let n = 0; Date.now() < endLoad; n++) { const started = Date.now(); try { await seedRelease(pool, s, b, `soak-${i}-${n}`); seeded++; } catch (e) { seedErrors++; loadErrors.push(String((e as Error).message).slice(0, 120)); }
        await new Promise(r => setTimeout(r, Math.max(0, PERIOD - (Date.now() - started)))); } }));
    // drain: the runtime must finish everything it accepted
    const drainDeadline = Date.now() + 180_000; let open = -1;
    while (Date.now() < drainDeadline) { open = (await q(`SELECT count(*)::int n FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'caption' LIKE 'Soak soak-%' AND p.state NOT IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED','REJECTED','QUARANTINED','CANCELED_CONFIRMED','ALREADY_PUBLIC')`))[0].n; if (open === 0) break; await new Promise(r => setTimeout(r, 2000)); }
    clearInterval(sampler); await new Promise(r => setTimeout(r, SAMPLE_MS + 500)); gc();
    // leak check after the pools' idle timeout (node-postgres default 10 s): the last load sample still counts idle pooled connections
    // that the principals' own pools (0038 approver/reviewer) and the runtime opened late in the run — those are released, a leak is not
    await new Promise(r => setTimeout(r, 12_000)); const connsSettled = (await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND application_name LIKE '%-' || $1`, [APP_TAG]))).rows[0].n as number;
    const final = process.memoryUsage();

    // ---------------- measurements
    const post = samples.filter(x => x.t + t0 >= warmEnd); const heapStart = median(samples.filter(x => x.t + t0 >= warmEnd && x.t + t0 < warmEnd + 4 * SAMPLE_MS).map(x => x.heap)); const heapEnd = final.heapUsed;
    const verified = (await q(`SELECT count(*)::int n FROM oge.publications WHERE state='PUBLIC_VERIFIED'`))[0].n as number;
    const autonomous = await q(`SELECT p.state, count(*)::int n FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'caption' NOT LIKE 'Soak soak-%' GROUP BY 1`);   // the runtime's own production chain (it also produces for the seed brief) running next to the load; may be scheduled for its brand-local posting window — information, not asserted
    const lat = await q<{ created: string; ms: number }>(`SELECT created_at AS created, (extract(epoch FROM (updated_at - created_at)) * 1000)::float8 AS ms FROM oge.jobs WHERE kind='publish' AND state='SUCCEEDED' ORDER BY created_at`);
    const lq = (k: number) => lat.slice(Math.floor(lat.length * k / 4), Math.floor(lat.length * (k + 1) / 4)).map(x => x.ms);
    const q1 = median(lq(1)), q4 = median(lq(3)); const p95 = pct(lat.map(x => x.ms), 0.95);   // quarter 0 contains the warm-up
    const bad = await q(`SELECT kind, state, last_error, count(*)::int n FROM oge.jobs WHERE state IN ('FAILED_TERMINAL','DEAD_LETTER','QUARANTINED') GROUP BY 1,2,3`);
    const totalJobs = (await q(`SELECT count(*)::int n FROM oge.jobs`))[0].n as number; const errCount = bad.reduce((a, r) => a + r.n, 0);
    const stuck = await q(`SELECT kind, state, id::text FROM oge.jobs WHERE kind NOT IN ('human_task','qa_review_request','release_approval_request') AND ((state IN ('CLAIMED','PREFLIGHT','RUNNING','VERIFYING') AND lease_expires_at < now() - interval '90 seconds') OR (state IN ('QUEUED','RETRYABLE') AND run_after < now() - interval '90 seconds'))`);
    const dup: Record<string, unknown> = {}; let dupTotal = 0;
    for (const b of s.w.brands) {
      const ver = (await withScope(pool, b.scope, c => c.query(`SELECT count(*)::int n FROM oge.publications WHERE state='PUBLIC_VERIFIED'`))).rows[0].n as number;
      const ob = (await withScope(pool, b.scope, c => c.query(`SELECT count(*)::int n, count(DISTINCT logical_effect_key)::int u FROM oge.outbox`))).rows[0];
      dup[b.profile.slug] = { remoteMedias: b.ig.medias.size, verified: ver, outbox: ob.n, outboxUnique: ob.u }; dupTotal += Math.abs(b.ig.medias.size - ver) + (ob.n - ob.u);
    }
    const out = {
      stamp: STAMP, minutes: MINUTES, periodMs: PERIOD, thresholds: { heapRetainedMB: 160, heapPerPublicationMB: 0.4, rssGrowthMB: 450, dbConnsMax: 70, dbConnsSettledOverWarm: 6, latencyQ4OverQ2: 3, latencyP95Ms: 20000, errors: 0, stuck: 0, duplicates: 0 },
      load: { autonomousCycle: autonomous, seededReleases: seeded, seedErrors, publicVerified: verified, jobsTotal: totalJobs, jobsSucceeded: samples.at(-1)?.done ?? null, drainedOpenPublications: open },
      memory: { heapStartMB: +(heapStart / MB).toFixed(1), heapEndMB: +(heapEnd / MB).toFixed(1), heapGrowthMB: +((heapEnd - heapStart) / MB).toFixed(1), rssFirstMB: +((post[0]?.rss ?? 0) / MB).toFixed(1), rssEndMB: +(final.rss / MB).toFixed(1), rssPeakMB: +(Math.max(...samples.map(x => x.rss)) / MB).toFixed(1) },
      db: { connsWarm: post[0]?.conns ?? null, connsMax: Math.max(...samples.map(x => x.conns)), connsEnd: samples.at(-1)?.conns ?? null, connsSettled },
      latency: { publishJobs: lat.length, medianMsQ2: Math.round(q1), medianMsQ4: Math.round(q4), p95Ms: Math.round(p95), maxMs: Math.round(Math.max(0, ...lat.map(x => x.ms))) },
      errors: { count: errCount, rate: totalJobs ? +(errCount / totalJobs).toFixed(5) : 0, byKind: bad }, stuckJobs: stuck.length, duplicates: dup, loadErrors: loadErrors.slice(0, 10),
      queueMax: Math.max(...samples.map(x => x.queued)), runningMax: Math.max(...samples.map(x => x.running)), samples: samples.map(x => ({ t: Math.round(x.t / 1000), heapMB: +(x.heap / MB).toFixed(1), rssMB: +(x.rss / MB).toFixed(1), conns: x.conns, queued: x.queued, running: x.running })),
      jobCounts: await jobCounts(pool, T.tenantId), note: 'LOCAL runtime on provider fakes; load is synthetic and setup-driven (seeded signed releases) — NOT provider capacity',
    };
    writeEvidence(`${STAMP}-soak.json`, out);   // L2: never rewrite the committed soak.json; each run writes only its own dated file
    console.log('[soak]', JSON.stringify({ load: out.load, memory: out.memory, db: out.db, latency: out.latency, errors: out.errors.count, stuck: out.stuckJobs, dup: dupTotal }));

    // ---------------- assertions (thresholds above)
    expect(seeded).toBeGreaterThan(0); expect(seedErrors, JSON.stringify(loadErrors)).toBe(0); expect(open, 'all accepted publications reached a terminal state').toBe(0);
    expect(out.memory.heapGrowthMB).toBeLessThanOrEqual(160); expect(out.memory.heapGrowthMB / Math.max(1, verified)).toBeLessThanOrEqual(0.4); expect(out.memory.rssEndMB - out.memory.rssFirstMB).toBeLessThanOrEqual(450);
    expect(out.db.connsMax).toBeLessThanOrEqual(70); expect(out.db.connsSettled - (out.db.connsWarm ?? 0), 'connections left after the idle timeout (leak)').toBeLessThanOrEqual(6);
    expect(q4).toBeLessThanOrEqual(3 * q1 + 1500); expect(p95).toBeLessThanOrEqual(20_000);
    expect(errCount, JSON.stringify(bad)).toBe(0); expect(stuck, JSON.stringify(stuck.slice(0, 5))).toHaveLength(0); expect(dupTotal, JSON.stringify(dup)).toBe(0);
  }, (MINUTES + 6) * 60_000);
});
