/**
 * Research pipeline handlers for the worker runtime (register with `{ ...builtinHandlers(), ...researchHandlers(deps) }` and
 * `[...defaultSchedules(), ...researchSchedules()]`; handlers.ts is intentionally untouched).
 *
 *   research_plan   (tenant-level, recurring)  per brand: planner -> research_jobs (with rationale) -> enqueue brand-level research_run
 *   research_run    (brand)   reserve budget -> start (once) -> poll -> settle; cache hit skips the run; ambiguity => UNKNOWN_REMOTE (held)
 *   research_fetch  (brand)   checkpointed dataset pagination -> raw_records/snapshots/comments; schema drift flips the Actor to DEGRADED
 *   research_analyze(brand)   outliers, velocity, sounds, geo, success-vs-failure comparison, competitor discovery, comment intelligence -> insights
 * Each stage enqueues the next one idempotently (logical id = research job id), so a crashed or retried stage never double-schedules.
 * Handlers return retryable failures with a delay for rate limits / pending runs / no budget; terminal failures are visible on the
 * research_jobs row (state FAILED + error) — nothing fakes success.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import type { ApifyClient } from '../../integrations/apify/client.js';
import { commentsSink, driveRun, ensureRun, fetchRunDataset, flagActorDegraded, loadRun, postsSink, resolveBrandLeafAccount, type RunDeps } from '../../integrations/apify/research-run.js';
import type { RunLimits } from '../../integrations/apify/actor-runs.js';
import { planResearch, type PlannerOptions } from '../../engines/deep-research/research-planner.js';
import { analyzeBrandComments, analyzeBrandPosts } from '../../engines/deep-research/research-analysis.js';
import type { Handler, Schedule } from './runner.js';

export interface ResearchDeps {
  clientFor: () => ApifyClient; now?: () => Date; sleep?: (ms: number) => Promise<void>; usageRereadDelayMs?: number; pageSize?: number; maxPolls?: number;
  cacheTtlMs?: number; planner?: Partial<Omit<PlannerOptions, 'now'>>; minSample?: number; hooks?: RunDeps['hooks']; trustPaginationTotal?: boolean;
  /** test seam: runs right before a stage enqueues its successor (simulates a crash between the state change and the enqueue) */
  beforeEnqueue?: (stage: string) => void | Promise<void>;
}
interface JobRow { id: string; state: string; kind: string; platform: string; canonical_ref: string; actor_registry_id: string; input: unknown; limits: RunLimits; actor_run_id: string | null; target_id: string; actor_id: string }
const HOUR = 3_600_000;

