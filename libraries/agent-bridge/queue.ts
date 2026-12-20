/**
 * Agent bridge queue (ADR-031, migration 0050). All access goes through the app role inside withScope (RLS, strict brand scope);
 * the daily credit cap is set by the operator role only. Claims are serialised per brand by a transaction advisory lock so two
 * runners can never both pass the cap check.
 */
import type pg from 'pg';
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { checkContract, type ContractCheck, type TaskContract } from './contract.js';
import { ContractError } from './validate.js';

export type TaskStatus = 'queued' | 'claimed' | 'running' | 'done' | 'failed' | 'cancelled';
export type Executor = 'codex' | 'claude' | 'human';
export interface TaskRow {
  id: string; tenant_id: string; brand_id: string; task_type: string; owner: Executor; created_by: string; contract: TaskContract;
  idempotency_key: string; dry_run: boolean; output_dir: string; status: TaskStatus; estimated_credits: string; max_credits: string;
  spent_credits: string; attempts: number; max_attempts: number; last_error: string | null; needs_human: boolean;
  not_before: Date | null; claimed_by: string | null; claimed_at: Date | null; lease_until: Date | null; created_at: Date;
}
export interface BrandScope { tenantId: string; brandId: string }

export async function brandIdForSlug(pool: Pool, tenantId: string, slug: string): Promise<string> {
  const r = await withScope(pool, { tenantId }, c => c.query<{ id: string }>('SELECT id FROM oge.brands WHERE slug=$1', [slug]));
  if (!r.rows[0]) throw new ContractError(`brand ${slug} is not onboarded in this tenant (scripts/brand-onboard.ts)`);
  return r.rows[0].id;
}

export type EnqueueResult = { status: 'queued'; taskId: string; warnings: string[] } | { status: 'duplicate'; taskId: string; existingStatus: TaskStatus; warnings: string[] };

/** Validates and inserts a task. The same brand + type + inputs + dry_run is never queued twice while a twin is live, done or spend-uncertain. */
export async function enqueue(pool: Pool, tenantId: string, raw: unknown, opts: { brandsDir?: string } = {}): Promise<EnqueueResult> {
  const chk: ContractCheck = checkContract(raw, opts);
  const c = chk.contract;
  const brandId = await brandIdForSlug(pool, tenantId, c.brand);
  return withScope(pool, { tenantId, brandId }, async q => {
    const ins = await q.query<{ id: string }>(`INSERT INTO oge.agent_tasks(id, tenant_id, brand_id, contract_version, task_type, owner, created_by, contract, contract_sha256,
        idempotency_key, dry_run, output_dir, estimated_credits, max_credits, max_attempts)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (tenant_id, brand_id, idempotency_key) WHERE status IN ('queued','claimed','running','done') OR needs_human DO NOTHING RETURNING id`,
      [c.task_id, tenantId, brandId, c.contract_version, c.task_type, c.owner, c.created_by, JSON.stringify(c), chk.contractSha256, chk.idempotencyKey,
        c.dry_run, c.output_dir, c.budget.estimated_credits, c.budget.max_credits, c.max_attempts ?? 3]);
    if (ins.rows[0]) return { status: 'queued', taskId: ins.rows[0].id, warnings: chk.warnings };
    const ex = await q.query<{ id: string; status: TaskStatus }>(`SELECT id, status FROM oge.agent_tasks WHERE brand_id=$1 AND idempotency_key=$2
      AND (status IN ('queued','claimed','running','done') OR needs_human) LIMIT 1`, [brandId, chk.idempotencyKey]);
    if (!ex.rows[0]) throw new Error('idempotency conflict without a visible twin');
    return { status: 'duplicate', taskId: ex.rows[0].id, existingStatus: ex.rows[0].status, warnings: chk.warnings };
  });
}

/** Operator act (oge_operator pool, tenant session): set the brand's daily credit cap. */
export async function setDailyCap(operatorPool: Pool, tenantId: string, brandId: string, cap: number): Promise<void> {
  await withScope(operatorPool, { tenantId }, c => c.query(`INSERT INTO oge.agent_brand_budgets(tenant_id, brand_id, daily_credit_cap) VALUES ($1,$2,$3)
    ON CONFLICT (tenant_id, brand_id) DO UPDATE SET daily_credit_cap=EXCLUDED.daily_credit_cap, updated_at=now()`, [tenantId, brandId, cap]));
}

/** Credits committed today (brand timezone) by real tasks: reserved max for in-flight tasks, actual spend for finished ones. */
export async function creditsCommittedToday(q: Client, brandId: string): Promise<number> {
  const r = await q.query<{ n: string }>(`SELECT coalesce(sum(CASE WHEN t.status IN ('claimed','running') THEN t.max_credits ELSE t.spent_credits END),0) AS n
    FROM oge.agent_tasks t JOIN oge.brands b ON b.tenant_id=t.tenant_id AND b.id=t.brand_id
    WHERE t.brand_id=$1 AND NOT t.dry_run AND t.claimed_at IS NOT NULL
      AND (t.claimed_at AT TIME ZONE b.timezone) >= date_trunc('day', now() AT TIME ZONE b.timezone)`, [brandId]);
  return Number(r.rows[0]!.n);
}

