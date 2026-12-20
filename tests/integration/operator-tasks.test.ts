/**
 * WP-2: operator resolution of the remaining human-task types (apps/operator/tasks.ts) on the oge_operator role. Each act needs a note,
 * is audited, closes the task exactly once, and refuses what it must not do: re-running a non-idempotent job or one that started an
 * external effect, closing a task that has its own decision path, closing a reconnect task while the account is still not ACTIVE,
 * regenerating for a brief that is not approved.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, operatorPool } from '../helpers/db.js';
import { claim, enqueue, fail } from '../../engines/orchestrator/tasks.js';
import { humanTask } from '../../apps/worker/diagnosis.js';
import { openTasks } from '../../apps/operator/console.js';
import { closeTask, qcRegenerate, retryJob, showTask } from '../../apps/operator/tasks.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { factEvidence } from '../helpers/signers.js';

let pool: Pool; let op: Pool; let S: { tenantId: string; brandId: string };
beforeAll(async () => { pool = appPool(4); op = operatorPool(2); S = await freshBrand(pool, 'optask'); });
afterAll(async () => { await pool.end(); await op.end(); });
const T = () => ({ tenantId: S.tenantId });
const who = { operator: 'suat' };

/** A job of `kind` that failed terminally (what diagnosis raises a task for). */
async function failedJob(kind: string, payload: Record<string, unknown> = { x: randomUUID() }) {
  const { job } = await enqueue(pool, S, { kind, operation: `t.${kind}`, logicalId: randomUUID(), revision: 1, payload, autonomyClass: 'A1', maxAttempts: 1 });
  const l = await claim(pool, S, 'w-test', 30_000, [kind], { jobId: job.id }); expect(l).not.toBeNull();
  await fail(pool, l!, 'HTTP 429 rate limited', { retryable: false });
  return job.id;
}
const task = async (type: string, subject: string) => (await humanTask(pool, S.tenantId, S.brandId, { type, subject, detail: { jobId: subject } })).jobId!;
const state = async (id: string) => (await withScope(pool, S, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [id]))).rows[0].state as string;
const audits = async (taskId: string) => (await withScope(pool, S, c => c.query(`SELECT actor, detail FROM oge.audit_events WHERE action='operator.task_resolved' AND object_id=$1`, [taskId]))).rows;

