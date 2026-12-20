/**
 * Error diagnosis + safe recovery for the autonomous runtime (audit capability 20/21).
 *  - classifyFailure(): failed / dead-letter / ambiguous jobs → auth | rate_limit | provider_outage | storage | ambiguous | data | unclassified.
 *    Classification reads the adapters' real code strings (`stage:klass:code`, `not_sent: …`, `routing_denied:…`) — never free-text guesses alone.
 *  - CircuitBreaker (per provider, half-open probing). State is DERIVED from append-only audit events, so it survives restarts and
 *    needs no migration. One probe at a time (advisory lock); a failed probe re-opens with a fresh cooldown.
 *  - diagnose_failures handler: acts safely, once per job (`diagnosis.job` audit row):
 *      auth          → account RECONNECT (bumps permission_epoch ⇒ pending approvals die) + human task `account_reconnect`; never requeued
 *      rate_limit    → provider backoff window + requeue of SAFE kinds after it
 *      provider_outage → breaker failure + requeue of SAFE kinds after the cooldown
 *      storage       → pause heavy kinds for a while + requeue later
 *      data/unknown  → human queue (`human_task`, no handler ⇒ never claimed by the Runner)
 *      ambiguous     → NEVER retried: human task; publications are resolved by reconcile (authoritative readback) only.
 *    A requeue is a NEW job (logicalId `requeue:<jobId>`) — and for `publish` only when the outbox proves nothing was sent.
 */
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { ConflictError, enqueue } from '../../engines/orchestrator/tasks.js';
import { transitionAccount } from '../../engines/account-lifecycle/lifecycle.js';
import type { Handler, Schedule } from './runner.js';

/** Job kinds consumed by OTHER principals (human operator, evidence signer, release approver). The Runner must never register them. */
export const EXTERNAL_KINDS = ['human_task', 'qa_review_request', 'release_approval_request'] as const;

export type FailureClass = 'auth' | 'rate_limit' | 'provider_outage' | 'storage' | 'ambiguous' | 'data' | 'unclassified';

export function classifyFailure(i: { state?: string; error?: string | null; outboxState?: string | null }): FailureClass {
  const e = (i.error ?? '').toLowerCase();
  if (i.state === 'UNKNOWN_REMOTE' || i.state === 'QUARANTINED' || (i.outboxState && ['IN_FLIGHT', 'UNKNOWN_REMOTE', 'ACKNOWLEDGED'].includes(i.outboxState))
    || /outcome unknown|unknown_remote|lease expired/.test(e)) return 'ambiguous';
  if (/enospc|storage reserve|reserve breach|no space left|storageerror/.test(e)) return 'storage';
  if (/:(auth|permission):|token_unavailable|token_expired|token expired|\b401\b|\b190\b|reconnect/.test(e)) return 'auth';
  if (/rate_limit|rate limit|\b429\b|:quota:|quota/.test(e)) return 'rate_limit';
  if (/:transient:|\b50[0-4]\b|timeout|timed out|econnre|etimedout|enotfound|circuit_open|unavailable|bad gateway|outage/.test(e)) return 'provider_outage';
  if (/invalid|schema|validation|missing|not found|violates|constraint|payload needs|mismatch|not_visible|routing_denied|denied|critic rejected|human review/.test(e)) return 'data';
  return 'unclassified';
}