export function researchHandlers(d: ResearchDeps): Record<string, Handler> {
  const nowOf = () => (d.now ?? (() => new Date()))();
  const deps = (pool: Pool): RunDeps => ({ pool, client: d.clientFor(), now: nowOf, ...(d.sleep && { sleep: d.sleep }), ...(d.usageRereadDelayMs !== undefined && { usageRereadDelayMs: d.usageRereadDelayMs }), ...(d.pageSize && { pageSize: d.pageSize }), ...(d.maxPolls && { maxPolls: d.maxPolls }), ...(d.hooks && { hooks: d.hooks }), ...(d.trustPaginationTotal && { trustPaginationTotal: true }) });
  const loadJob = (pool: Pool, scope: Scope, id: string): Promise<JobRow | null> => withScope(pool, scope, async c => (await c.query(`SELECT j.id, j.state, j.kind, j.platform, j.canonical_ref, j.actor_registry_id, j.input, j.limits, j.actor_run_id, j.target_id, g.actor_id
      FROM oge.research_jobs j JOIN oge.actor_registry g ON g.id = j.actor_registry_id WHERE j.id=$1`, [id])).rows[0] ?? null);
  const setJob = (pool: Pool, scope: Scope, id: string, sets: Record<string, unknown>) => withScope(pool, scope, c => c.query(`UPDATE oge.research_jobs SET ${Object.keys(sets).map((k, i) => `${k}=$${i + 2}`).join(', ')} WHERE id=$1`, [id, ...Object.values(sets)]));
  // Spending stage = A2 (side effect inside an allocated budget, gated by adopted Actor + pinned build + budget reservation); the rest only reads/derives = A1.
  const next = async (pool: Pool, scope: Scope, kind: string, op: string, jobId: string) => { await d.beforeEnqueue?.(kind); return enqueue(pool, scope, { kind, operation: op, logicalId: jobId, revision: 1, payload: { researchJobId: jobId }, autonomyClass: kind === 'research_run' ? 'A2' : 'A1', maxAttempts: 12 }); };
  const jobIdOf = (payload: unknown) => { const id = (payload as { researchJobId?: unknown } | null)?.researchJobId; return typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id) ? id : null; };
  const terminalFail = async (pool: Pool, scope: Scope, id: string, error: string) => { await setJob(pool, scope, id, { state: 'FAILED', error: error.slice(0, 500) }); return { ok: false as const, retryable: false, error }; };

  const out: Record<string, Handler> = {
    research_plan: async ({ pool, lease }) => {
      if (lease.brandId) return { ok: false, retryable: false, error: 'research_plan is a tenant-level job' };
      const T = { tenantId: lease.tenantId }; const brands = (await withScope(pool, T, c => c.query(`SELECT id FROM oge.brands WHERE status <> 'RETIRED' ORDER BY id`))).rows.map(r => r.id as string);
      const out: Record<string, { created: number; enqueued: number; skipped: number; blocked: number; marketGaps: string[] }> = {};
      for (const b of brands) {
        const scope = { tenantId: lease.tenantId, brandId: b };
        const plan = await planResearch(pool, scope, { now: nowOf(), ...d.planner });
        const open = (await withScope(pool, scope, c => c.query(`SELECT id FROM oge.research_jobs WHERE brand_id=$1 AND state='PLANNED' AND queue_job_id IS NULL ORDER BY priority DESC`, [b]))).rows;   // also heals a crash between insert and enqueue
        let enq = 0; for (const j of open) { const e = await next(pool, scope, 'research_run', 'research.run', j.id); await setJob(pool, scope, j.id, { queue_job_id: e.job.id }); enq++; }
        out[b] = { created: plan.created.length, enqueued: enq, skipped: plan.skipped.length, blocked: plan.blocked.length, marketGaps: plan.marketGaps };
      }
      return { ok: true, result: { brands: out } };
    },

    research_run: async ({ pool, lease }) => {
      const id = jobIdOf(lease.payload); if (!id || !lease.brandId) return { ok: false, retryable: false, error: 'brand-level job with payload.researchJobId required' };
      const scope = { tenantId: lease.tenantId, brandId: lease.brandId }; const job = await loadJob(pool, scope, id); if (!job) return { ok: false, retryable: false, error: 'research job not found' };
      if (job.state === 'FETCHED') { await next(pool, scope, 'research_analyze', 'research.analyze', id); return { ok: true, result: { resumed: 'analyze enqueued' } }; }   // heals a crash between FETCHED and the enqueue (idempotent)
      if (['ANALYZED', 'FAILED', 'SKIPPED'].includes(job.state)) return { ok: true, result: { noop: job.state } };
      const dp = deps(pool); const leaf = await resolveBrandLeafAccount(pool, scope as Scope & { brandId: string });
      if (!leaf) return terminalFail(pool, scope, id, 'brand has no Apify budget account');
      const en = await ensureRun(dp, scope, { runKey: id, actorRegistryId: job.actor_registry_id, input: job.input, limits: job.limits, leafAccountId: leaf, ...(d.cacheTtlMs && { cacheTtlMs: d.cacheTtlMs }) });
      if (en.kind === 'refused') return terminalFail(pool, scope, id, `refused: ${en.reason}`);
      if (en.kind === 'no_budget') return { ok: false, retryable: true, error: `no budget: ${en.reason}`, retryAfterMs: HOUR };
      if (en.kind === 'cached') { await setJob(pool, scope, id, { state: 'FETCHED', actor_run_id: en.actorRunId }); await next(pool, scope, 'research_analyze', 'research.analyze', id); return { ok: true, result: { cached: true, actorRunId: en.actorRunId } }; }
      await setJob(pool, scope, id, { state: 'RUNNING', actor_run_id: en.actorRunId });
      const r = await driveRun(dp, scope, en.actorRunId, job.limits);
      if (r.state === 'pending') return { ok: false, retryable: true, error: 'run still in progress', retryAfterMs: r.retryAfterMs };
      if (r.state === 'rejected') return r.retryable ? { ok: false, retryable: true, error: `start rejected: ${r.error.message}`, retryAfterMs: r.retryAfterMs ?? 60_000 } : terminalFail(pool, scope, id, `start rejected: ${r.error.kind}`);
      if (r.state === 'unknown_remote') return terminalFail(pool, scope, id, `UNKNOWN_REMOTE (${r.reason}): run may exist remotely; budget reservation held for reconciliation, never restarted`);
      if (r.outcome !== 'ok') return terminalFail(pool, scope, id, `run ${r.outcome} (settled ${r.usageUsd ?? '?'} USD)`);
      await next(pool, scope, 'research_fetch', 'research.fetch', id);
      return { ok: true, result: { actorRunId: en.actorRunId, usageUsd: r.usageUsd, settle: r.settleState } };
    },

    research_fetch: async ({ pool, lease }) => {
      const id = jobIdOf(lease.payload); if (!id || !lease.brandId) return { ok: false, retryable: false, error: 'brand-level job with payload.researchJobId required' };
      const scope = { tenantId: lease.tenantId, brandId: lease.brandId }; const bs = scope as Scope & { brandId: string }; const job = await loadJob(pool, scope, id); if (!job?.actor_run_id) return { ok: false, retryable: false, error: 'research job has no run' };
      if (job.state === 'FETCHED') { await next(pool, scope, 'research_analyze', 'research.analyze', id); return { ok: true, result: { resumed: 'analyze enqueued' } }; }
      if (['ANALYZED', 'FAILED'].includes(job.state)) return { ok: true, result: { noop: job.state } };
      const dp = deps(pool); const sink = job.kind === 'post_comments' ? commentsSink(dp, bs) : postsSink(dp, bs, { actorId: job.actor_id });
      const f = await fetchRunDataset(dp, scope, job.actor_run_id, { sink, maxItems: job.limits.maxItems, specKey: job.kind === 'post_comments' ? 'clockworks/tiktok-comments-scraper' : job.actor_id });
      if (f.state === 'retry') return { ok: false, retryable: true, error: 'dataset fetch deferred (rate limit / server error)', retryAfterMs: f.retryAfterMs ?? 30_000 };
      if (f.drift) { await flagActorDegraded(pool, lease.tenantId, job.actor_registry_id, `schema drift/quality on run ${job.actor_run_id}: coverage ${f.coverage?.coverage.toFixed(2)} missing ${f.coverage?.missingFields.join(',')} nullZeroOk ${f.coverage?.nullZero.ok}`);
        return terminalFail(pool, scope, id, `schema drift: Actor marked DEGRADED, run not analysed (coverage ${f.coverage?.coverage.toFixed(2)}, missing ${f.coverage?.missingFields.join(',') || '-'})`); }
      await setJob(pool, scope, id, { state: 'FETCHED' });
      if (job.kind !== 'post_comments') await withScope(pool, scope, c => c.query(`UPDATE oge.research_targets SET last_researched_at=$2 WHERE id=$1`, [job.target_id, nowOf()]));
      await next(pool, scope, 'research_analyze', 'research.analyze', id);
      return { ok: true, result: { pages: f.pages, items: f.items, resumedFromOffset: f.resumedFromOffset, complete: f.complete } };
    },

    research_analyze: async ({ pool, lease }) => {
      const id = jobIdOf(lease.payload); if (!id || !lease.brandId) return { ok: false, retryable: false, error: 'brand-level job with payload.researchJobId required' };
      const scope = { tenantId: lease.tenantId, brandId: lease.brandId }; const bs = scope as Scope & { brandId: string }; const job = await loadJob(pool, scope, id); if (!job) return { ok: false, retryable: false, error: 'research job not found' };
      if (job.state === 'ANALYZED') return { ok: true, result: { noop: true } };
      const run = job.actor_run_id ? await loadRun(pool, scope, job.actor_run_id) : null;
      const result = job.kind === 'post_comments' ? await analyzeBrandComments(pool, bs, { now: nowOf(), runId: job.actor_run_id })
        : await analyzeBrandPosts(pool, bs, { now: nowOf(), platform: job.platform, runId: job.actor_run_id, ...(d.minSample && { minSample: d.minSample }) });
      await setJob(pool, scope, id, { state: 'ANALYZED' });
      return { ok: true, result: { ...result, runItems: run?.items_valid ?? null } };
    },
  };
  // Every stage is idempotent and resumable (checkpoint / durable state), so an unexpected error (DB serialization, lock, transient I/O)
  // is retried with a delay instead of becoming a terminal failure; attempts are bounded by the job's maxAttempts -> DEAD_LETTER.
  for (const [k, h] of Object.entries(out)) out[k] = (async ctx => { try { return await h(ctx); } catch (e) { return { ok: false, retryable: true, error: `unexpected: ${String((e as Error).message).slice(0, 200)}`, retryAfterMs: 5000 }; } }) as Handler;
  return out;
}

export function researchSchedules(o: { planEveryMs?: number } = {}): Schedule[] {
  return [{ name: 'research-plan', everyMs: o.planEveryMs ?? 6 * HOUR, kind: 'research_plan', operation: 'research.plan', autonomyClass: 'A1' }];
}