describe('task-retry (transient failures)', () => {
  it('needs a note; re-runs an idempotent failed job ONCE as a new job with the same payload; closes the task with an audit row', async () => {
    const payload = { briefId: randomUUID(), attempt: 1 }; const failed = await failedJob('prompt_compile', payload); const t = await task('rate_limited_job', failed);
    const listed = (await openTasks(op, T())).find(x => x.jobId === t)!; expect(listed.command).toContain(`task-retry ${t}`);
    expect((await showTask(op, T(), t)).job).toMatchObject({ id: failed, kind: 'prompt_compile', state: 'FAILED_TERMINAL' });
    await expect(retryJob(op, T(), t, { ...who, note: 'short' })).rejects.toThrow(/note/);
    expect(await state(t)).toBe('QUEUED');
    const r = await retryJob(op, T(), t, { ...who, note: 'provider quota reset at 10:00 UTC' }); expect(r.created).toBe(true);
    const nj = (await withScope(pool, S, c => c.query(`SELECT kind, state, payload FROM oge.jobs WHERE id=$1`, [r.newJobId]))).rows[0];
    expect(nj.kind).toBe('prompt_compile'); expect(nj.state).toBe('QUEUED'); expect(nj.payload).toMatchObject({ ...payload, _operatorRetry: { from: failed, task: t } });
    expect(await state(t)).toBe('SUCCEEDED'); expect(await state(failed)).toBe('FAILED_TERMINAL');          // the failed job stays as it was (nothing rewritten)
    const a = await audits(t); expect(a).toHaveLength(1); expect(a[0].actor).toBe('operator:suat'); expect(a[0].detail).toMatchObject({ outcome: 'retried', failedJobId: failed, newJobId: r.newJobId });
    await expect(retryJob(op, T(), t, { ...who, note: 'provider quota reset at 10:00 UTC' })).rejects.toThrow(/task is SUCCEEDED/);
  });
  it('never re-runs a non-idempotent job (publish) nor a job that started an external effect', async () => {
    const pub = await failedJob('publish'); const t1 = await task('provider_outage_job', pub);
    await expect(retryJob(op, T(), t1, { ...who, note: 'provider is back according to status page' })).rejects.toThrow(/not idempotent/);
    const j = await failedJob('analytics_collect'); const t2 = await task('storage_job', j);
    await withScope(pool, S, c => c.query(`INSERT INTO oge.outbox(tenant_id, brand_id, logical_effect_key, provider, operation, payload, payload_sha256, state, job_id) VALUES ($1,$2,$3,'meta','x','{}',$4,'ACKNOWLEDGED',$5)`,
      [S.tenantId, S.brandId, randomUUID().replace(/-/g, '').padEnd(64, '0'), 'a'.repeat(64), j]));
    await expect(retryJob(op, T(), t2, { ...who, note: 'disk was freed by the operator' })).rejects.toThrow(/external effect/);
    expect(await state(t1)).toBe('QUEUED'); expect(await state(t2)).toBe('QUEUED');
    await expect(retryJob(op, T(), await task('ambiguous_external_write', j), { ...who, note: 'looks fine to me honestly' })).rejects.toThrow(/not a transient-failure task/);
  });
});

