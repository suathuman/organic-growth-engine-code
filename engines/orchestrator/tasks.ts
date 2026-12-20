/**
 * Durable task engine (spec §3.2): atomic claim (FOR UPDATE SKIP LOCKED), lease TTL + heartbeat,
 * monotonic fencing tokens, bounded retry with jitter, dead-letter, crash recovery.
 * Remote exactly-once is NOT claimed: jobs whose external effect may have been dispatched recover to UNKNOWN_REMOTE.
 */
import crypto from 'node:crypto';
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import { redactString } from '../../infrastructure/security/redact.js';

export type JobState =
  | 'PLANNED' | 'QUEUED' | 'CLAIMED' | 'PREFLIGHT' | 'RUNNING' | 'WAIT_REMOTE' | 'VERIFYING' | 'SUCCEEDED'
  | 'WAIT_AUTH' | 'WAIT_USER' | 'WAIT_BUDGET' | 'WAIT_QUOTA' | 'WAIT_DEPENDENCY' | 'WAIT_WINDOW' | 'UNKNOWN_REMOTE'
  | 'RETRYABLE' | 'FAILED_TERMINAL' | 'QUARANTINED' | 'CANCEL_REQUESTED' | 'CANCELED_CONFIRMED' | 'DEAD_LETTER';
export type AutonomyClass = 'A0' | 'A1' | 'A2' | 'A3';

// Audit H3: WAIT_REMOTE is NOT lease-held (the effect is acknowledged; reconciliation finishes the job, see completeFromRemote).
export const ACTIVE_STATES: readonly JobState[] = ['CLAIMED', 'PREFLIGHT', 'RUNNING', 'VERIFYING'];
export const TERMINAL_STATES: readonly JobState[] = ['SUCCEEDED', 'FAILED_TERMINAL', 'CANCELED_CONFIRMED', 'DEAD_LETTER'];

/** Allowed transitions for a lease holder. Anything else is rejected. */
const TRANSITIONS: Record<string, readonly JobState[]> = {
  CLAIMED: ['PREFLIGHT', 'RUNNING', 'WAIT_AUTH', 'WAIT_USER', 'WAIT_BUDGET', 'WAIT_QUOTA', 'WAIT_DEPENDENCY', 'WAIT_WINDOW', 'FAILED_TERMINAL', 'QUARANTINED'],
  PREFLIGHT: ['RUNNING', 'WAIT_AUTH', 'WAIT_USER', 'WAIT_BUDGET', 'WAIT_QUOTA', 'WAIT_DEPENDENCY', 'WAIT_WINDOW', 'FAILED_TERMINAL', 'QUARANTINED'],
  RUNNING: ['WAIT_REMOTE', 'VERIFYING', 'SUCCEEDED', 'UNKNOWN_REMOTE', 'FAILED_TERMINAL', 'QUARANTINED'],
  WAIT_REMOTE: ['VERIFYING', 'UNKNOWN_REMOTE', 'FAILED_TERMINAL', 'QUARANTINED'],
  VERIFYING: ['SUCCEEDED', 'UNKNOWN_REMOTE', 'FAILED_TERMINAL', 'QUARANTINED'],
};

export class ConflictError extends Error { constructor(msg: string) { super(msg); this.name = 'ConflictError'; } }
export class LeaseLostError extends Error { constructor(msg = 'lease lost (fencing token superseded or job no longer active)') { super(msg); this.name = 'LeaseLostError'; } }

export function sha256Hex(s: string | Buffer): string { return crypto.createHash('sha256').update(s).digest('hex'); }

/** idempotency_key = H(tenant, brand, operation, logical_object_id, intent_revision) — spec §3.2 */
export function idempotencyKey(tenantId: string, brandId: string | null, operation: string, logicalId: string, revision: number): string {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('revision must be a positive integer');
  return sha256Hex(canonicalJson([tenantId, brandId, operation, logicalId, revision]));
}

export interface EnqueueInput {
  kind: string; operation: string; logicalId: string; revision: number; payload: unknown;
  autonomyClass: AutonomyClass; brandId?: string | null; campaignId?: string | null;
  priority?: number; runAfter?: Date; deadline?: Date; maxAttempts?: number;
}
export interface JobRow { id: string; state: JobState; idempotency_key: string; payload_sha256: string; attempts: number; fencing_token: string | null }