// ------------------------------------------------------------------------------------------------ human queue
/** A task for a human / other principal. Kind has no Runner handler on purpose; idempotent per (type, subject, epoch). */
export async function humanTask(pool: Pool, tenantId: string, brandId: string | null, t: { type: string; subject: string; detail: Record<string, unknown>; epoch?: number; kind?: (typeof EXTERNAL_KINDS)[number] }): Promise<{ created: boolean; jobId: string | null }> {
  try {
    const r = await enqueue(pool, { tenantId, brandId }, { kind: t.kind ?? 'human_task', operation: `human.${t.type}`, logicalId: `${t.type}:${t.subject}`, revision: 1 + (t.epoch ?? 0),
      payload: { type: t.type, subject: t.subject, ...t.detail }, autonomyClass: 'A3', maxAttempts: 1 });
    return { created: r.created, jobId: r.job.id };
  } catch (e) {
    if (!(e instanceof ConflictError)) throw e;                    // same task already open with other details: keep the first, record the new evidence as an audit note
    await withScope(pool, { tenantId }, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'diagnosis','human_task.note','human_task',$3,$4)`, [tenantId, brandId, `${t.type}:${t.subject}`, JSON.stringify(t.detail)]));
    return { created: false, jobId: null };
  }
}

/**
 * WP-4 / ADR-025: a publication whose outcome is STILL unclear after the account-hold window (UNCLEAR_HOLD_MS, the same age at which
 * preflight lifts the hold) becomes ONE human task, idempotent per publication. An ambiguous post therefore never silently blocks an
 * account and never silently disappears. Returns true only when the task was newly created.
 */
export async function escalateUnclearPublication(pool: Pool, tenantId: string, p: { id: string; brand_id: string; state: string; dispatched_at: Date | string | null; provider?: string; platform?: string }, why: string, holdMs: number, now = Date.now()): Promise<boolean> {
  if (p.state !== 'UNKNOWN_REMOTE' || !p.dispatched_at || now - new Date(p.dispatched_at).getTime() < holdMs) return false;
  const t = await humanTask(pool, tenantId, p.brand_id, { type: 'publication_outcome_unclear', subject: p.id,
    detail: { publicationId: p.id, provider: p.provider ?? null, platform: p.platform ?? null, dispatchedAt: new Date(p.dispatched_at).toISOString(),
      decide: 'check the account on the platform: post exists → confirm; no post → withdraw (operator console: WP-2)' } });
  return t.created;
}

/** Auth failure on an account → RECONNECT (bumps permission_epoch: pending approvals die) + a human reconnect task. Safe to call repeatedly. */
export async function reconnectAccount(pool: Pool, tenantId: string, brandId: string | null, accountId: string, why: string, jobId?: string): Promise<string> {
  const r = await withScope(pool, { tenantId }, async c => transitionAccount(c, { accountId, to: 'RECONNECT', actor: 'diagnosis', reason: why.slice(0, 200) }).then(x => x.to as string, e => `skip:${(e as { code?: string }).code ?? 'err'}`));
  // one task per loss: the epoch (bumped by every RECONNECT) is the task revision, so a SECOND loss after a closed task raises a new task
  const epoch = (await withScope(pool, { tenantId }, c => c.query(`SELECT permission_epoch FROM oge.account_registry WHERE id=$1`, [accountId]))).rows[0]?.permission_epoch ?? 0;
  await humanTask(pool, tenantId, brandId, { type: 'account_reconnect', subject: accountId, epoch: Number(epoch), detail: { accountId, jobId: jobId ?? null, error: why.slice(0, 300), note: 'permission_epoch bumped: pending approvals for this account are void, re-release after reconnect' } });
  return r;
}

// ------------------------------------------------------------------------------------------------ circuit breaker
export interface BreakerOptions { threshold?: number; windowMs?: number; cooldownMs?: number; probeTimeoutMs?: number; clock?: () => Date }
export type BreakerState = 'closed' | 'open' | 'half_open';
export type Admission = { allow: true; probe: boolean } | { allow: false; retryAfterMs: number; state: BreakerState };
interface Ev { id: number; action: string; t: number; until?: number }

export class CircuitBreaker {
  private threshold: number; private windowMs: number; private cooldownMs: number; private probeTimeoutMs: number; private clock: () => Date;
  constructor(private pool: Pool, private tenantId: string, o: BreakerOptions = {}) {
    this.threshold = o.threshold ?? 3; this.windowMs = o.windowMs ?? 10 * 60_000; this.cooldownMs = o.cooldownMs ?? 60_000; this.probeTimeoutMs = o.probeTimeoutMs ?? 30_000; this.clock = o.clock ?? (() => new Date());
  }
  private async events(c: Client, provider: string): Promise<Ev[]> {
    const r = await c.query(`SELECT id, action, detail FROM oge.audit_events WHERE action LIKE 'circuit.%' AND object_type='provider' AND object_id=$1 ORDER BY id DESC LIMIT 200`, [provider]);
    return r.rows.map(x => ({ id: Number(x.id), action: String(x.action).slice(8), t: Number(x.detail?.t ?? 0), ...(x.detail?.until !== undefined && { until: Number(x.detail.until) }) })).reverse();
  }
  private emit(c: Client, provider: string, action: string, detail: Record<string, unknown>) {
    return c.query(`INSERT INTO oge.audit_events(tenant_id, actor, action, object_type, object_id, detail) VALUES ($1,'breaker',$2,'provider',$3,$4)`, [this.tenantId, `circuit.${action}`, provider, JSON.stringify({ t: this.clock().getTime(), ...detail })]);
  }
  private derive(evs: Ev[], now: number): { state: BreakerState; retryAfterMs: number; probing: boolean; failures: number } {
    let lastCtl: Ev | undefined; let lastReset = 0; let backoff: Ev | undefined;
    for (const e of evs) { if (['open', 'close', 'probe'].includes(e.action)) lastCtl = e; if (['close', 'success'].includes(e.action)) lastReset = e.id; if (e.action === 'backoff') backoff = e; }
    const failures = evs.filter(e => e.action === 'failure' && e.id > lastReset && now - e.t <= this.windowMs).length;
    if (backoff?.until && backoff.until > now) return { state: 'open', retryAfterMs: backoff.until - now, probing: false, failures };
    if (!lastCtl || lastCtl.action === 'close') return { state: 'closed', retryAfterMs: 0, probing: false, failures };
    if (lastCtl.action === 'probe') return now - lastCtl.t < this.probeTimeoutMs ? { state: 'half_open', retryAfterMs: this.probeTimeoutMs - (now - lastCtl.t), probing: true, failures } : { state: 'half_open', retryAfterMs: 0, probing: false, failures };
    const left = this.cooldownMs - (now - lastCtl.t);
    return left > 0 ? { state: 'open', retryAfterMs: left, probing: false, failures } : { state: 'half_open', retryAfterMs: 0, probing: false, failures };
  }
  async state(provider: string): Promise<BreakerState> {
    return withScope(this.pool, { tenantId: this.tenantId }, async c => this.derive(await this.events(c, provider), this.clock().getTime()).state);
  }
  /** Ask before a provider call. half-open admits exactly ONE probe at a time. */
  async admit(provider: string): Promise<Admission> {
    return withScope(this.pool, { tenantId: this.tenantId }, async c => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 11))`, [`${this.tenantId}:${provider}`]);
      const now = this.clock().getTime(); const d = this.derive(await this.events(c, provider), now);
      if (d.state === 'closed') return { allow: true as const, probe: false };
      if (d.state === 'half_open' && !d.probing) { await this.emit(c, provider, 'probe', {}); return { allow: true as const, probe: true };  }
      return { allow: false as const, retryAfterMs: Math.max(1000, d.retryAfterMs), state: d.state };
    });
  }
  async recordFailure(provider: string, reason: string): Promise<BreakerState> {
    return withScope(this.pool, { tenantId: this.tenantId }, async c => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 11))`, [`${this.tenantId}:${provider}`]);
      const now = this.clock().getTime(); const before = this.derive(await this.events(c, provider), now);
      await this.emit(c, provider, 'failure', { reason: reason.slice(0, 160) });
      if (before.state === 'half_open' || before.failures + 1 >= this.threshold) { if (before.state !== 'open') await this.emit(c, provider, 'open', { reason: reason.slice(0, 160) }); return 'open' as const; }
      return before.state;
    });
  }
  async recordSuccess(provider: string): Promise<void> {
    await withScope(this.pool, { tenantId: this.tenantId }, async c => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 11))`, [`${this.tenantId}:${provider}`]);
      const d = this.derive(await this.events(c, provider), this.clock().getTime());
      if (d.state !== 'closed') await this.emit(c, provider, 'close', {}); else if (d.failures > 0) await this.emit(c, provider, 'success', {});
    });
  }
  /** Provider told us to back off (rate limit): no calls until the window ends; not an outage (no failure counted). */
  async backoff(provider: string, ms: number): Promise<void> {
    await withScope(this.pool, { tenantId: this.tenantId }, c => this.emit(c, provider, 'backoff', { until: this.clock().getTime() + ms }));
  }
}

