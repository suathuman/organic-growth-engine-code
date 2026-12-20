/** Agent bridge (ADR-031): contract + manifest schemas, brand context files, idempotency key, retry decision, codex invocation. No DB, no network. */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BRANDS_DIR, checkContract, idempotencyKey, isInside, loadBrandContext, templateIds, type TaskContract } from '../../libraries/agent-bridge/contract.js';
import { schemaErrors, SCHEMA_DIR } from '../../libraries/agent-bridge/validate.js';
import { decideOutcome } from '../../libraries/agent-bridge/queue.js';
import { buildCodexInvocation, buildInstructions } from '../../libraries/agent-bridge/codex.js';

const FG = loadBrandContext('fantezi-giyim');
const contract = (over: Partial<TaskContract> = {}): TaskContract => ({
  contract_version: '1', task_id: randomUUID(), brand: 'fantezi-giyim', task_type: 'image.catalog', created_by: 'claude', owner: 'codex', dry_run: true,
  inputs: { brief: 'Plan a ghost-mannequin catalog set for a satin robe.', product_refs: [], prompt_template_id: 'A1', parameters: { colour: 'champagne' } },
  constraints: { aspect: '4:5', duration_s: null, resolution: '2k', count: 3, timeout_s: 600 },
  budget: { estimated_credits: 0, max_credits: 0 },
  output_dir: path.join(FG.output_root, 'unit-test'),
  acceptance: { checks: [{ id: 'plan', kind: 'file_exists', description: 'plan.md exists', value: 'plan.md' }] },
  ...over,
});

describe('agent bridge — schemas', () => {
  it('every schema file compiles under strict ajv and a valid contract passes', () => {
    expect(fs.readdirSync(SCHEMA_DIR).filter(f => f.endsWith('.schema.json')).length).toBe(4);
    expect(schemaErrors('task', contract())).toEqual([]);
  });
  it('rejects unknown fields, bad enums, bad ids, relative and off-SSD paths', () => {
    expect(schemaErrors('task', { ...contract(), extra: 1 }).join()).toMatch(/additional/);
    expect(schemaErrors('task', contract({ task_type: 'post.publish' as never })).join()).toMatch(/allowed/);
    expect(schemaErrors('task', contract({ task_id: 'nope' })).length).toBeGreaterThan(0);
    expect(schemaErrors('task', contract({ output_dir: '/tmp/x' })).length).toBeGreaterThan(0);
    expect(schemaErrors('task', contract({ created_by: 'codex' as never })).length).toBeGreaterThan(0);
    const c = contract(); c.inputs.product_refs = ['relative/ref.jpg'];
    expect(schemaErrors('task', c).length).toBeGreaterThan(0);
    expect(schemaErrors('task', contract({ acceptance: { checks: [] } })).length).toBeGreaterThan(0);
  });
  it('manifest schema: rejects absolute or parent file paths and bad hashes', () => {
    const m = { manifest_version: '1', task_id: randomUUID(), brand: 'fantezi-giyim', task_type: 'image.catalog', attempt: 1, status: 'planned', dry_run: true,
      started_at: '2026-12-18T10:00:00.000Z', finished_at: '2026-12-18T10:01:00Z',
      executor: { agent: 'codex', cli_version: 'codex-cli 0.169.0', model: null, exit_code: 0, timed_out: false, sandbox: 'workspace-write', network: false },
      output_dir: FG.output_root + '/x', files: [{ path: 'plan.md', sha256: 'a'.repeat(64), bytes: 10, kind: 'text' }], provider_jobs: [], credits_spent: 0, qc: [],
      logs: { events: 'e', stderr: 's', last_message: 'l', instructions: 'i' }, errors: [], summary: '' };
    expect(schemaErrors('manifest', m)).toEqual([]);
    for (const p of ['/etc/passwd', '../x', 'a/../../x']) expect(schemaErrors('manifest', { ...m, files: [{ ...m.files[0], path: p }] }).length).toBeGreaterThan(0);
    expect(schemaErrors('manifest', { ...m, files: [{ ...m.files[0], sha256: 'xyz' }] }).length).toBeGreaterThan(0);
    expect(schemaErrors('manifest', { ...m, status: 'posted' }).length).toBeGreaterThan(0);
  });
  it('codex report schema is strict-mode shaped: every property required, no additional properties anywhere', () => {
    const s = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, 'codex-report.v1.schema.json'), 'utf8'));
    const walk = (n: Record<string, unknown>) => {
      if (n.type === 'object') { expect(n.additionalProperties).toBe(false); expect([...(n.required as string[])].sort()).toEqual(Object.keys(n.properties as object).sort()); }
      for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v as Record<string, unknown>);
    };
    walk(s);
  });
});

