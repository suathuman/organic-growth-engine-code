/**
 * Agent bridge queue + runner against the real oge_test schema (migration 0050) with a FAKE codex binary: idempotency, budget cap,
 * failure/retry with backoff, timeout, dry-run guarantees, guard triggers and role boundaries. No network, no provider, no credits.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, operatorPool } from '../helpers/db.js';
import { claim, enqueue, getTask, setDailyCap, cancel, results } from '../../libraries/agent-bridge/queue.js';
import { runOnce } from '../../libraries/agent-bridge/runner.js';
import { schemaErrors } from '../../libraries/agent-bridge/validate.js';
import type { TaskContract } from '../../libraries/agent-bridge/contract.js';

const ROOT = path.join(process.env.OGE_TEST_RUN_DIR ?? path.join('/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/daten/tmp', `ab-${process.pid}`), `agent-bridge-${randomUUID().slice(0, 8)}`);
const BRANDS = path.join(ROOT, 'brands'), RUNS = path.join(ROOT, 'runs'), OUT = path.join(ROOT, 'out');
const FAKE = path.join(ROOT, 'fake-codex');

let app: Pool, op: Pool;
let S: { tenantId: string; brandId: string }; let slug: string;

beforeAll(async () => {
  for (const d of [BRANDS, RUNS, OUT]) fs.mkdirSync(d, { recursive: true });
  // the runner scrubs PATH, so the fake is a sh wrapper with the absolute node path baked in
  fs.writeFileSync(FAKE, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve('tests/fakes/fake-codex.mjs')}" "$@"\n`, { mode: 0o755 });
  app = appPool(4); op = operatorPool(1);
  S = await freshBrand(app, 'agent-bridge');
  slug = (await withScope(app, S, c => c.query('SELECT slug FROM oge.brands WHERE id=$1', [S.brandId]))).rows[0].slug;
  fs.writeFileSync(path.join(BRANDS, `${slug}.json`), JSON.stringify({ schema_version: '1', slug, display_name: 'test brand', project_root: ROOT, brief: [], research: [],
    product_references: { catalogue: null, photo_dir: null }, prompt_library: { templates_file: null, template_id_regex: '^### ([A-Z][0-9]+) ' },
    output_root: OUT, budget: { credit_unit: 'test_credits', suggested_daily_credit_cap: 0 }, providers: {} }));
});
afterAll(async () => { await app?.end(); await op?.end(); });

const REF = () => { const p = path.join(ROOT, `ref-${randomUUID().slice(0, 6)}.jpg`); fs.writeFileSync(p, 'ref'); return p; };
function task(over: { dry?: boolean; mode?: string; est?: number; max?: number; brief?: string; extra?: Record<string, unknown>; maxAttempts?: number; timeout?: number } = {}): TaskContract {
  const id = randomUUID(); const dry = over.dry ?? true;
  return { contract_version: '1', task_id: id, brand: slug, task_type: dry ? 'plan.production' : 'image.catalog', created_by: 'claude', owner: 'codex', dry_run: dry,
    max_attempts: over.maxAttempts ?? 3,
    inputs: { brief: over.brief ?? `brief ${id}`, product_refs: dry ? [] : [REF()], prompt_template_id: null, parameters: { fake_mode: over.mode ?? 'plan', ...over.extra } },
    constraints: { aspect: '4:5', duration_s: null, resolution: '2k', count: 1, timeout_s: over.timeout ?? 60 },
    budget: { estimated_credits: dry ? 0 : over.est ?? 2, max_credits: dry ? 0 : over.max ?? 6 },
    output_dir: path.join(OUT, id), acceptance: { checks: [{ id: 'files', kind: 'file_exists', description: 'a file exists' }] } };
}
const opts = { codexBin: FAKE, brandsDir: BRANDS, runsDir: RUNS, agentLabel: 'fake-codex' as const, backoffBaseS: 30 };
const enq = (t: TaskContract) => enqueue(app, S.tenantId, t, { brandsDir: BRANDS });
/** Lets queued retries become due now (the app role may move not_before; identity stays immutable). */
const due = () => withScope(app, S, c => c.query(`UPDATE oge.agent_tasks SET not_before=now() - interval '1 second' WHERE brand_id=$1 AND status='queued' AND not_before IS NOT NULL`, [S.brandId]));
/** Drains other queued tasks of this test brand so each test claims only its own task. */
const drain = () => withScope(app, S, c => c.query(`UPDATE oge.agent_tasks SET status='cancelled', last_error='test drain' WHERE brand_id=$1 AND status='queued'`, [S.brandId]));