/** Decorator-style guard for a provider call: admits, runs, records. `classify` decides whether a result counts as an outage signal. */
export async function guarded<T>(b: CircuitBreaker, provider: string, run: () => Promise<T>, isOutage: (r: T) => string | null): Promise<{ ok: true; value: T } | { ok: false; retryAfterMs: number }> {
  const a = await b.admit(provider); if (!a.allow) return { ok: false, retryAfterMs: a.retryAfterMs };
  let value: T;
  try { value = await run(); } catch (e) { await b.recordFailure(provider, `threw: ${String((e as Error).message)}`); throw e; }
  const bad = isOutage(value); if (bad) await b.recordFailure(provider, bad); else await b.recordSuccess(provider);
  return { ok: true, value };
}

// ------------------------------------------------------------------------------------------------ heavy-work pause (storage)
export async function pauseHeavy(pool: Pool, tenantId: string, ms: number, reason: string, now = new Date()): Promise<void> {
  await withScope(pool, { tenantId }, c => c.query(`INSERT INTO oge.audit_events(tenant_id, actor, action, object_type, object_id, detail) VALUES ($1::uuid,'diagnosis','runtime.pause_heavy','tenant',$1::text,$2)`, [tenantId, JSON.stringify({ until: now.getTime() + ms, reason: reason.slice(0, 200) })]));
}
export async function heavyPausedUntil(pool: Pool, tenantId: string): Promise<number> {
  const r = await withScope(pool, { tenantId }, c => c.query(`SELECT detail->>'until' AS u FROM oge.audit_events WHERE action='runtime.pause_heavy' ORDER BY id DESC LIMIT 1`));
  return r.rows[0] ? Number(r.rows[0].u) : 0;
}