export async function enqueue(pool: Pool, scope: Scope, inp: EnqueueInput): Promise<{ job: JobRow; created: boolean }> {
  const brandId = inp.brandId ?? scope.brandId ?? null;
  const key = idempotencyKey(scope.tenantId, brandId, inp.operation, inp.logicalId, inp.revision);
  const payloadText = canonicalJson(inp.payload);
  const payloadSha = sha256Hex(payloadText);
  return withScope(pool, scope, async c => {
    const ins = await c.query<JobRow>(
      `INSERT INTO oge.jobs(tenant_id, brand_id, kind, idempotency_key, payload, payload_sha256, autonomy_class, campaign_id, priority, run_after, deadline, max_attempts)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id, state, idempotency_key, payload_sha256, attempts, fencing_token`,
      [scope.tenantId, brandId, inp.kind, key, payloadText, payloadSha, inp.autonomyClass, inp.campaignId ?? null,
       inp.priority ?? 100, inp.runAfter ?? new Date(), inp.deadline ?? null, inp.maxAttempts ?? 5]);
    if (ins.rowCount === 1) return { job: ins.rows[0]!, created: true };
    const ex = await c.query<JobRow & { kind: string; autonomy_class: string; campaign_id: string | null }>('SELECT id, state, idempotency_key, payload_sha256, attempts, fencing_token, kind, autonomy_class, campaign_id FROM oge.jobs WHERE tenant_id=$1 AND idempotency_key=$2', [scope.tenantId, key]);
    const row = ex.rows[0]!;
    if (row.payload_sha256 !== payloadSha) throw new ConflictError('same idempotency key with different payload');
    // Audit M-10: the same key must also mean the same kind of work, autonomy class and campaign.
    if (row.kind !== inp.kind || row.autonomy_class !== inp.autonomyClass || (row.campaign_id ?? null) !== (inp.campaignId ?? null))
      throw new ConflictError('same idempotency key with different kind/autonomy/campaign');
    const { kind: _k, autonomy_class: _a, campaign_id: _c, ...job } = row;
    return { job, created: false };
  });
}

export interface Lease { jobId: string; tenantId: string; brandId: string | null; campaignId: string | null; token: string; workerId: string; attempt: number; kind: string; payload: unknown }

/** SQL fragment: true if any active stop covers this job (global, tenant, brand, campaign, task). */
const STOPPED = `EXISTS (SELECT 1 FROM oge.stops s WHERE s.active AND (
   s.level='global' OR (s.level='tenant' AND s.tenant_id=j.tenant_id)
   OR (s.level='brand' AND s.target_id=j.brand_id) OR (s.level='campaign' AND s.target_id=j.campaign_id)
   OR (s.level='task' AND s.target_id=j.id)))`;