describe('agent bridge — queue + runner (fake codex)', () => {
  it('happy dry run: plan only, manifest valid, file hashed by the runner, task done with result "planned"', async () => {
    await drain();
    const t = task(); expect((await enq(t)).status).toBe('queued');
    const r = await runOnce(app, S, opts);
    expect(r.taskId).toBe(t.task_id); expect(r.outcome?.status).toBe('done');
    const m = JSON.parse(fs.readFileSync(r.manifestPath!, 'utf8'));
    expect(schemaErrors('manifest', m)).toEqual([]);
    expect(m.status).toBe('planned'); expect(m.credits_spent).toBe(0); expect(m.provider_jobs).toEqual([]);
    expect(m.files.map((f: { path: string }) => f.path)).toEqual(['plan.md']);
    expect(m.executor).toMatchObject({ agent: 'fake-codex', network: false, sandbox: 'workspace-write', exit_code: 0 });
    const row = await getTask(app, S, t.task_id); expect(row).toMatchObject({ status: 'done', attempts: 1 });
    expect((await results(app, S, t.task_id)).map(x => x.status)).toEqual(['planned']);
    // the fake saw a scrubbed env and no provider dir on PATH
    const seen = JSON.parse(fs.readFileSync(path.join(t.output_dir, '.oge-tmp', fs.readdirSync(path.join(t.output_dir, '.oge-tmp')).find(f => f.startsWith('seen-'))!), 'utf8'));
    expect(seen.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin'); expect(seen.args).toContain('--ignore-user-config');
  });

  it('idempotency: the same brand+type+inputs is not queued twice (also after done); dry run and real are distinct; cancelled may be re-queued', async () => {
    await drain();
    const a = task({ brief: 'idem brief' });
    const b = { ...a, task_id: randomUUID(), output_dir: path.join(OUT, 'other') };
    expect((await enq(a)).status).toBe('queued');
    const dup = await enq(b); expect(dup).toMatchObject({ status: 'duplicate', taskId: a.task_id, existingStatus: 'queued' });
    await runOnce(app, S, opts);
    expect(await enq({ ...b, task_id: randomUUID() })).toMatchObject({ status: 'duplicate', existingStatus: 'done' });
    const ref = REF();
    const realA = task({ dry: false, brief: 'idem real' }); realA.inputs.product_refs = [ref];
    const realB = { ...realA, task_id: randomUUID() };
    expect((await enq(realA)).status).toBe('queued');
    expect(await cancel(app, S, realA.task_id, 'test')).toBe(true);
    expect((await enq(realB)).status).toBe('queued');   // a cancelled twin does not block
    await drain();
  });

  it('budget: no cap → real task not claimed; cap 10 → first max-6 task claimed, second skipped; after a 4-credit spend the second fits', async () => {
    await drain();
    const t1 = task({ dry: false, mode: 'spend', max: 6, extra: { credits: 4 } });
    const t2 = task({ dry: false, mode: 'spend', max: 6, extra: { credits: 4 } });
    await enq(t1); await enq(t2);
    let c = await claim(app, S, 'codex', 'w1');
    expect(c.task).toBeNull(); expect(c.skipped.map(x => x.reason).join()).toMatch(/no daily credit cap/);
    await expect(withScope(app, { tenantId: S.tenantId }, q => q.query('INSERT INTO oge.agent_brand_budgets(tenant_id, brand_id, daily_credit_cap) VALUES ($1,$2,1000)', [S.tenantId, S.brandId]))).rejects.toThrow();
    await setDailyCap(op, S.tenantId, S.brandId, 10);
    const r1 = await runOnce(app, S, opts);   // claims t1 (6 ≤ 10), spends 4
    expect(r1.taskId).toBe(t1.task_id); expect(r1.outcome?.status).toBe('done');
    expect(Number((await getTask(app, S, t1.task_id))!.spent_credits)).toBe(4);
    // now committed = 4; t2 max 6 → 10 ≤ 10 fits
    const r2 = await runOnce(app, S, opts); expect(r2.taskId).toBe(t2.task_id);
    // a third task no longer fits (8 + 6 > 10)
    const t3 = task({ dry: false, mode: 'spend', max: 6 }); await enq(t3);
    c = await claim(app, S, 'codex', 'w1');
    expect(c.task).toBeNull(); expect(c.skipped[0]).toMatchObject({ id: t3.task_id }); expect(c.skipped[0]!.reason).toMatch(/cap 10 would be exceeded/);
    expect((await getTask(app, S, t3.task_id))!.last_error).toMatch(/cap/);
    await drain();
  });

  it('concurrent claims cannot both pass the cap (advisory lock per brand)', async () => {
    await drain();
    await setDailyCap(op, S.tenantId, S.brandId, 1000);
    const used = Number((await withScope(app, S, c => c.query(`SELECT coalesce(sum(spent_credits),0) n FROM oge.agent_tasks WHERE brand_id=$1 AND NOT dry_run`, [S.brandId]))).rows[0].n);
    await setDailyCap(op, S.tenantId, S.brandId, used + 6);
    const a = task({ dry: false, max: 6 }), b = task({ dry: false, max: 6 }); await enq(a); await enq(b);
    const [x, y] = await Promise.all([claim(app, S, 'codex', 'wa'), claim(app, S, 'codex', 'wb')]);
    expect([x.task, y.task].filter(Boolean).length).toBe(1);
    await withScope(app, S, c => c.query(`UPDATE oge.agent_tasks SET status='cancelled' WHERE brand_id=$1 AND status IN ('queued','claimed')`, [S.brandId]));
  });

  it('failure/retry: clean failures back off (not claimable early), then fail after max_attempts; manifests per attempt', async () => {
    await drain();
    const t = task({ mode: 'fail', maxAttempts: 3 }); await enq(t);
    const r1 = await runOnce(app, S, opts);
    expect(r1.outcome).toMatchObject({ status: 'queued', backoffS: 30 });
    let row = (await getTask(app, S, t.task_id))!;
    expect(row).toMatchObject({ status: 'queued', attempts: 1 }); expect(row.not_before!.getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect((await runOnce(app, S, opts)).taskId).toBeNull();   // backoff respected
    await due(); expect((await runOnce(app, S, opts)).outcome).toMatchObject({ status: 'queued', backoffS: 60 });
    await due(); expect((await runOnce(app, S, opts)).outcome).toMatchObject({ status: 'failed', needsHuman: false });
    row = (await getTask(app, S, t.task_id))!;
    expect(row).toMatchObject({ status: 'failed', attempts: 3, needs_human: false }); expect(row.last_error).toMatch(/attempts exhausted/);
    expect((await results(app, S, t.task_id)).map(x => x.attempt)).toEqual([1, 2, 3]);
    expect(fs.readdirSync(path.join(RUNS, t.task_id)).sort()).toEqual(['attempt-1', 'attempt-2', 'attempt-3']);
  });

  it('a real attempt that failed after spending goes to a human and blocks a duplicate re-enqueue', async () => {
    await drain();
    await setDailyCap(op, S.tenantId, S.brandId, 100000);
    const t = task({ dry: false, mode: 'spend_fail', max: 6 }); await enq(t);
    const r = await runOnce(app, S, opts);
    expect(r.outcome).toMatchObject({ status: 'failed', needsHuman: true });
    const row = (await getTask(app, S, t.task_id))!;
    expect(row.needs_human).toBe(true); expect(Number(row.spent_credits)).toBe(2);
    expect((await enq({ ...t, task_id: randomUUID() })).status).toBe('duplicate');
  });

  it('a real attempt that died without a valid final report is not retried blindly (spend unknown)', async () => {
    await drain();
    const t = task({ dry: false, mode: 'fail', max: 6 }); await enq(t);
    const r = await runOnce(app, S, opts);
    expect(r.outcome).toMatchObject({ status: 'failed', needsHuman: true });
    expect((await getTask(app, S, t.task_id))!.last_error).toMatch(/spend uncertain/);
  });

  it('timeout: a hung dry run is killed and re-queued with the timeout recorded', async () => {
    await drain();
    const t = task({ mode: 'sleep', maxAttempts: 2 }); await enq(t);
    const r = await runOnce(app, S, { ...opts, timeoutOverrideMs: 1500 });
    expect(r.outcome?.status).toBe('queued');
    const m = JSON.parse(fs.readFileSync(r.manifestPath!, 'utf8'));
    expect(m.executor.timed_out).toBe(true); expect(m.errors.join()).toMatch(/timed out/);
    await drain();
  });

  it('dry-run guard: media output or a declined task never counts as done', async () => {
    await drain();
    const t = task({ mode: 'media', maxAttempts: 1 }); await enq(t);
    const r = await runOnce(app, S, opts);
    expect(r.outcome?.status).toBe('failed');
    expect(JSON.parse(fs.readFileSync(r.manifestPath!, 'utf8')).errors.join()).toMatch(/non-plan files: image\.png/);
    const d = task({ mode: 'declined' }); await enq(d);
    const rd = await runOnce(app, S, opts);
    expect(rd.outcome).toMatchObject({ status: 'failed', needsHuman: false }); expect(rd.outcome!.reason).toMatch(/declined/);
  });

  it('guards: identity immutable, done needs a result, terminal is final, results append-only, app cannot delete', async () => {
    await drain();
    const t = task(); await enq(t);
    const upd = (sql: string) => withScope(app, S, c => c.query(sql, [t.task_id]));
    await expect(upd(`UPDATE oge.agent_tasks SET contract='{}' WHERE id=$1`)).rejects.toThrow(/immutable/);
    await expect(upd(`UPDATE oge.agent_tasks SET max_credits=99 WHERE id=$1`)).rejects.toThrow(/immutable/);
    await expect(upd(`UPDATE oge.agent_tasks SET status='done' WHERE id=$1`)).rejects.toThrow(/not allowed/);
    await upd(`UPDATE oge.agent_tasks SET status='claimed', attempts=1 WHERE id=$1`);
    await upd(`UPDATE oge.agent_tasks SET status='running' WHERE id=$1`);
    await expect(upd(`UPDATE oge.agent_tasks SET status='done' WHERE id=$1`)).rejects.toThrow(/requires a stored result/);
    await upd(`UPDATE oge.agent_tasks SET status='failed' WHERE id=$1`);
    await expect(upd(`UPDATE oge.agent_tasks SET status='queued' WHERE id=$1`)).rejects.toThrow(/terminal/);
    await expect(upd(`DELETE FROM oge.agent_tasks WHERE id=$1`)).rejects.toThrow();
    const done = (await withScope(app, S, c => c.query(`SELECT task_id FROM oge.agent_task_results WHERE brand_id=$1 LIMIT 1`, [S.brandId]))).rows[0].task_id;
    await expect(withScope(app, S, c => c.query(`UPDATE oge.agent_task_results SET credits_spent=0 WHERE task_id=$1`, [done]))).rejects.toThrow();
  });

  it('strict brand scope: another brand of the same tenant cannot see the tasks', async () => {
    const otherBrand = randomUUID();
    await withScope(app, { tenantId: S.tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'other','USD','UTC')`,
      [otherBrand, S.tenantId, `o-${otherBrand.slice(0, 8)}`]));
    const n = await withScope(app, { tenantId: S.tenantId, brandId: otherBrand }, c => c.query('SELECT count(*)::int n FROM oge.agent_tasks'));
    expect(n.rows[0].n).toBe(0);
  });
});