describe('task-close', () => {
  it('refuses task types that have their own decision path', async () => {
    const t = await task('publication_quarantine', randomUUID());
    await expect(closeTask(op, T(), t, { ...who, outcome: 'dismissed', note: 'not needed anymore really' })).rejects.toThrow(/own command/);
    expect(await state(t)).toBe('QUEUED');
  });
  it('ambiguous_external_write needs a readback note (>= 20 chars); closing never touches the ambiguous job itself', async () => {
    const j = await failedJob('analytics_collect'); const t = await task('ambiguous_external_write', j);
    await expect(closeTask(op, T(), t, { ...who, outcome: 'resolved', note: 'checked, ok' })).rejects.toThrow(/>= 20/);
    await closeTask(op, T(), t, { ...who, outcome: 'resolved', note: 'readback: no object created on the provider side' });
    expect(await state(t)).toBe('SUCCEEDED'); expect(await state(j)).toBe('FAILED_TERMINAL');
    expect((await audits(t))[0].detail).toMatchObject({ type: 'ambiguous_external_write', outcome: 'resolved' });
  });
  it('account_reconnect: refused while RECONNECT; resolved once reconnected (OAUTH_CONNECTED); a REVOKED account can only be dismissed', async () => {
    const acct = (status: string) => withScope(pool, S, async c => { const sub = `rc-${randomUUID().slice(0, 8)}`;
      const own = status === 'OAUTH_CONNECTED' ? await factEvidence(c, { tenantId: S.tenantId, brandId: S.brandId, kind: 'owner', subjectRef: sub }) : null;   // a connected account has verified ownership
      return (await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, ownership_verified_at, ownership_evidence_id) VALUES ($1,$2,'instagram',$3,$4,$5,$6) RETURNING id`,
        [S.tenantId, S.brandId, sub, status, own ? new Date() : null, own])).rows[0].id as string; });
    const lost = await acct('RECONNECT'); const t = await task('account_reconnect', lost);
    expect((await showTask(op, T(), t)).account).toMatchObject({ id: lost, status: 'RECONNECT' });
    await expect(closeTask(op, T(), t, { ...who, outcome: 'resolved', note: 'user said they reconnected' })).rejects.toThrow(/account is RECONNECT/);
    await expect(closeTask(op, T(), t, { ...who, outcome: 'dismissed', note: 'we do not need this account' })).rejects.toThrow(/account is RECONNECT/);
    expect(await state(t)).toBe('QUEUED');
    const back = await acct('OAUTH_CONNECTED'); const t2 = await task('account_reconnect', back);
    await closeTask(op, T(), t2, { ...who, outcome: 'resolved', note: 'reauthorized via OAuth, scopes granted' }); expect(await state(t2)).toBe('SUCCEEDED');
    const gone = await acct('REVOKED'); const t3 = await task('account_reconnect', gone);
    await expect(closeTask(op, T(), t3, { ...who, outcome: 'resolved', note: 'account is gone for good' })).rejects.toThrow(/account is REVOKED/);
    await closeTask(op, T(), t3, { ...who, outcome: 'dismissed', note: 'account is gone for good' }); expect(await state(t3)).toBe('SUCCEEDED');
  });
  it('a closed task does not swallow the NEXT occurrence: the raise sites pass an epoch, so a new loss / failure is a new open task', async () => {
    const subj = randomUUID();
    const t1 = (await humanTask(pool, S.tenantId, S.brandId, { type: 'qc_failed_review', subject: subj, epoch: 1, detail: { briefId: subj, attempts: 2 } })).jobId!;
    await closeTask(op, T(), t1, { ...who, outcome: 'dismissed', note: 'brief retired, not worth another try' });
    const again = await humanTask(pool, S.tenantId, S.brandId, { type: 'qc_failed_review', subject: subj, epoch: 2, detail: { briefId: subj, attempts: 3 } });
    expect(again.created).toBe(true); expect(again.jobId).not.toBe(t1); expect(await state(again.jobId!)).toBe('QUEUED');
    expect((await openTasks(op, T())).some(x => x.jobId === again.jobId)).toBe(true);
  });
});

describe('qc-regenerate', () => {
  it('only for an approved brief; enqueues the next generation under the production key convention; idempotent', async () => {
    const prod = (await withScope(pool, S, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,$3,'Serum','beauty') RETURNING id`, [S.tenantId, S.brandId, `SKU-${randomUUID().slice(0, 6)}`]))).rows[0].id;
    const brief = (await withScope(pool, S, c => c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
      VALUES ($1,$2,$3,'A macro texture reveal in the first second raises 3-second hold for this audience','[{"kind":"corpus_record","ref":"x#1"}]','buyers 18-30','hero product','{US}','macro first second','single reveal','product page visit','{instagram}','creative-agent') RETURNING id`, [S.tenantId, S.brandId, prod]))).rows[0].id as string;
    const t = await task('qc_failed_review', brief);
    await expect(qcRegenerate(op, T(), t, { ...who, note: 'the lighting failure is fixable' })).rejects.toThrow(/brief is draft/);
    await humanApproveBrief(op, T(), brief, 'suat');
    const r = await qcRegenerate(op, T(), t, { ...who, note: 'the lighting failure is fixable' }); expect(r).toMatchObject({ attempt: 1, created: true });
    const g = (await withScope(pool, S, c => c.query(`SELECT kind, payload FROM oge.jobs WHERE id=$1`, [r.jobId]))).rows[0];
    expect(g.kind).toBe('generation_plan'); expect(g.payload).toEqual({ briefId: brief, attempt: 1 });
    expect(await state(t)).toBe('SUCCEEDED');
    // the production line's own regeneration at the same count uses the same key (generation_plan:<brief>:r<n>): never a second job
    const again = await enqueue(pool, S, { kind: 'generation_plan', operation: 'production.generation_plan', logicalId: `generation_plan:${brief}:r1`, revision: 1, payload: { briefId: brief, attempt: 1 }, autonomyClass: 'A1', maxAttempts: 8 });
    expect(again.created).toBe(false); expect(again.job.id).toBe(r.jobId);
  });
});