export interface ClaimResult { task: TaskRow | null; skipped: { id: string; reason: string }[] }

/** Claims the oldest eligible queued task for `executor`. Real tasks need a configured cap and must fit under it (max_credits reserved). */
export async function claim(pool: Pool, s: BrandScope, executor: Executor, workerId: string, leaseGraceS = 120): Promise<ClaimResult> {
  return withScope(pool, s, async q => {
    await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('oge.agent_bridge:' || $1::text, 0))`, [s.brandId]);
    const cand = await q.query<TaskRow>(`SELECT * FROM oge.agent_tasks WHERE brand_id=$1 AND owner=$2 AND status='queued'
      AND (not_before IS NULL OR not_before <= now()) ORDER BY created_at, id LIMIT 20 FOR UPDATE SKIP LOCKED`, [s.brandId, executor]);
    const skipped: ClaimResult['skipped'] = [];
    let capRow: { cap: number } | null | undefined;
    let committed: number | undefined;
    for (const t of cand.rows) {
      if (!t.dry_run) {
        if (capRow === undefined) {
          const r = await q.query<{ daily_credit_cap: string }>('SELECT daily_credit_cap FROM oge.agent_brand_budgets WHERE brand_id=$1', [s.brandId]);
          capRow = r.rows[0] ? { cap: Number(r.rows[0].daily_credit_cap) } : null;
        }
        const reason = capRow === null ? 'no daily credit cap configured for this brand (operator: agent-task set-cap)'
          : (committed ??= await creditsCommittedToday(q, s.brandId)) + Number(t.max_credits) > capRow.cap
            ? `daily credit cap ${capRow.cap} would be exceeded (committed today ${committed}, task max ${Number(t.max_credits)})` : null;
        if (reason) {
          skipped.push({ id: t.id, reason });
          await q.query('UPDATE oge.agent_tasks SET last_error=$2 WHERE id=$1', [t.id, `not claimed: ${reason}`]);
          continue;
        }
      }
      const timeout = t.contract.constraints.timeout_s;
      const u = await q.query<TaskRow>(`UPDATE oge.agent_tasks SET status='claimed', claimed_by=$2, claimed_at=now(), attempts=attempts+1, not_before=NULL,
        lease_until=now() + make_interval(secs => $3) WHERE id=$1 RETURNING *`, [t.id, workerId, timeout + leaseGraceS]);
      return { task: u.rows[0]!, skipped };
    }
    return { task: null, skipped };
  });
}

export async function markRunning(pool: Pool, s: BrandScope, taskId: string): Promise<void> {
  const r = await withScope(pool, s, q => q.query(`UPDATE oge.agent_tasks SET status='running', started_at=now() WHERE id=$1 AND status='claimed'`, [taskId]));
  if (r.rowCount !== 1) throw new Error(`task ${taskId} is not claimed`);
}

export type ResultStatus = 'done' | 'planned' | 'failed' | 'declined';
export interface Outcome { status: 'done' | 'queued' | 'failed'; needsHuman: boolean; backoffS: number | null; reason: string | null }

/**
 * Pure decision after an attempt. No blind retry when spend may have happened (UNKNOWN_REMOTE rule): a real attempt that
 * timed out, reported provider jobs or spent credits, or left no valid final report, and did not succeed goes to a human.
 */
export function decideOutcome(i: { result: ResultStatus | 'infra_error'; dryRun: boolean; attempts: number; maxAttempts: number; creditsSpent: number;
  providerJobs: number; timedOut: boolean; executorStarted: boolean; reportValid?: boolean; error?: string | null; backoffBaseS?: number; backoffMaxS?: number }): Outcome {
  if (i.result === 'done' || i.result === 'planned') return { status: 'done', needsHuman: false, backoffS: null, reason: null };
  if (i.result === 'declined') return { status: 'failed', needsHuman: false, backoffS: null, reason: `declined by executor${i.error ? `: ${i.error}` : ''}` };
  // no valid final report from a started real attempt is not evidence of no spend → a human reconciles
  const uncertain = !i.dryRun && i.executorStarted && (i.creditsSpent > 0 || i.providerJobs > 0 || i.timedOut || i.reportValid === false);
  const why = i.error ?? (i.timedOut ? 'timeout' : 'attempt failed');
  if (uncertain) return { status: 'failed', needsHuman: true, backoffS: null, reason: `spend uncertain, needs human reconciliation: ${why}` };
  if (i.attempts < i.maxAttempts) {
    const base = i.backoffBaseS ?? 60, max = i.backoffMaxS ?? 3600;
    return { status: 'queued', needsHuman: false, backoffS: Math.min(max, base * 2 ** Math.max(0, i.attempts - 1)), reason: why };
  }
  return { status: 'failed', needsHuman: false, backoffS: null, reason: `attempts exhausted (${i.attempts}/${i.maxAttempts}): ${why}` };
}

export interface StoredResult { attempt: number; status: ResultStatus; manifest: unknown; manifestSha256: string; manifestPath: string; creditsSpent: number }

/** Stores the attempt's manifest (append-only) and applies the outcome in one transaction. */
export async function finishAttempt(pool: Pool, s: BrandScope, taskId: string, res: StoredResult | null, o: Outcome): Promise<void> {
  await withScope(pool, s, async q => {
    if (res) await q.query(`INSERT INTO oge.agent_task_results(tenant_id, brand_id, task_id, attempt, status, manifest, manifest_sha256, manifest_path, credits_spent)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [s.tenantId, s.brandId, taskId, res.attempt, res.status, JSON.stringify(res.manifest), res.manifestSha256, res.manifestPath, res.creditsSpent]);
    const r = await q.query(`UPDATE oge.agent_tasks SET status=$2, spent_credits=spent_credits+$3, needs_human=$4, last_error=$5,
        not_before = CASE WHEN $6::int IS NULL THEN NULL ELSE now() + make_interval(secs => $6::int) END,
        lease_until=NULL, finished_at = CASE WHEN $2 IN ('done','failed') THEN now() ELSE NULL END
      WHERE id=$1 AND status IN ('claimed','running')`, [taskId, o.status, res?.creditsSpent ?? 0, o.needsHuman, o.reason?.slice(0, 4000) ?? null, o.backoffS]);
    if (r.rowCount !== 1) throw new Error(`task ${taskId} is not in flight`);
  });
}

