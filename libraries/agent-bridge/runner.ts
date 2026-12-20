/**
 * Agent bridge runner (ADR-031): claims one queued task for an executor, runs `codex exec`, builds and validates the result manifest
 * itself (hashes, file kinds, dry-run guarantees), stores it and applies the retry/backoff decision. Nothing is ever published here.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_DIR } from '../../infrastructure/database/config.js';
import type { Pool } from '../../infrastructure/database/db.js';
import { canonicalJson } from '../canonical/canonical-json.js';
import { buildCodexInvocation, buildInstructions, codexVersion, providerPathFor, runCodex, TMP_SUBDIR, DEFAULT_CODEX_BIN } from './codex.js';
import { isInside, loadBrandContext, sha256, type TaskContract } from './contract.js';
import { claim, decideOutcome, finishAttempt, markRunning, reapExpired, type BrandScope, type ResultStatus, type TaskRow } from './queue.js';
import { assertSchema, schemaErrors } from './validate.js';

export const RUNS_DIR = path.join(PROJECT_DIR, 'daten', 'agent-bridge', 'runs');
const DRY_RUN_EXT = new Set(['.md', '.json', '.txt']);
const KIND: Record<string, string> = { '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.mp4': 'video', '.mov': 'video', '.webm': 'video',
  '.wav': 'audio', '.mp3': 'audio', '.m4a': 'audio', '.json': 'json', '.md': 'text', '.txt': 'text', '.csv': 'text' };

export interface RunnerOptions {
  executor?: 'codex'; workerId?: string; codexBin?: string; model?: string | null; brandsDir?: string; runsDir?: string;
  backoffBaseS?: number; backoffMaxS?: number; timeoutOverrideMs?: number; agentLabel?: 'codex' | 'fake-codex';
}
export interface RunnerReport { taskId: string | null; skipped: { id: string; reason: string }[]; reaped: number; outcome?: ReturnType<typeof decideOutcome>; manifestPath?: string; resultStatus?: ResultStatus | 'infra_error' }

interface FileEntry { path: string; sha256: string; bytes: number; kind: string; description?: string }

/** Every regular file under dir (relative paths), skipping the scratch dir; symlinks are reported as errors, never followed. */
function listFiles(dir: string, errors: string[]): Map<string, FileEntry> {
  const out = new Map<string, FileEntry>();
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name), rel = path.relative(dir, abs);
      if (rel === TMP_SUBDIR || rel.startsWith(TMP_SUBDIR + path.sep)) continue;
      if (e.isSymbolicLink()) { errors.push(`symlink not allowed in output: ${rel}`); continue; }
      if (e.isDirectory()) { walk(abs); continue; }
      if (!e.isFile()) continue;
      const buf = fs.readFileSync(abs);
      out.set(rel, { path: rel, sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length, kind: KIND[path.extname(rel).toLowerCase()] ?? 'other' });
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

const nowIso = () => new Date().toISOString();

/** One runner cycle for one brand: reap expired leases, claim, execute, record. Returns what happened (never throws for task-level failures). */
export async function runOnce(pool: Pool, s: BrandScope, opts: RunnerOptions = {}): Promise<RunnerReport> {
  const executor = opts.executor ?? 'codex';
  const workerId = opts.workerId ?? `${os.hostname()}:${process.pid}`;
  const reaped = await reapExpired(pool, s);
  const { task, skipped } = await claim(pool, s, executor, workerId);
  if (!task) return { taskId: null, skipped, reaped };
  return { ...(await execute(pool, s, task, opts)), skipped, reaped };
}