export async function claim(pool: Pool, scope: Scope, workerId: string, leaseMs = 30_000, kinds?: string[], opts: { tenantLevelOnly?: boolean; jobId?: string } = {}): Promise<Lease | null> {
  if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 3_600_000) throw new Error('leaseMs out of range');
  return withScope(pool, scope, c => claimIn(c, workerId, leaseMs, kinds, opts));
}
/** claim() inside a caller-owned transaction: a principal can claim, record its act and close the job ATOMICALLY (no claimed-then-lost request). */
export async function claimIn(c: Client, workerId: string, leaseMs = 30_000, kinds?: string[], opts: { tenantLevelOnly?: boolean; jobId?: string } = {}): Promise<Lease | null> {
  if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 3_600_000) throw new Error('leaseMs out of range');
  {
    const pick = await c.query<{ id: string }>(
      `SELECT j.id FROM oge.jobs j
        WHERE j.state IN ('QUEUED','RETRYABLE') AND j.run_after <= now() AND (j.deadline IS NULL OR j.deadline > now())
          AND j.cancel_requested_at IS NULL -- audit M-1: a cancel flag survives worker death
          AND ($1::text[] IS NULL OR j.kind = ANY($1)) AND ($2::boolean IS NOT TRUE OR j.brand_id IS NULL) AND ($3::uuid IS NULL OR j.id = $3) AND NOT ${STOPPED}
        ORDER BY j.priority, j.run_after, j.created_at
        FOR UPDATE OF j SKIP LOCKED LIMIT 1`, [kinds ?? null, opts.tenantLevelOnly ?? false, opts.jobId ?? null]);   // jobId: a principal acting on ONE request it has reviewed
    if (!pick.rowCount) return null;
    const r = await c.query(
      `UPDATE oge.jobs SET state='CLAIMED', lease_owner=$2, lease_expires_at=now() + ($3 || ' milliseconds')::interval,
              fencing_token=nextval('oge.fencing_seq'), attempts=attempts+1
        WHERE id=$1 RETURNING id, tenant_id, brand_id, campaign_id, fencing_token::text AS token, attempts, kind, payload`,
      [pick.rows[0]!.id, workerId, String(leaseMs)]);
    const j = r.rows[0];
    await c.query('INSERT INTO oge.job_attempts(tenant_id, job_id, attempt_no, fencing_token, worker_id) VALUES ($1,$2,$3,$4,$5)',
      [j.tenant_id, j.id, j.attempts, j.token, workerId]);
    return { jobId: j.id, tenantId: j.tenant_id, brandId: j.brand_id, campaignId: j.campaign_id, token: j.token, workerId, attempt: j.attempts, kind: j.kind, payload: j.payload };
  }
}

/**
 * Inside the caller's transaction: lock the job row and verify the fencing token is current and the job active.
 * Every commit that depends on a lease (outbox write, state change, result) MUST call this first.
 */
export async function assertFence(c: Client, lease: Pick<Lease, 'jobId' | 'token'>): Promise<JobState> {
  const r = await c.query<{ state: JobState }>(
    `SELECT state FROM oge.jobs WHERE id=$1 AND fencing_token=$2::bigint AND state = ANY($3) AND lease_expires_at > now() FOR UPDATE`,
    [lease.jobId, lease.token, ACTIVE_STATES]);
  if (!r.rowCount) throw new LeaseLostError();
  return r.rows[0]!.state;
}

export async function heartbeat(pool: Pool, lease: Lease, leaseMs = 30_000): Promise<void> {
  await withScope(pool, { tenantId: lease.tenantId }, async c => {
    await assertFence(c, lease);
    await c.query(`UPDATE oge.jobs SET lease_expires_at = now() + ($2 || ' milliseconds')::interval WHERE id=$1`, [lease.jobId, String(leaseMs)]);
  });
}

export async function transition(pool: Pool, lease: Lease, to: JobState, extra: { result?: unknown; error?: string } = {}): Promise<void> {
  await withScope(pool, { tenantId: lease.tenantId }, async c => transitionIn(c, lease, to, extra));
}

export async function transitionIn(c: Client, lease: Lease, to: JobState, extra: { result?: unknown; error?: string } = {}): Promise<void> {
  const from = await assertFence(c, lease);
  if (!(TRANSITIONS[from] ?? []).includes(to)) throw new ConflictError(`illegal transition ${from} → ${to}`);
  const releases = !ACTIVE_STATES.includes(to);
  await c.query(
    `UPDATE oge.jobs SET state=$2, result=COALESCE($3::jsonb, result), last_error=COALESCE($4, last_error),
            lease_owner = CASE WHEN $5 THEN NULL ELSE lease_owner END,
            lease_expires_at = CASE WHEN $5 THEN NULL ELSE lease_expires_at END
      WHERE id=$1`,
    [lease.jobId, to, extra.result === undefined ? null : canonicalJson(extra.result), extra.error == null ? null : redactString(extra.error).slice(0, 2000), releases]);
  if (releases) await c.query(`UPDATE oge.job_attempts SET finished_at=now(), outcome=$3, error=$4 WHERE job_id=$1 AND fencing_token=$2::bigint`, [lease.jobId, lease.token, to, extra.error == null ? null : redactString(extra.error).slice(0, 2000)]);
}

