/**
 * Community & conversion pipeline handlers (register with `{ ...builtinHandlers(), ...communityHandlers(deps) }` and
 * `[...defaultSchedules(), ...communitySchedules()]`; runner.ts / handlers.ts are intentionally untouched).
 *
 *   community_tick    (tenant)  fan-out: per active brand enqueue the brand-level stage chain (stage=ingest) or learn
 *   community_ingest  (brand)   scheduled retrieval (poll) of every usable account -> normalised events; then enqueues triage
 *   community_triage  (brand)   language/market/class + thread context -> planned action per event; then enqueues respond
 *   community_respond (brand)   compose + verify + authorise + outbox send (A2: only inside the operator-granted policy); ambiguous => reconcile
 *   community_learn   (brand)   reply -> click -> order signals, FAQ candidate mining (operator approval before use), per-class metrics
 * Webhook-delivered events enter through integrations/meta/community-webhook.ts (same normalisation) and are picked up by triage.
 * Every stage is idempotent (logical id = run id), so crashed/retried stages never double-send: sends are exactly-once by outbox key.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import type { CommunityAdapter } from '../../engines/community/platform.js';
import { pollBrand } from '../../engines/community/poll.js';
import { triageBrand } from '../../engines/community/triage.js';
import { respondBrand } from '../../engines/community/respond.js';
import { attributeOutcomes, classMetrics, mineFaqCandidates } from '../../engines/community/learn.js';
import type { UnverifiedOptions } from '../../engines/community/platform-rules.js';
import type { RouteOptions } from '../../engines/conversion/router.js';
import { DESTINATION_SWEEP_MS, sweepDestinations, type HealthVerdict } from '../../engines/conversion/destination-health.js';
import { humanTask } from './diagnosis.js';
import type { LlmGateway } from '../../engines/creative-intelligence/llm-gateway.js';
import type { Platform } from '../../engines/community/types.js';
import { meteredGateway } from '../../engines/creative-intelligence/metered-gateway.js';
import { planNudges, sendPlannedDms } from '../../engines/community/dm.js';
import { privateReplyBacklog } from '../../engines/community/backlog.js';
import { purgeCommunityPersonalData, type RetentionOptions } from '../../engines/community/retention.js';
import type { Handler, Schedule } from './runner.js';

export interface CommunityDeps {
  adapterFor(a: { platform: Platform; accountRef: string; accountId: string; tokenRef: string | null }): CommunityAdapter | null;
  /** keyed-hash secret for author pseudonymisation (Keychain `oge/community/pepper` in production) */
  pepper: () => string; now?: () => Date; llm?: LlmGateway | null; opts?: UnverifiedOptions; routeOpts?: RouteOptions;
  /** the brand's anthropic budget leaf: with it every community LLM call is reserved + settled on the ledger (production always sets it) */
  llmBudgetLeaf?: (brandId: string) => Promise<string | null>;
  beforeEnqueue?: (stage: string) => void | Promise<void>;
  /** PLR-05: the destination check for the scheduled sweep (production: checkDestinationUrl over fetch); absent → the sweep is a no-op */
  destinationCheck?: (url: string) => Promise<HealthVerdict>;
  /** comment→DM follow-ups (engines/community/dm.ts): plan nudges + send planned DMs after each respond run. Default OFF; the account's
   *  community_policies.messaging_enabled (operator) must also be on. */
  messaging?: boolean;
  /** GDPR retention (engines/community/retention.ts), run with the learn stage */
  retention?: RetentionOptions;
}
const HOUR = 3_600_000;
const runIdOf = (p: unknown) => { const r = (p as { runId?: unknown } | null)?.runId; return typeof r === 'string' && /^[A-Za-z0-9:@._-]{1,80}$/.test(r) ? r : null; };