async function execute(pool: Pool, s: BrandScope, task: TaskRow, opts: RunnerOptions): Promise<Omit<RunnerReport, 'skipped' | 'reaped'>> {
  const t = task.contract as TaskContract;
  const attempt = task.attempts;
  const attemptDir = path.join(opts.runsDir ?? RUNS_DIR, t.task_id, `attempt-${attempt}`);
  const errors: string[] = [];
  const startedAt = nowIso();
  let infra: string | null = null;
  let run: Awaited<ReturnType<typeof runCodex>> | null = null;
  let report: { status: ResultStatus; summary: string; files: { path: string; description: string }[]; provider_jobs: { provider: string; job_id: string; model: string | null; credits: number }[]; credits_spent: number; qc: { check_id: string; passed: boolean | null; note: string }[]; errors: string[] } | null = null;
  const brand = loadBrandContext(t.brand, opts.brandsDir);
  const logs = { events: path.join(attemptDir, 'events.jsonl'), stderr: path.join(attemptDir, 'stderr.log'), last_message: path.join(attemptDir, 'last-message.json'), instructions: path.join(attemptDir, 'instructions.md') };
  let before = new Map<string, FileEntry>();
  try {
    if (!isInside(brand.output_root, t.output_dir)) throw new Error(`output_dir outside brand output_root`);
    fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
    if (fs.readdirSync(attemptDir).length) throw new Error(`attempt dir not empty: ${attemptDir}`);   // never overwrite an earlier attempt's records
    fs.mkdirSync(path.join(t.output_dir, TMP_SUBDIR), { recursive: true });
    before = listFiles(t.output_dir, []);
    const instructions = buildInstructions(t, brand, { attemptDir, attempt });
    fs.writeFileSync(logs.instructions, instructions, { flag: 'wx' });
    fs.writeFileSync(path.join(attemptDir, 'task.json'), JSON.stringify(t, null, 2) + '\n', { flag: 'wx' });
    const plan = buildCodexInvocation({ bin: opts.codexBin, task: t, outputDir: t.output_dir, attemptDir, instructions, model: opts.model ?? null, providerPath: providerPathFor(brand) });
    fs.writeFileSync(path.join(attemptDir, 'invocation.json'), JSON.stringify({ bin: plan.bin, args: plan.args, cwd: plan.cwd, network: plan.network, envKeys: Object.keys(plan.env).sort() }, null, 2) + '\n', { flag: 'wx' });
    await markRunning(pool, s, task.id);
    run = await runCodex(plan, opts.timeoutOverrideMs ?? t.constraints.timeout_s * 1000, logs.events, logs.stderr);
    if (run.spawnError) infra = `executor did not start: ${run.spawnError}`;
    else if (run.timedOut) errors.push(`timed out after ${t.constraints.timeout_s}s`);
    else if (run.exitCode !== 0) errors.push(`executor exit code ${run.exitCode}${run.signal ? ` (${run.signal})` : ''}`);
    if (!infra && fs.existsSync(logs.last_message)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(logs.last_message, 'utf8'));
        const errs = schemaErrors('codexReport', parsed);
        if (errs.length) errors.push(`final report invalid: ${errs.join('; ')}`); else report = parsed;
      } catch (e) { errors.push(`final report is not JSON: ${(e as Error).message}`); }
    } else if (!infra && !run.timedOut) errors.push('executor wrote no final report');
  } catch (e) {
    infra = `runner error before execution: ${(e as Error).message}`;
  }

  // ---- manifest (built by the runner; Codex's file list is only a description source) ----
  const after = infra ? new Map<string, FileEntry>() : listFiles(t.output_dir, errors);
  const files: FileEntry[] = [];
  for (const [rel, f] of after) {
    const prev = before.get(rel);
    if (prev && prev.sha256 === f.sha256) continue;   // unchanged from before this attempt
    const desc = report?.files.find(x => path.normalize(x.path) === rel)?.description;
    files.push(desc ? { ...f, description: desc.slice(0, 1000) } : f);
  }
  for (const rf of report?.files ?? []) {
    const abs = path.resolve(t.output_dir, rf.path);
    if (!isInside(t.output_dir, abs)) errors.push(`reported file outside output_dir: ${rf.path}`);
    else if (!after.has(path.relative(t.output_dir, abs))) errors.push(`reported file missing: ${rf.path}`);
  }
  const providerJobs = (report?.provider_jobs ?? []).map(j => ({ provider: j.provider.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 32).padEnd(2, '-'), job_id: j.job_id.slice(0, 200) || '?', model: j.model, credits: Math.max(0, j.credits) }));
  let credits = Math.max(0, report?.credits_spent ?? 0, providerJobs.reduce((a, j) => a + j.credits, 0));
  let status: ResultStatus = report?.status ?? 'failed';
  if (report?.errors.length) errors.push(...report.errors.map(e => `executor: ${e}`.slice(0, 4000)));
  if (t.dry_run) {
    const bad = files.filter(f => !DRY_RUN_EXT.has(path.extname(f.path).toLowerCase()));
    if (bad.length) errors.push(`dry run produced non-plan files: ${bad.map(f => f.path).join(', ')}`);
    if (credits > 0 || providerJobs.length) errors.push('dry run reported provider jobs or credits');
    if (status === 'done') status = 'planned';
    if (bad.length || credits > 0 || providerJobs.length) status = 'failed';
    credits = 0;   // a dry run has no network and no provider on PATH; a reported spend is a contract violation, not a spend
  }
  if (credits > Number(task.max_credits)) { errors.push(`reported spend ${credits} exceeds task max ${task.max_credits}`); status = 'failed'; }
  if ((status === 'done' || status === 'planned') && (errors.length && errors.some(e => !e.startsWith('executor: ')) || run?.exitCode !== 0)) status = 'failed';
  const resultStatus: ResultStatus | 'infra_error' = infra ? 'infra_error' : status;

  const manifest = {
    manifest_version: '1', task_id: t.task_id, brand: t.brand, task_type: t.task_type, attempt, status, dry_run: t.dry_run,
    started_at: startedAt, finished_at: nowIso(),
    executor: { agent: opts.agentLabel ?? 'codex', cli_version: await codexVersion(opts.codexBin ?? DEFAULT_CODEX_BIN), model: opts.model ?? null,
      exit_code: run?.exitCode ?? null, timed_out: run?.timedOut ?? false, sandbox: 'workspace-write', network: !t.dry_run },
    output_dir: t.output_dir, files, provider_jobs: providerJobs, credits_spent: Math.min(credits, Number(task.max_credits)),
    qc: (report?.qc ?? []).filter(q => /^[a-z0-9_-]{1,40}$/.test(q.check_id)).map(q => ({ check_id: q.check_id, passed: q.passed, note: q.note.slice(0, 2000) })),
    logs, errors: (infra ? [infra, ...errors] : errors).slice(0, 50).map(e => e.slice(0, 4000)), summary: (report?.summary ?? '').slice(0, 8000),
  };
  let stored: Parameters<typeof finishAttempt>[3] = null;
  let manifestPath: string | undefined;
  try {
    assertSchema('manifest', manifest);
    fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
    manifestPath = path.join(attemptDir, 'manifest.json');
    const body = JSON.stringify(manifest, null, 2) + '\n';
    fs.writeFileSync(manifestPath, body, { flag: 'wx' });
    stored = { attempt, status, manifest, manifestSha256: sha256(canonicalJson(manifest)), manifestPath, creditsSpent: manifest.credits_spent };
  } catch (e) {
    infra = infra ?? `manifest rejected: ${(e as Error).message}`;
  }
  const outcome = decideOutcome({ result: stored ? resultStatus : 'infra_error', dryRun: t.dry_run, attempts: attempt, maxAttempts: task.max_attempts,
    creditsSpent: manifest.credits_spent, providerJobs: providerJobs.length, timedOut: run?.timedOut ?? false, executorStarted: !!run && !run.spawnError, reportValid: report !== null,
    error: (infra ?? errors[0] ?? null), backoffBaseS: opts.backoffBaseS, backoffMaxS: opts.backoffMaxS });
  await finishAttempt(pool, s, task.id, stored, outcome);
  return { taskId: task.id, outcome, manifestPath, resultStatus };
}