/** Bounded exponential backoff with full jitter; Retry-After is a lower bound. */
export function backoffMs(attempt: number, opts: { baseMs?: number; capMs?: number; retryAfterMs?: number; rand?: () => number } = {}): number {
  const base = opts.baseMs ?? 2000, cap = opts.capMs ?? 15 * 60_000, rand = opts.rand ?? Math.random;
  const ceiling = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.floor(rand() * ceiling);
  return Math.max(jittered, Math.min(opts.retryAfterMs ?? 0, cap * 4));
}

/**
 * Failure classification (spec §3.2): only transient AND safely-repeatable work retries.
 * External writes whose outcome is unknown must NOT come through here — use transition(..., 'UNKNOWN_REMOTE').
 */
export async function fail(pool: Pool, lease: Lease, error: string, opts: { retryable: boolean; retryAfterMs?: number; rand?: () => number }): Promise<JobState> {
  return withScope(pool, { tenantId: lease.tenantId }, c => failIn(c, lease, error, opts));
}
/** fail() inside a caller-owned transaction (e.g. delivery tx2 recording a definitive not-sent outcome atomically). */
export async function failIn(c: Client, lease: Lease, error: string, opts: { retryable: boolean; retryAfterMs?: number; rand?: () => number }): Promise<JobState> {
  {
    await assertFence(c, lease);
    const j = (await c.query<{ attempts: number; max_attempts: number }>('SELECT attempts, max_attempts FROM oge.jobs WHERE id=$1', [lease.jobId])).rows[0]!;
    let to: JobState;
    if (!opts.retryable) to = 'FAILED_TERMINAL';
    else if (j.attempts >= j.max_attempts) to = 'DEAD_LETTER';
    else to = 'RETRYABLE';
    const delay = to === 'RETRYABLE' ? backoffMs(j.attempts, { ...(opts.retryAfterMs !== undefined && { retryAfterMs: opts.retryAfterMs }), ...(opts.rand && { rand: opts.rand }) }) : 0;
    await c.query(
      `UPDATE oge.jobs SET state=$2, last_error=$3, lease_owner=NULL, lease_expires_at=NULL,
              run_after = CASE WHEN $2='RETRYABLE' THEN now() + ($4 || ' milliseconds')::interval ELSE run_after END
        WHERE id=$1`, [lease.jobId, to, redactString(error).slice(0, 2000), String(delay)]);
    await c.query(`UPDATE oge.job_attempts SET finished_at=now(), outcome=$3, error=$4 WHERE job_id=$1 AND fencing_token=$2::bigint`, [lease.jobId, lease.token, to, redactString(error).slice(0, 2000)]);
    return to;
  }
}

/**
 * WF13 recovery: expired leases. If an outbox effect for this job is IN_FLIGHT or UNKNOWN_REMOTE (external write may have
 * happened), the job goes to UNKNOWN_REMOTE and is NOT retried; otherwise it becomes RETRYABLE (or DEAD_LETTER if exhausted).
 */
export async function recoverExpiredLeases(pool: Pool, scope: Scope): Promise<{ retried: number; unknownRemote: number; deadLetter: number }> {
  return withScope(pool, scope, async c => {
    const rows = (await c.query<{ id: string; attempts: number; max_attempts: number; ambiguous: boolean; verified: boolean; canceled: boolean }>(
      `SELECT j.id, j.attempts, j.max_attempts, j.cancel_requested_at IS NOT NULL AS canceled,
              EXISTS (SELECT 1 FROM oge.outbox o WHERE o.job_id=j.id AND o.state IN ('IN_FLIGHT','UNKNOWN_REMOTE','ACKNOWLEDGED')) AS ambiguous,
              EXISTS (SELECT 1 FROM oge.outbox o WHERE o.job_id=j.id AND o.state = 'VERIFIED') AS verified
         FROM oge.jobs j WHERE j.state = ANY($1) AND j.lease_expires_at < now() FOR UPDATE OF j SKIP LOCKED`, [ACTIVE_STATES])).rows;
    const out = { retried: 0, unknownRemote: 0, deadLetter: 0 };
    for (const r of rows) {
      const to: JobState = r.verified ? 'SUCCEEDED' : r.ambiguous ? 'UNKNOWN_REMOTE' : r.canceled ? 'CANCELED_CONFIRMED' : r.attempts >= r.max_attempts ? 'DEAD_LETTER' : 'RETRYABLE';
      await c.query(`UPDATE oge.jobs SET state=$2, lease_owner=NULL, lease_expires_at=NULL, last_error='lease expired (worker lost)' WHERE id=$1`, [r.id, to]);
      await c.query(`UPDATE oge.job_attempts SET finished_at=now(), outcome='LEASE_EXPIRED' WHERE job_id=$1 AND finished_at IS NULL`, [r.id]);
      if (to === 'UNKNOWN_REMOTE') out.unknownRemote++; else if (to === 'DEAD_LETTER') out.deadLetter++; else out.retried++;
    }
    return out;
  });
}