export function communityHandlers(d: CommunityDeps): Record<string, Handler> {
  const nowOf = () => (d.now ?? (() => new Date()))();
  const chain = async (pool: Pool, tenantId: string, brandId: string, kind: string, runId: string) => { await d.beforeEnqueue?.(kind);
    return enqueue(pool, { tenantId, brandId }, { kind, operation: kind.replace('_', '.'), logicalId: `${brandId}:${runId}`, revision: 1, payload: { runId }, autonomyClass: kind === 'community_respond' ? 'A2' : 'A1', maxAttempts: 8 }); };
  const adapterOr = (a: Parameters<CommunityDeps['adapterFor']>[0]) => d.adapterFor(a);
  const llmFor = (pool: Pool, scope: { tenantId: string; brandId: string }) => (d.llm && d.llmBudgetLeaf ? meteredGateway(d.llm, pool, scope, d.llmBudgetLeaf) : d.llm ?? null);

  const out: Record<string, Handler> = {
    community_tick: async ({ pool, lease }) => {
      if (lease.brandId) return { ok: false, retryable: false, error: 'community_tick is a tenant-level job' };
      const stage = (lease.payload as { stage?: string } | null)?.stage === 'learn' ? 'learn' : 'ingest';
      const period = String((lease.payload as { period?: string } | null)?.period ?? lease.jobId);
      const brands = (await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`SELECT id FROM oge.brands WHERE status <> 'RETIRED' AND NOT is_reference ORDER BY id`))).rows.map(r => r.id as string);
      let n = 0; for (const b of brands) { const r = await chain(pool, lease.tenantId, b, stage === 'learn' ? 'community_learn' : 'community_ingest', `${stage}@${period}`); if (r.created) n++; }
      return { ok: true, result: { stage, brands: brands.length, enqueued: n } };
    },
    community_ingest: async ({ pool, lease }) => {
      const runId = runIdOf(lease.payload) ?? lease.jobId; if (!lease.brandId) return { ok: false, retryable: false, error: 'brand-level job required' };
      const scope = { tenantId: lease.tenantId, brandId: lease.brandId };
      const st = await pollBrand(pool, scope, { adapterFor: adapterOr, pepper: d.pepper(), now: nowOf });
      await chain(pool, lease.tenantId, lease.brandId, 'community_triage', runId);
      return { ok: true, result: st };
    },
    community_triage: async ({ pool, lease }) => {
      const runId = runIdOf(lease.payload) ?? lease.jobId; if (!lease.brandId) return { ok: false, retryable: false, error: 'brand-level job required' };
      const scope = { tenantId: lease.tenantId, brandId: lease.brandId };
      const st = await triageBrand(pool, scope, { now: nowOf, llm: llmFor(pool, scope), ...(d.opts && { opts: d.opts }) });
      await chain(pool, lease.tenantId, lease.brandId, 'community_respond', runId);
      return { ok: true, result: st };
    },
    community_respond: async ({ pool, lease }) => {
      if (!lease.brandId) return { ok: false, retryable: false, error: 'brand-level job required' };
      const scope = { tenantId: lease.tenantId, brandId: lease.brandId };
      const adapterFor = (a: Parameters<CommunityDeps['adapterFor']>[0]) => { const x = adapterOr(a); if (!x) throw new Error(`no community adapter for ${a.platform}`); return x; };
      const st = await respondBrand(pool, scope, { adapterFor, now: nowOf, llm: llmFor(pool, scope), pepper: d.pepper(), ...(d.opts && { opts: d.opts }), ...(d.routeOpts && { routeOpts: d.routeOpts }) });
      if (d.messaging) { await planNudges(pool, scope, { now: nowOf }); await sendPlannedDms(pool, scope, { adapterFor, now: nowOf }); }
      const wait = st.results.find(r => r.status === 'RETRY' || r.status === 'BLOCKED');
      if (st.retry > 0 || st.blocked > 0) return { ok: false, retryable: true, error: `deferred: ${wait?.reason ?? 'retry'}`, retryAfterMs: 5 * 60_000 };
      const { results: _r, ...summary } = st; return { ok: true, result: summary };
    },
    // PLR-05: periodic destination health sweep (tenant tick → per brand); a new FAIL raises one human task per (destination, failure epoch)
    destination_health: async ({ pool, lease }) => {
      if (lease.brandId) return { ok: false, retryable: false, error: 'destination_health is a tenant-level job' };
      if (!d.destinationCheck) return { ok: true, result: { skipped: 'no destination check configured' } };
      const brands = (await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`SELECT id FROM oge.brands WHERE status <> 'RETIRED' AND NOT is_reference ORDER BY id`))).rows.map(r => r.id as string);
      let destinations = 0, failed = 0, tasks = 0;
      for (const b of brands) {
        const sc = { tenantId: lease.tenantId, brandId: b };
        const st = await sweepDestinations(pool, sc, d.destinationCheck, nowOf()); destinations += st.destinations; failed += st.failed;
        for (const f of st.failures) {
          // one OPEN task per failing destination; its epoch = tasks already closed for it (a new failure after closing is a new task)
          const t = (await withScope(pool, sc, c => c.query(`SELECT count(*) FILTER (WHERE state NOT IN ('SUCCEEDED','FAILED_TERMINAL','CANCELED_CONFIRMED','DEAD_LETTER'))::int AS open, count(*)::int AS total
              FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='destination_unhealthy' AND payload->>'subject'=$1`, [f.destinationId]))).rows[0] as { open: number; total: number };
          if (t.open > 0) continue;
          const r = await humanTask(pool, lease.tenantId, b, { type: 'destination_unhealthy', subject: f.destinationId, epoch: t.total, detail: { destinationId: f.destinationId, host: f.host, path: f.path, reason: f.reason } });
          if (!r.created) continue; tasks++;
          await withScope(pool, sc, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'worker:destination-health','conversion.destination_failed','conversion_destination',$3,$4::jsonb)`,
            [lease.tenantId, b, f.destinationId, JSON.stringify({ host: f.host, path: f.path, reason: f.reason, taskId: r.jobId })]));
        }
      }
      return { ok: true, result: { brands: brands.length, destinations, failed, tasks } };
    },
    community_learn: async ({ pool, lease }) => {
      if (!lease.brandId) return { ok: false, retryable: false, error: 'brand-level job required' };
      const scope = { tenantId: lease.tenantId, brandId: lease.brandId };
      const outcomes = await attributeOutcomes(pool, scope, { now: nowOf }); const faq = await mineFaqCandidates(pool, scope, { now: nowOf }); const m = await classMetrics(pool, scope, { now: nowOf });
      const backlog = await privateReplyBacklog(pool, scope, { now: nowOf, alert: true });
      const retention = await purgeCommunityPersonalData(pool, scope, { now: nowOf, ...d.retention });
      return { ok: true, result: { outcomes, faq, totals: m.totals, dmBacklogAtRisk: backlog.reduce((a, b) => a + b.atRisk, 0), retention } };
    },
  };
  for (const [k, h] of Object.entries(out)) {
    const wrapped = (async ctx => { try { return await h(ctx); } catch (e) { return { ok: false, retryable: true, error: `unexpected: ${String((e as Error).message).slice(0, 200)}`, retryAfterMs: 5000 }; } }) as Handler;
    if (k === 'community_tick' || k === 'destination_health') wrapped.tenantOnly = true; else wrapped.brandOnly = true;
    out[k] = wrapped;
  }
  return out;
}

export function communitySchedules(o: { ingestEveryMs?: number; learnEveryMs?: number; destinationEveryMs?: number } = {}): Schedule[] {
  return [
    { name: 'destination-health', everyMs: o.destinationEveryMs ?? DESTINATION_SWEEP_MS, kind: 'destination_health', operation: 'conversion.destination_health', autonomyClass: 'A1' },
    { name: 'community-ingest', everyMs: o.ingestEveryMs ?? 5 * 60_000, kind: 'community_tick', operation: 'community.tick', payload: { stage: 'ingest' }, autonomyClass: 'A1' },
    { name: 'community-learn', everyMs: o.learnEveryMs ?? 6 * HOUR, kind: 'community_tick', operation: 'community.tick', payload: { stage: 'learn' }, autonomyClass: 'A1' },
  ];
}