// ------------------------------------------------------------------------------------------------ diagnose_failures
/** Kinds whose work is idempotent / re-derivable, so a NEW job after a transient fault is safe. `publish` has its own outbox proof below. */
export const SAFE_REQUEUE: ReadonlySet<string> = new Set(['brief_draft', 'prompt_compile', 'generation_plan', 'edit_assemble', 'qa_independent', 'release_prepare', 'analytics_collect', 'commerce_reconcile', 'planner_tick', 'planner_brand',
  'production_tick', 'research_plan', 'research_run', 'research_fetch', 'research_analyze', 'learning_evaluate', 'kpi_snapshot', 'storage_health', 'generation_tick']);

export interface DiagnosisDeps { breaker: CircuitBreaker; clock?: () => Date; rateLimitBackoffMs?: number; storagePauseMs?: number; batch?: number }

export function diagnosisHandlers(d: DiagnosisDeps): Record<string, Handler> {
  const clock = d.clock ?? (() => new Date());
  const diagnose_failures: Handler = async ({ pool, lease }) => {
    const T = { tenantId: lease.tenantId };
    const jobs = (await withScope(pool, T, c => c.query(`SELECT j.id, j.brand_id, j.kind, j.state, j.last_error, j.payload, j.autonomy_class, j.attempts,
         (SELECT o.state FROM oge.outbox o WHERE o.job_id=j.id ORDER BY o.created_at DESC LIMIT 1) AS outbox_state
       FROM oge.jobs j WHERE j.state IN ('FAILED_TERMINAL','DEAD_LETTER','UNKNOWN_REMOTE','QUARANTINED') AND j.kind <> ALL($1)
         AND NOT EXISTS (SELECT 1 FROM oge.audit_events a WHERE a.action IN ('diagnosis.job','diagnosis.claim') AND a.object_id=j.id::text)
       ORDER BY j.updated_at LIMIT $2`, [EXTERNAL_KINDS as unknown as string[], d.batch ?? 100]))).rows;
    const out: Record<string, number> = {};
    for (const j of jobs) { try {
      // atomic claim BEFORE acting (two overlapping diagnose runs double-acted, e.g. 2 backoffs for 1 job): advisory xact lock +
      // re-check + durable claim row in ONE transaction; the loser sees the claim and skips.
      const claimed = await withScope(pool, T, async c => {
        if (!(await c.query(`SELECT pg_try_advisory_xact_lock(hashtextextended($1, 7319)) AS ok`, [j.id])).rows[0].ok) return false;
        if ((await c.query(`SELECT 1 FROM oge.audit_events WHERE action IN ('diagnosis.claim','diagnosis.job') AND object_id=$1 LIMIT 1`, [String(j.id)])).rowCount) return false;
        await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'diagnosis','diagnosis.claim','job',$3,'{}')`, [lease.tenantId, j.brand_id, String(j.id)]);
        return true;
      });
      if (!claimed) continue;
      const cls = classifyFailure({ state: j.state, error: j.last_error, outboxState: j.outbox_state });
      const p = (j.payload ?? {}) as { manifestId?: string; accountId?: string; publicationId?: string };
      let accountId: string | null = p.accountId ?? null; let provider: string | null = /\[provider=([a-z0-9_-]+)\]/.exec(j.last_error ?? '')?.[1] ?? null; let pubState: string | null = null;
      if (p.manifestId) {
        const m = (await withScope(pool, T, c => c.query(`SELECT canonical::jsonb->>'accountId' AS a, canonical::jsonb->>'provider' AS pv, (SELECT state FROM oge.publications WHERE manifest_id=$1) AS ps FROM oge.publication_manifests WHERE id=$1`, [p.manifestId]))).rows[0];
        accountId = accountId ?? m?.a ?? null; provider = provider ?? m?.pv ?? null; pubState = m?.ps ?? null;
      }
      const action: string[] = [];
      const requeue = async (delayMs: number) => {
        const n = ((j.payload as { _diag?: { n?: number } } | null)?._diag?.n ?? 0) + 1;
        const r = await enqueue(pool, { tenantId: lease.tenantId, brandId: j.brand_id }, { kind: j.kind, operation: `diagnosis.requeue.${j.kind}`, logicalId: `requeue:${j.id}`, revision: 1, payload: { ...(j.payload as object), _diag: { from: j.id, n } },
          autonomyClass: j.autonomy_class, runAfter: new Date(clock().getTime() + delayMs), maxAttempts: 5 });
        action.push(r.created ? `requeued+${delayMs}ms` : 'requeue_exists');
      };
      const publishSafe = j.kind === 'publish' && /not_sent|routing_denied|circuit_open/.test(j.last_error ?? '') && (!j.outbox_state || j.outbox_state === 'PENDING') && (pubState === 'RELEASED' || pubState === 'LOCAL_SCHEDULED');
      const requeues = (j.payload as { _diag?: { n?: number } } | null)?._diag?.n ?? 0;   // a requeued job that fails again goes to a human, never in a loop
      const canRequeue = requeues < 2 && ((SAFE_REQUEUE.has(j.kind) && cls !== 'ambiguous') || publishSafe);
      const qpub = j.kind === 'publish' && j.state === 'QUARANTINED' && p.publicationId ? (await withScope(pool, T, c => c.query(`SELECT state, remote_id, observed_visibility, observed_labels FROM oge.publications WHERE id=$1`, [p.publicationId]))).rows[0] : null;
      if (qpub && qpub.state === 'QUARANTINED') {
        // G2: ONE operator task per quarantined publication (consumer: engines/publishing-engine/quarantine.ts via the oge_operator role); replaces the generic ambiguous-write task
        await humanTask(pool, lease.tenantId, j.brand_id, { type: 'publication_quarantine', subject: p.publicationId!, detail: { publicationId: p.publicationId, jobId: j.id, remoteId: qpub.remote_id ?? null, observedVisibility: qpub.observed_visibility ?? null, observedLabels: qpub.observed_labels ?? null,
          rule: 'effect exists exactly once; confirm (with observed evidence) or withdraw via the operator role; never automatic, nothing is deleted' } }); action.push('human_task:publication_quarantine');
      } else if (cls === 'ambiguous') {
        await humanTask(pool, lease.tenantId, j.brand_id, { type: 'ambiguous_external_write', subject: j.id, detail: { jobId: j.id, kind: j.kind, state: j.state, outbox: j.outbox_state, error: j.last_error, rule: 'never retried; resolve by authoritative readback / operator' } }); action.push('human_task');
      } else if (cls === 'auth') {
        if (accountId) {
          action.push(`account:${await reconnectAccount(pool, lease.tenantId, j.brand_id, accountId, `auth failure on job ${j.id}: ${j.last_error ?? ''}`, j.id)}`, 'human_task:reconnect');
        } else { await humanTask(pool, lease.tenantId, j.brand_id, { type: 'auth_unknown_account', subject: j.id, detail: { jobId: j.id, error: j.last_error } }); action.push('human_task:auth_unknown_account'); }
      } else if (cls === 'rate_limit') {
        const ms = d.rateLimitBackoffMs ?? 15 * 60_000; if (provider) await d.breaker.backoff(provider, ms);
        if (canRequeue) await requeue(ms); else { await humanTask(pool, lease.tenantId, j.brand_id, { type: 'rate_limited_job', subject: j.id, detail: { jobId: j.id, error: j.last_error } }); action.push('human_task'); }
      } else if (cls === 'provider_outage') {
        if (provider) { const s = await d.breaker.recordFailure(provider, `diagnosis: job ${j.id}`); action.push(`breaker:${s}`); }
        if (canRequeue) await requeue(60_000); else { await humanTask(pool, lease.tenantId, j.brand_id, { type: 'provider_outage_job', subject: j.id, detail: { jobId: j.id, error: j.last_error } }); action.push('human_task'); }
      } else if (cls === 'storage') {
        await pauseHeavy(pool, lease.tenantId, d.storagePauseMs ?? 30 * 60_000, j.last_error ?? 'storage', clock()); action.push('pause_heavy');
        if (canRequeue) await requeue(d.storagePauseMs ?? 30 * 60_000); else { await humanTask(pool, lease.tenantId, j.brand_id, { type: 'storage_job', subject: j.id, detail: { jobId: j.id, error: j.last_error } }); action.push('human_task'); }
      } else { await humanTask(pool, lease.tenantId, j.brand_id, { type: cls === 'data' ? 'data_error' : 'unclassified_failure', subject: j.id, detail: { jobId: j.id, kind: j.kind, error: j.last_error } }); action.push('human_task'); }
      await withScope(pool, T, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'diagnosis','diagnosis.job','job',$3,$4)`, [lease.tenantId, j.brand_id, j.id, JSON.stringify({ class: cls, kind: j.kind, state: j.state, actions: action, provider, accountId })]));
      out[cls] = (out[cls] ?? 0) + 1;
    } catch (e) {   // a poison job must never block the rest of the queue: record it once and move on
      await withScope(pool, T, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'diagnosis','diagnosis.job','job',$3,$4)`, [lease.tenantId, j.brand_id, j.id, JSON.stringify({ class: 'diagnosis_error', error: String((e as Error).message).slice(0, 200) })]));
      out.diagnosis_error = (out.diagnosis_error ?? 0) + 1;
    } }
    return { ok: true, result: { diagnosed: jobs.length, classes: out } };
  };
  diagnose_failures.tenantOnly = true;
  return { diagnose_failures };
}
export const diagnosisSchedules = (): Schedule[] => [{ name: 'diagnose-5m', everyMs: 5 * 60_000, kind: 'diagnose_failures', operation: 'diagnosis', autonomyClass: 'A1' }];
