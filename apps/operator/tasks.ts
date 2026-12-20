/**
 * WP-2: operator resolution of the human-task types that have no dedicated engine path (register T31: "9 task types without a console
 * command"). Runs on the oge_operator role. Three acts, each audited with the operator's name and note, none deletes anything:
 *   showTask   — the task and what it points at (failed job + outbox state, account state, brief + measured QC), read-only;
 *   retryJob   — for transient-failure tasks (rate limit, provider outage, storage, data, unclassified): ONE new job with the same
 *                payload, ONLY for kinds whose work is idempotent/re-derivable and only when no external effect was started (no outbox row
 *                beyond PENDING). External writes are never retried from here;
 *   qcRegenerate — for qc_failed_review: one more generation for an APPROVED brief (same job key convention as the production line,
 *                so it can never double up with the system's own regeneration);
 *   closeTask  — closes the task (resolved | dismissed) with a note. Refused for types that have their own decision path (approval, QA,
 *                quarantine, unclear outcome) and for account_reconnect until the account is reconnected (OAUTH_CONNECTED or later), or —
 *                dismissed only — given up for good (REVOKED / BLOCKED_POLICY): a reconnect is closed by reconnecting, not by acknowledging.
 * Closing claims the task (claimIn) and moves it to SUCCEEDED in the SAME transaction as the audit row, so a task is acted on exactly once.
 */
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { claimIn, enqueue, transitionIn } from '../../engines/orchestrator/tasks.js';
import { SAFE_REQUEUE } from '../worker/diagnosis.js';

export class TaskError extends Error { constructor(public code: string, msg?: string) { super(msg ?? code); this.name = 'TaskError'; } }

/** Types decided elsewhere (their own audited path); closing them here would skip that decision. */
export const DEDICATED = new Set(['release_approval', 'qa_review', 'publication_quarantine', 'publication_outcome_unclear']);
/** Tasks raised for a transient failure of a job that may be re-run (apps/worker/diagnosis.ts). */
export const RETRYABLE = new Set(['rate_limited_job', 'provider_outage_job', 'storage_job', 'data_error', 'unclassified_failure']);
/** Kinds whose work is idempotent / re-derivable: the SAME list diagnosis uses for its own automatic requeue (imported, cannot drift). */
const SAFE_KINDS = SAFE_REQUEUE;
/** Account states that mean "reconnected" (a reauth lands in OAUTH_CONNECTED and climbs back to ACTIVE through onboarding). */
const RECONNECTED = new Set(['OAUTH_CONNECTED', 'PROFILE_VERIFIED', 'READY_FOR_PILOT', 'ACTIVE']);
/** Account states that are given up for good: the reconnect task may only be DISMISSED (with a note), never resolved. */
const GIVEN_UP = new Set(['REVOKED', 'BLOCKED_POLICY']);

interface TaskRow { id: string; brand_id: string | null; state: string; type: string; subject: string; payload: Record<string, unknown>; created_at: Date }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function openTask(pool: Pool, tenant: { tenantId: string }, taskId: string): Promise<TaskRow> {
  if (!UUID.test(taskId)) throw new TaskError('bad_task_id');
  const r = (await withScope(pool, tenant, c => c.query(`SELECT id, brand_id, state, payload, created_at FROM oge.jobs WHERE id=$1 AND kind='human_task'`, [taskId]))).rows[0];
  if (!r) throw new TaskError('task_not_found', 'no human task with that id');
  if (['SUCCEEDED', 'FAILED_TERMINAL', 'CANCELED_CONFIRMED', 'DEAD_LETTER'].includes(r.state)) throw new TaskError('task_closed', `task is ${r.state}`);
  return { id: r.id, brand_id: r.brand_id, state: r.state, type: String(r.payload?.type ?? ''), subject: String(r.payload?.subject ?? ''), payload: r.payload ?? {}, created_at: r.created_at };
}

/** The task's own scope: brand session when the task belongs to a brand (brand-strict tables are only visible there). */
const scopeOf = (tenant: { tenantId: string }, t: TaskRow) => (t.brand_id ? { tenantId: tenant.tenantId, brandId: t.brand_id } : { tenantId: tenant.tenantId });
const checkActor = (operator: string, note: string, min = 10) => {
  if ((operator ?? '').trim().length < 2) throw new TaskError('operator_required');
  if (typeof note !== 'string' || note.trim().length < min) throw new TaskError('note_required', `a note (>= ${min} chars) saying what you checked is required`);
};