/**
 * Cancel (spec §3.2; review #3). Not-yet-started jobs are canceled outright (CANCELED_CONFIRMED). Running, waiting-remote
 * or ambiguous jobs (UNKNOWN_REMOTE / QUARANTINED) only get a cancel_requested_at flag: their state is kept so an in-flight
 * ack is still recorded and an unresolved remote effect is never hidden. The flag blocks any NEW external call.
 * Returns 'CANCEL_REQUESTED' for the flag case — which is not success.
 */
export async function requestCancel(pool: Pool, scope: Scope, jobId: string): Promise<JobState | null> {
  return withScope(pool, scope, c => requestCancelIn(c, jobId));
}
/** Same as requestCancel inside a caller-owned transaction (API: idempotency record + audit commit atomically, review #13). */
export async function requestCancelIn(c: Client, jobId: string): Promise<JobState | null> {
  {
    const cur = (await c.query<{ state: JobState }>('SELECT state FROM oge.jobs WHERE id=$1 FOR UPDATE', [jobId])).rows[0];
    if (!cur) return null;
    if (TERMINAL_STATES.includes(cur.state)) return cur.state;
    if (['QUEUED', 'RETRYABLE', 'PLANNED', 'WAIT_AUTH', 'WAIT_USER', 'WAIT_BUDGET', 'WAIT_QUOTA', 'WAIT_DEPENDENCY', 'WAIT_WINDOW'].includes(cur.state)) {
      await c.query(`UPDATE oge.jobs SET state='CANCELED_CONFIRMED', cancel_requested_at=now() WHERE id=$1`, [jobId]);
      return 'CANCELED_CONFIRMED';
    }
    await c.query(`UPDATE oge.jobs SET cancel_requested_at=COALESCE(cancel_requested_at, now()) WHERE id=$1`, [jobId]);
    return 'CANCEL_REQUESTED';
  }
}

/**
 * Audit H3: reconciliation outcome → job. No lease needed: only jobs parked in WAIT_REMOTE / UNKNOWN_REMOTE move, and only
 * forward to a terminal or quarantined state. Returns the number of jobs moved (0 if already final).
 */
export async function completeFromRemote(c: Client, jobId: string | null, to: 'SUCCEEDED' | 'QUARANTINED', note: string): Promise<number> {
  if (!jobId) return 0;
  const r = await c.query(`UPDATE oge.jobs SET state=$2, last_error = CASE WHEN $2='QUARANTINED' THEN $3 ELSE last_error END, lease_owner=NULL, lease_expires_at=NULL
     WHERE id=$1 AND state IN ('WAIT_REMOTE','UNKNOWN_REMOTE')`, [jobId, to, redactString(note).slice(0, 500)]);
  return r.rowCount ?? 0;
}

/** True if a cancel was requested for this job (checked before any new external call). */
export async function cancelRequested(c: Client, jobId: string): Promise<boolean> {
  return !!(await c.query('SELECT 1 FROM oge.jobs WHERE id=$1 AND cancel_requested_at IS NOT NULL', [jobId])).rowCount;
}

export async function getJob(pool: Pool, scope: Scope, jobId: string) {
  return withScope(pool, scope, async c => (await c.query(
    `SELECT id, brand_id, kind, state, attempts, max_attempts, last_error, result, created_at, updated_at FROM oge.jobs WHERE id=$1`, [jobId])).rows[0] ?? null);
}
