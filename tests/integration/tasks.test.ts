/**
 * Task engine on real PostgreSQL (T17 concurrency/fencing, T19 crash recovery).
 * Concurrency uses N separate pooled connections; crash uses a real child process killed with SIGKILL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fc from 'fast-check';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { CODE_DIR } from '../../infrastructure/database/config.js';
import { appPool, freshBrand, ownerPool, asOperator } from '../helpers/db.js';
import {
  ConflictError, LeaseLostError, assertFence, backoffMs, claim, enqueue, fail, getJob, heartbeat, idempotencyKey,
  recoverExpiredLeases, requestCancel, transition,
} from '../../engines/orchestrator/tasks.js';

let pool: Pool;
beforeAll(() => { pool = appPool(24); });
afterAll(async () => { await pool.end(); });

const job = (logicalId: string, payload: unknown = { v: 1 }, extra: object = {}) =>
  ({ kind: 'test', operation: 'op', logicalId, revision: 1, payload, autonomyClass: 'A0' as const, ...extra });

describe('idempotency', () => {
  it('key is deterministic and binds tenant/brand/op/object/revision', () => {
    const k = idempotencyKey('t', 'b', 'op', 'x', 1);
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(idempotencyKey('t', 'b', 'op', 'x', 1)).toBe(k);
    for (const other of [idempotencyKey('t2', 'b', 'op', 'x', 1), idempotencyKey('t', null, 'op', 'x', 1), idempotencyKey('t', 'b', 'op2', 'x', 1), idempotencyKey('t', 'b', 'op', 'y', 1), idempotencyKey('t', 'b', 'op', 'x', 2)])
      expect(other).not.toBe(k);
    expect(() => idempotencyKey('t', 'b', 'op', 'x', 0)).toThrow();
    expect(() => idempotencyKey('t', 'b', 'op', 'x', 1.5)).toThrow();
  });
  it('same key + same payload returns existing job; different payload is a conflict', async () => {
    const s = await freshBrand(pool, 'idem');
    const a = await enqueue(pool, s, job('obj', { a: 1, b: 2 }));
    const b = await enqueue(pool, s, job('obj', { b: 2, a: 1 })); // same canonical payload, different key order
    expect(a.created).toBe(true); expect(b.created).toBe(false); expect(b.job.id).toBe(a.job.id);
    await expect(enqueue(pool, s, job('obj', { a: 1, b: 3 }))).rejects.toBeInstanceOf(ConflictError);
  });
  it('concurrent enqueues of the same intent create exactly one job', async () => {
    const s = await freshBrand(pool, 'idem-race');
    const res = await Promise.all(Array.from({ length: 16 }, () => enqueue(pool, s, job('race'))));
    expect(res.filter(r => r.created)).toHaveLength(1);
    expect(new Set(res.map(r => r.job.id)).size).toBe(1);
  });
});

describe('atomic claim (SKIP LOCKED) under real concurrency', () => {
  it('16 workers racing on 40 jobs: every job claimed exactly once, tokens unique and increasing', async () => {
    const s = await freshBrand(pool, 'claim');
    for (let i = 0; i < 40; i++) await enqueue(pool, s, job(`j${i}`));
    const claimed: { jobId: string; token: bigint }[] = [];
    await Promise.all(Array.from({ length: 16 }, async (_, w) => {
      for (;;) {
        const l = await claim(pool, s, `w${w}`, 30_000);
        if (!l) break;
        claimed.push({ jobId: l.jobId, token: BigInt(l.token) });
        await transition(pool, l, 'RUNNING'); await transition(pool, l, 'SUCCEEDED', { result: { ok: true } });
      }
    }));
    expect(claimed).toHaveLength(40);
    expect(new Set(claimed.map(c => c.jobId)).size).toBe(40);
    expect(new Set(claimed.map(c => c.token)).size).toBe(40);
    const r = await withScope(pool, s, c => c.query(`SELECT state, count(*)::int n FROM oge.jobs GROUP BY state`));
    expect(r.rows).toEqual([{ state: 'SUCCEEDED', n: 40 }]);
  });
  it('tenant B workers never claim tenant A jobs', async () => {
    const a = await freshBrand(pool, 'claim-a'); const b = await freshBrand(pool, 'claim-b');
    await enqueue(pool, a, job('only-a'));
    expect(await claim(pool, b, 'wb')).toBeNull();
    expect(await claim(pool, a, 'wa')).not.toBeNull();
  });
});

describe('fencing', () => {
  it('a stale lease holder cannot commit after its lease expired and the job was re-claimed', async () => {
    const s = await freshBrand(pool, 'fence');
    await enqueue(pool, s, job('f'));
    const old = (await claim(pool, s, 'old', 1000))!;
    await new Promise(r => setTimeout(r, 1200));
    expect(await recoverExpiredLeases(pool, s)).toEqual({ retried: 1, unknownRemote: 0, deadLetter: 0 });
    const fresh = (await claim(pool, s, 'new', 30_000))!;
    expect(BigInt(fresh.token)).toBeGreaterThan(BigInt(old.token));
    await expect(transition(pool, old, 'RUNNING')).rejects.toBeInstanceOf(LeaseLostError);
    await expect(heartbeat(pool, old)).rejects.toBeInstanceOf(LeaseLostError);
    await expect(withScope(pool, s, c => assertFence(c, old))).rejects.toBeInstanceOf(LeaseLostError);
    await transition(pool, fresh, 'RUNNING'); await transition(pool, fresh, 'SUCCEEDED');
    expect((await getJob(pool, s, fresh.jobId)).state).toBe('SUCCEEDED');
  });
  it('an expired lease cannot commit even before anyone else claims it', async () => {
    const s = await freshBrand(pool, 'fence2');
    await enqueue(pool, s, job('f2'));
    const l = (await claim(pool, s, 'w', 1000))!;
    await new Promise(r => setTimeout(r, 1200));
    await expect(transition(pool, l, 'RUNNING')).rejects.toBeInstanceOf(LeaseLostError);
  });
  it('illegal state transitions are rejected', async () => {
    const s = await freshBrand(pool, 'trans');
    await enqueue(pool, s, job('t'));
    const l = (await claim(pool, s, 'w'))!;
    await expect(transition(pool, l, 'SUCCEEDED')).rejects.toBeInstanceOf(ConflictError); // CLAIMED → SUCCEEDED skips RUNNING
  });
});

describe('retry policy', () => {
  it('backoff is bounded, jittered and honours Retry-After as a lower bound', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 30 }), fc.double({ min: 0, max: 0.999999, noNaN: true }), fc.option(fc.integer({ min: 0, max: 3_600_000 })), (attempt, u, ra) => {
      const v = backoffMs(attempt, { rand: () => u, ...(ra !== null && { retryAfterMs: ra }) });
      const ceiling = Math.min(15 * 60_000, 2000 * 2 ** (attempt - 1));
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(Math.max(ceiling, Math.min(ra ?? 0, 60 * 60_000)));
      if (ra !== null) expect(v).toBeGreaterThanOrEqual(Math.min(ra, 60 * 60_000));
    }), { seed: 20261127, numRuns: 300 });
  });
  it('retryable failures retry until max_attempts then dead-letter; terminal failures never retry', async () => {
    const s = await freshBrand(pool, 'retry');
    await enqueue(pool, s, job('r', { v: 1 }, { maxAttempts: 3 }));
    const states: string[] = [];
    for (let i = 0; i < 3; i++) {
      await withScope(pool, s, c => c.query(`UPDATE oge.jobs SET run_after = now() WHERE state='RETRYABLE'`));
      const l = (await claim(pool, s, 'w'))!;
      states.push(await fail(pool, l, 'transient 503', { retryable: true, rand: () => 0 }));
    }
    expect(states).toEqual(['RETRYABLE', 'RETRYABLE', 'DEAD_LETTER']);
    await enqueue(pool, s, job('t'));
    const l = (await claim(pool, s, 'w'))!;
    expect(await fail(pool, l, 'policy rejected', { retryable: false })).toBe('FAILED_TERMINAL');
    await withScope(pool, s, c => c.query(`UPDATE oge.jobs SET run_after = now()`));
    expect(await claim(pool, s, 'w')).toBeNull();
  });
});

describe('stop & cancel', () => {
  it('brand-level STOP prevents claims; cancel of queued job is confirmed, of running job only requested', async () => {
    const s = await freshBrand(pool, 'stop');
    const q = await enqueue(pool, s, job('q'));
    await withScope(pool, s, c => c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'brand',$2,'test','user')`, [s.tenantId, s.brandId]));
    expect(await claim(pool, s, 'w')).toBeNull();
    expect(await requestCancel(pool, s, q.job.id)).toBe('CANCELED_CONFIRMED');
    // Audit weak-test #5 / H4 + 0035 (Sec-H2): neither a brand session nor a tenant session of the APP role can lift a stop; only the operator role can.
    await expect(withScope(pool, s, c => c.query(`UPDATE oge.stops SET active=false, cleared_at=now() WHERE tenant_id=$1`, [s.tenantId]))).rejects.toThrow(/permission denied/);
    await expect(withScope(pool, { tenantId: s.tenantId }, c => c.query(`UPDATE oge.stops SET active=false, cleared_at=now() WHERE tenant_id=$1`, [s.tenantId]))).rejects.toThrow(/permission denied/);
    expect((await asOperator({ tenantId: s.tenantId }, c => c.query(`UPDATE oge.stops SET active=false, cleared_at=now() WHERE tenant_id=$1`, [s.tenantId]))).rowCount).toBeGreaterThan(0);
    const r = await enqueue(pool, s, job('running'));
    const l = (await claim(pool, s, 'w'))!; await transition(pool, l, 'RUNNING');
    expect(await requestCancel(pool, s, r.job.id)).toBe('CANCEL_REQUESTED'); // not success
    // review #3: the lease holder can still record the true outcome of work already in flight
    await transition(pool, l, 'SUCCEEDED');
    expect((await getJob(pool, s, r.job.id)).state).toBe('SUCCEEDED');
  });
  it('review #3: cancel never hides an UNKNOWN_REMOTE job', async () => {
    const s = await freshBrand(pool, 'cancel-unknown');
    const j = await enqueue(pool, s, job('u'));
    const l = (await claim(pool, s, 'w'))!; await transition(pool, l, 'RUNNING'); await transition(pool, l, 'UNKNOWN_REMOTE');
    expect(await requestCancel(pool, s, j.job.id)).toBe('CANCEL_REQUESTED');
    expect((await getJob(pool, s, j.job.id)).state).toBe('UNKNOWN_REMOTE');
  });
});

/** Spawns a real worker process, waits for READY, then SIGKILLs it. */
function crashWorker(tenantId: string, mode: 'before_dispatch' | 'after_dispatch', leaseMs: number): Promise<{ token: string; jobId: string }> {
  return new Promise((resolve, reject) => {
    // detached → own process group: the tsx wrapper starts a separate node process, and SIGKILL on the wrapper alone leaked that
    // worker forever (158 orphans found 2026-11-29). Killing the GROUP (-pid) kills the real worker too.
    const child = spawn(path.join(CODE_DIR, 'node_modules/.bin/tsx'), [path.join(CODE_DIR, 'tests/fixtures/crash-worker.ts'), tenantId, mode, String(leaseMs)], { cwd: CODE_DIR, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const killGroup = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    let out = ''; let err = '';
    const timer = setTimeout(() => { killGroup(); reject(new Error(`worker timeout: ${err}`)); }, 30_000);
    child.stderr.on('data', d => { err += d; });
    child.stdout.on('data', d => {
      out += d; const m = /READY (\d+) ([0-9a-f-]+)/.exec(out);
      if (m) { clearTimeout(timer); killGroup(); child.on('exit', (_c, sig) => sig === 'SIGKILL' ? resolve({ token: m[1]!, jobId: m[2]! }) : reject(new Error('not killed'))); }
    });
    child.on('error', reject);
  });
}

describe('T19 crash recovery with a real SIGKILLed worker process', () => {
  it('killed before dispatch → job becomes RETRYABLE and completes once on another worker', async () => {
    const s = await freshBrand(pool, 'crash1');
    await enqueue(pool, s, job('c1'));
    const dead = await crashWorker(s.tenantId, 'before_dispatch', 1500);
    await new Promise(r => setTimeout(r, 1700));
    expect(await recoverExpiredLeases(pool, s)).toEqual({ retried: 1, unknownRemote: 0, deadLetter: 0 });
    const l = (await claim(pool, s, 'survivor'))!;
    expect(l.jobId).toBe(dead.jobId);
    expect(BigInt(l.token)).toBeGreaterThan(BigInt(dead.token));
    await transition(pool, l, 'RUNNING'); await transition(pool, l, 'SUCCEEDED');
    const attempts = await withScope(pool, s, c => c.query(`SELECT outcome FROM oge.job_attempts WHERE job_id=$1 ORDER BY attempt_no`, [l.jobId]));
    expect(attempts.rows.map(r => r.outcome)).toEqual(['LEASE_EXPIRED', 'SUCCEEDED']);
  }, 60_000);
  it('killed after an external effect was marked IN_FLIGHT → UNKNOWN_REMOTE, never re-claimed (no duplicate post/spend)', async () => {
    const s = await freshBrand(pool, 'crash2');
    await enqueue(pool, s, job('c2'));
    const dead = await crashWorker(s.tenantId, 'after_dispatch', 1500);
    await new Promise(r => setTimeout(r, 1700));
    expect(await recoverExpiredLeases(pool, s)).toEqual({ retried: 0, unknownRemote: 1, deadLetter: 0 });
    expect(await claim(pool, s, 'survivor')).toBeNull();
    const st = await getJob(pool, s, dead.jobId);
    expect(st.state).toBe('UNKNOWN_REMOTE');
    const ob = await withScope(pool, s, c => c.query(`SELECT count(*)::int n FROM oge.outbox WHERE job_id=$1`, [dead.jobId]));
    expect(ob.rows[0].n).toBe(1);
  }, 60_000);
});

describe('global emergency stop (operator only)', () => {
  it('blocks claims across all tenants until cleared by owner', async () => {
    const s = await freshBrand(pool, 'gstop');
    await enqueue(pool, s, job('g'));
    const owner = ownerPool();
    await expect(pool.query(`SELECT oge.global_stop('tenant tries global','x')`)).rejects.toThrow(/permission denied/); // review #4
    const id = (await owner.query(`SELECT oge.global_stop('test global stop','operator') AS id`)).rows[0].id;
    try {
      expect(await claim(pool, s, 'w')).toBeNull();
    } finally {
      await owner.query(`UPDATE oge.stops SET active=false, cleared_at=now() WHERE id=$1`, [id]); // always clear
      await owner.end();
    }
    expect(await claim(pool, s, 'w')).not.toBeNull();
  });
});

describe('audit M-10: idempotency key binds kind / autonomy / campaign, not just payload', async () => {
  const { enqueue: enq, ConflictError: CE } = await import('../../engines/orchestrator/tasks.js');
  const { appPool: ap, freshBrand: fb } = await import('../helpers/db.js');
  it('same key + same payload but different kind or autonomy class → ConflictError', async () => {
    const p = ap(2); const s = await fb(p, 'm10');
    try {
      const base = { kind: 'research', operation: 'op', logicalId: 'same', revision: 1, payload: { a: 1 }, autonomyClass: 'A0' as const };
      expect((await enq(p, s, base)).created).toBe(true);
      expect((await enq(p, s, base)).created).toBe(false);
      await expect(enq(p, s, { ...base, kind: 'publish' })).rejects.toBeInstanceOf(CE);
      await expect(enq(p, s, { ...base, autonomyClass: 'A2' })).rejects.toBeInstanceOf(CE);
    } finally { await p.end(); }
  });
});