/** Claim + audit + SUCCEEDED in one transaction (the task is acted on once; a failure leaves it open). */
async function closeIn(c: Client, t: TaskRow, operator: string, detail: Record<string, unknown>) {
  const lease = await claimIn(c, `operator:${operator}`, 60_000, ['human_task'], { jobId: t.id });
  if (!lease) throw new TaskError('task_taken', 'task was claimed or closed meanwhile');
  await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'operator.task_resolved','human_task',$4,$5::jsonb)`,
    [lease.tenantId, t.brand_id, `operator:${operator}`, t.id, JSON.stringify({ type: t.type, subject: t.subject, ...detail })]);
  await transitionIn(c, lease, 'RUNNING'); await transitionIn(c, lease, 'SUCCEEDED', { result: { resolvedBy: operator, ...detail } });
}

export async function showTask(pool: Pool, tenant: { tenantId: string }, taskId: string) {
  const t = await openTask(pool, tenant, taskId);
  return withScope(pool, scopeOf(tenant, t), async c => {
    const job = UUID.test(t.subject) ? (await c.query(`SELECT j.id, j.kind, j.state, j.attempts, j.last_error, j.brand_id,
        (SELECT o.state FROM oge.outbox o WHERE o.job_id=j.id ORDER BY o.created_at DESC LIMIT 1) AS outbox_state FROM oge.jobs j WHERE j.id=$1`, [t.subject])).rows[0] ?? null : null;
    const account = t.type === 'account_reconnect' && UUID.test(t.subject) ? (await c.query(`SELECT id, platform, provider_subject_id, status, permission_epoch FROM oge.account_registry WHERE id=$1`, [t.subject])).rows[0] ?? null : null;
    const brief = t.type === 'qc_failed_review' && UUID.test(t.subject) ? (await c.query(`SELECT id, status, hypothesis FROM oge.creative_briefs WHERE id=$1`, [t.subject])).rows[0] ?? null : null;
    const qc = brief ? (await c.query(`SELECT detail FROM oge.audit_events WHERE action='production.edit_assembled' AND object_type='creative_brief' AND object_id=$1 ORDER BY id`, [t.subject])).rows.map(r => r.detail) : [];
    const store = t.type === 'shopify_token_invalid' && UUID.test(t.subject) ? (await c.query(`SELECT id, shop_domain FROM oge.store_connections WHERE id=$1`, [t.subject])).rows[0] ?? null : null;
    return { task: { id: t.id, type: t.type, subject: t.subject, state: t.state, createdAt: t.created_at, detail: t.payload }, job, account, brief, qc, store,
      options: optionsFor(t.type) };
  });
}

export function optionsFor(type: string): string[] {
  if (DEDICATED.has(type)) return ['dedicated path (see `tasks`)'];
  const o: string[] = [];
  if (RETRYABLE.has(type)) o.push('task-retry');
  if (type === 'qc_failed_review') o.push('qc-regenerate');
  o.push(type === 'account_reconnect' ? 'task-close (only after the account is reconnected; dismissed if REVOKED)' : 'task-close');
  return o;
}

/** One new job with the failed job's payload (no external effect was started). Closes the task in the same act. */
export async function retryJob(pool: Pool, tenant: { tenantId: string }, taskId: string, a: { operator: string; note: string }): Promise<{ newJobId: string; created: boolean }> {
  checkActor(a.operator, a.note); const t = await openTask(pool, tenant, taskId);
  if (!RETRYABLE.has(t.type)) throw new TaskError('not_retryable_type', `${t.type} is not a transient-failure task`);
  const j = (await withScope(pool, scopeOf(tenant, t), c => c.query(`SELECT j.id, j.brand_id, j.kind, j.state, j.payload, j.autonomy_class,
      (SELECT count(*)::int FROM oge.outbox o WHERE o.job_id=j.id AND o.state <> 'PENDING') AS effects FROM oge.jobs j WHERE j.id=$1`, [t.subject]))).rows[0];
  if (!j) throw new TaskError('job_not_found');
  if (!SAFE_KINDS.has(j.kind)) throw new TaskError('kind_not_safe', `${j.kind} is not idempotent; resolve it by readback, not by re-running`);
  if (j.effects > 0) throw new TaskError('external_effect_started', 'the failed job started an external effect; never re-run');
  if (!['FAILED_TERMINAL', 'DEAD_LETTER'].includes(j.state)) throw new TaskError('job_not_failed', `job is ${j.state}`);
  // deterministic payload (no note, no time): re-running this command after a crash finds the same job instead of conflicting
  const { _diag: _d, _operatorRetry: _o, ...base } = (j.payload ?? {}) as Record<string, unknown>;
  const r = await enqueue(pool, { tenantId: tenant.tenantId, brandId: j.brand_id }, { kind: j.kind, operation: `operator.retry.${j.kind}`, logicalId: `operator-retry:${j.id}`, revision: 1,
    payload: { ...base, _operatorRetry: { from: j.id, task: t.id } }, autonomyClass: j.autonomy_class, maxAttempts: 3 });
  await withScope(pool, scopeOf(tenant, t), c => closeIn(c, t, a.operator.trim(), { outcome: 'retried', note: a.note.trim(), failedJobId: j.id, newJobId: r.job.id }));
  return { newJobId: r.job.id, created: r.created };
}

/** qc_failed_review: one more generation for the brief (approved briefs only), keyed like the production line's own regeneration. */
export async function qcRegenerate(pool: Pool, tenant: { tenantId: string }, taskId: string, a: { operator: string; note: string }): Promise<{ jobId: string; attempt: number; created: boolean }> {
  checkActor(a.operator, a.note); const t = await openTask(pool, tenant, taskId);
  if (t.type !== 'qc_failed_review') throw new TaskError('not_qc_task');
  if (!t.brand_id) throw new TaskError('task_without_brand');
  const S = { tenantId: tenant.tenantId, brandId: t.brand_id };
  const { status, regens } = await withScope(pool, S, async c => ({
    status: (await c.query(`SELECT status FROM oge.creative_briefs WHERE id=$1`, [t.subject])).rows[0]?.status as string | undefined,
    regens: (await c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action='production.generation_planned' AND object_type='creative_brief' AND object_id=$1`, [t.subject])).rows[0].n as number }));
  if (status !== 'approved') throw new TaskError('brief_not_approved', `brief is ${status ?? 'missing'}`);
  const attempt = regens + 1;
  const r = await enqueue(pool, S, { kind: 'generation_plan', operation: 'production.generation_plan', logicalId: `generation_plan:${t.subject}:r${attempt}`, revision: 1, payload: { briefId: t.subject, attempt }, autonomyClass: 'A1', maxAttempts: 8 });
  await withScope(pool, S, c => closeIn(c, t, a.operator.trim(), { outcome: 'regenerate', note: a.note.trim(), generationJobId: r.job.id, attempt }));
  return { jobId: r.job.id, attempt, created: r.created };
}