describe('agent bridge — brand context', () => {
  it('every config/brands/*.json validates and names its own slug; fantezi-giyim template ids come from its library', () => {
    const files = fs.readdirSync(BRANDS_DIR).filter(f => f.endsWith('.json'));
    expect(files).toEqual(expect.arrayContaining(['fantezi-giyim.json', 'scalpriva.json']));
    for (const f of files) expect(loadBrandContext(f.replace(/\.json$/, '')).slug).toBe(f.replace(/\.json$/, ''));
    const ids = templateIds(FG);
    for (const id of ['A1', 'A3', 'C1', 'D1']) expect(`${id}:${ids.has(id)}`).toBe(`${id}:true`);
    expect(ids.has('Z9')).toBe(false);
  });
  it('semantic checks: dry run warns about missing refs, a real task rejects them; output_dir must stay in output_root; dry run reserves 0', () => {
    const dry = contract(); dry.inputs.product_refs = [FG.project_root + '/daten/does-not-exist.jpg'];
    expect(checkContract(dry).warnings.join()).toMatch(/does not exist/);
    const real = contract({ dry_run: false, budget: { estimated_credits: 2, max_credits: 4 } }); real.inputs.product_refs = dry.inputs.product_refs;
    expect(() => checkContract(real)).toThrow(/does not exist/);
    expect(() => checkContract(contract({ output_dir: '/Volumes/MENTIS SSD/PROJEKTE/scalpriva/x' }))).toThrow(/output_root/);
    expect(() => checkContract(contract({ output_dir: FG.output_root + '/../../escape' }))).toThrow();
    expect(() => checkContract(contract({ budget: { estimated_credits: 0, max_credits: 5 } }))).toThrow(/reserves no credits/);
    expect(() => checkContract(contract({ dry_run: false, budget: { estimated_credits: 5, max_credits: 2 } }))).toThrow(/max_credits/);
    expect(checkContract(contract({ inputs: { ...contract().inputs, prompt_template_id: 'Z9' } })).warnings.join()).toMatch(/Z9 not found/);
  });
  it('isInside rejects parent segments and siblings with a shared prefix', () => {
    expect(isInside('/Volumes/MENTIS SSD/a', '/Volumes/MENTIS SSD/a/b')).toBe(true);
    expect(isInside('/Volumes/MENTIS SSD/a', '/Volumes/MENTIS SSD/ab')).toBe(false);
    expect(isInside('/Volumes/MENTIS SSD/a', '/Volumes/MENTIS SSD/a/../b')).toBe(false);
  });
});