/** Expired leases: a claimed task never started → back to queue; a running one died mid-flight → dry run retries, real run goes to a human. */
export async function reapExpired(pool: Pool, s: BrandScope): Promise<number> {
  return withScope(pool, s, async q => {
    const r = await q.query<TaskRow>(`SELECT * FROM oge.agent_tasks WHERE brand_id=$1 AND status IN ('claimed','running') AND lease_until < now() FOR UPDATE SKIP LOCKED`, [s.brandId]);
    for (const t of r.rows) {
      const exhausted = t.attempts >= t.max_attempts;
      const realRunning = t.status === 'running' && !t.dry_run;
      const [status, needsHuman, err] = realRunning ? ['failed', true, 'lease expired while running: spend uncertain, needs human reconciliation']
        : exhausted ? ['failed', false, `lease expired, attempts exhausted (${t.attempts}/${t.max_attempts})`] : ['queued', false, 'lease expired, re-queued'];
      await q.query(`UPDATE oge.agent_tasks SET status=$2, needs_human=$3, last_error=$4, lease_until=NULL,
        finished_at = CASE WHEN $2='failed' THEN now() ELSE NULL END WHERE id=$1`, [t.id, status, needsHuman, err]);
    }
    return r.rows.length;
  });
}

export async function cancel(pool: Pool, s: BrandScope, taskId: string, reason: string): Promise<boolean> {
  const r = await withScope(pool, s, q => q.query(`UPDATE oge.agent_tasks SET status='cancelled', last_error=$2, finished_at=now(), lease_until=NULL
    WHERE id=$1 AND status IN ('queued','claimed')`, [taskId, `cancelled: ${reason}`.slice(0, 4000)]));
  return r.rowCount === 1;
}

export async function getTask(pool: Pool, s: BrandScope, taskId: string): Promise<TaskRow | null> {
  return withScope(pool, s, q => q.query<TaskRow>('SELECT * FROM oge.agent_tasks WHERE id=$1', [taskId]).then(r => r.rows[0] ?? null));
}

export async function listTasks(pool: Pool, s: BrandScope, limit = 50): Promise<pg.QueryResultRow[]> {
  return withScope(pool, s, q => q.query(`SELECT id, task_type, owner, status, dry_run, attempts, max_attempts, estimated_credits, max_credits, spent_credits,
    needs_human, last_error, created_at, finished_at FROM oge.agent_tasks WHERE brand_id=$1 ORDER BY created_at DESC LIMIT $2`, [s.brandId, limit]).then(r => r.rows));
}

export async function results(pool: Pool, s: BrandScope, taskId: string): Promise<pg.QueryResultRow[]> {
  return withScope(pool, s, q => q.query(`SELECT attempt, status, manifest_path, manifest_sha256, credits_spent, created_at FROM oge.agent_task_results
    WHERE task_id=$1 ORDER BY attempt`, [taskId]).then(r => r.rows));
}