export async function closeTask(pool: Pool, tenant: { tenantId: string }, taskId: string, a: { operator: string; outcome: 'resolved' | 'dismissed'; note: string }): Promise<{ closed: true }> {
  const t = await openTask(pool, tenant, taskId);
  checkActor(a.operator, a.note, t.type === 'ambiguous_external_write' ? 20 : 10);
  if (a.outcome !== 'resolved' && a.outcome !== 'dismissed') throw new TaskError('bad_outcome');
  if (DEDICATED.has(t.type)) throw new TaskError('dedicated_path', `${t.type} is decided through its own command (see \`tasks\`)`);
  await withScope(pool, scopeOf(tenant, t), async c => {
    if (t.type === 'account_reconnect') {
      const st = (await c.query(`SELECT status FROM oge.account_registry WHERE id=$1`, [t.subject])).rows[0]?.status as string | undefined;
      const ok = a.outcome === 'resolved' ? RECONNECTED.has(st ?? '') : RECONNECTED.has(st ?? '') || GIVEN_UP.has(st ?? '');
      if (!ok) throw new TaskError('account_not_reconnected', `account is ${st ?? 'missing'}: reconnect it (OAuth) first${a.outcome === 'dismissed' ? ', or give it up (REVOKED)' : ''}; the task closes after that`);
    }
    await closeIn(c, t, a.operator.trim(), { outcome: a.outcome, note: a.note.trim() });
  });
  return { closed: true };
}