describe('agent bridge — idempotency key', () => {
  it('is stable under key order and task_id, and changes with brand, type, inputs or dry_run', () => {
    const a = contract(), b = contract();
    b.inputs = { parameters: { colour: 'champagne' }, prompt_template_id: 'A1', product_refs: [], brief: a.inputs.brief };
    expect(idempotencyKey(a)).toBe(idempotencyKey(b));
    expect(idempotencyKey(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(idempotencyKey({ ...a, dry_run: false })).not.toBe(idempotencyKey(a));
    expect(idempotencyKey({ ...a, task_type: 'image.scene' })).not.toBe(idempotencyKey(a));
    expect(idempotencyKey({ ...a, brand: 'scalpriva' })).not.toBe(idempotencyKey(a));
    expect(idempotencyKey({ ...a, inputs: { ...a.inputs, parameters: { colour: 'ink black' } } })).not.toBe(idempotencyKey(a));
    expect(idempotencyKey({ ...a, constraints: { ...a.constraints, aspect: '9:16' } })).not.toBe(idempotencyKey(a));
    expect(idempotencyKey({ ...a, constraints: { ...a.constraints, timeout_s: 1800 } })).toBe(idempotencyKey(a));
  });
});

describe('agent bridge — retry decision', () => {
  const base = { dryRun: false, attempts: 1, maxAttempts: 3, creditsSpent: 0, providerJobs: 0, timedOut: false, executorStarted: true };
  it('success and planned are done; declined fails without retry', () => {
    expect(decideOutcome({ ...base, result: 'done' }).status).toBe('done');
    expect(decideOutcome({ ...base, result: 'planned' }).status).toBe('done');
    expect(decideOutcome({ ...base, result: 'declined' })).toMatchObject({ status: 'failed', needsHuman: false, backoffS: null });
  });
  it('a clean failure retries with exponential backoff until attempts are exhausted', () => {
    expect(decideOutcome({ ...base, result: 'failed' })).toMatchObject({ status: 'queued', backoffS: 60 });
    expect(decideOutcome({ ...base, result: 'failed', attempts: 2 })).toMatchObject({ status: 'queued', backoffS: 120 });
    expect(decideOutcome({ ...base, result: 'failed', attempts: 3 })).toMatchObject({ status: 'failed', needsHuman: false });
    expect(decideOutcome({ ...base, result: 'failed', attempts: 2, maxAttempts: 10, backoffBaseS: 1000, backoffMaxS: 1500 }).backoffS).toBe(1500);
  });
  it('a real failure with spend, provider jobs or a timeout goes to a human (no blind retry); a dry-run timeout retries', () => {
    expect(decideOutcome({ ...base, result: 'failed', creditsSpent: 1 })).toMatchObject({ status: 'failed', needsHuman: true });
    expect(decideOutcome({ ...base, result: 'failed', providerJobs: 1 })).toMatchObject({ status: 'failed', needsHuman: true });
    expect(decideOutcome({ ...base, result: 'infra_error', timedOut: true })).toMatchObject({ status: 'failed', needsHuman: true });
    expect(decideOutcome({ ...base, dryRun: true, result: 'failed', timedOut: true })).toMatchObject({ status: 'queued' });
    expect(decideOutcome({ ...base, result: 'infra_error', executorStarted: false })).toMatchObject({ status: 'queued' });
    expect(decideOutcome({ ...base, result: 'failed', reportValid: false })).toMatchObject({ status: 'failed', needsHuman: true });
    expect(decideOutcome({ ...base, dryRun: true, result: 'failed', reportValid: false })).toMatchObject({ status: 'queued' });
    expect(decideOutcome({ ...base, result: 'failed', reportValid: true })).toMatchObject({ status: 'queued' });
  });
});

describe('agent bridge — codex invocation', () => {
  const c = contract();
  const plan = (t: TaskContract) => buildCodexInvocation({ task: t, outputDir: t.output_dir, attemptDir: '/Volumes/MENTIS SSD/x/attempt-1', instructions: 'x', providerPath: ['/Users/lenovo/.local/bin'] });
  it('uses the non-interactive exec interface with a scoped sandbox and never the bypass flags', () => {
    const p = plan(c);
    expect(p.args.slice(0, 1)).toEqual(['exec']);
    for (const f of ['--strict-config', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--output-schema']) expect(p.args).toContain(f);
    expect(p.args[p.args.indexOf('-s') + 1]).toBe('workspace-write');
    expect(p.args[p.args.indexOf('-C') + 1]).toBe(c.output_dir);
    expect(p.args.join(' ')).not.toMatch(/dangerously|approve-for-me|danger-full-access|--add-dir|--trust/);
    for (const kv of ['approval_policy="never"', 'sandbox_workspace_write.exclude_slash_tmp=true', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'web_search="disabled"', 'allow_login_shell=false'])
      expect(p.args).toContain(kv);
  });
  it('dry run: network off and no provider directory on PATH; real run: network on with the provider dir', () => {
    const d = plan(c);
    expect(d.args).toContain('sandbox_workspace_write.network_access=false');
    expect(d.env.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin');
    const r = plan(contract({ dry_run: false, budget: { estimated_credits: 1, max_credits: 2 } }));
    expect(r.args).toContain('sandbox_workspace_write.network_access=true');
    expect(r.env.PATH!.split(':')[0]).toBe('/Users/lenovo/.local/bin');
  });
  it('the child environment is scrubbed (no inherited tokens or keys)', () => {
    process.env.OGE_FAKE_SECRET_FOR_TEST = 'x';
    try {
      const keys = Object.keys(plan(c).env).filter(k => plan(c).env[k] !== undefined);
      expect(keys.every(k => ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'OGE_TASK_ID', 'OGE_BRAND', 'OGE_DRY_RUN', 'CODEX_HOME'].includes(k))).toBe(true);
    } finally { delete process.env.OGE_FAKE_SECRET_FOR_TEST; }
  });
  it('instructions point at AGENTS.md, state the dry-run limits and list the shared brand context', () => {
    const s = buildInstructions(c, FG, { attemptDir: '/Volumes/MENTIS SSD/x/attempt-1', attempt: 1 });
    expect(s).toMatch(/AGENTS\.md/); expect(s).toMatch(/DRY RUN/); expect(s).toMatch(/credits_spent 0/);
    expect(s).toContain(FG.prompt_library.templates_file!); expect(s).toContain('- parameters: {"colour":"champagne"}');
  });
});
