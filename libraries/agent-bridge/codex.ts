/**
 * `codex exec` invocation for the agent bridge (ADR-031). The runner, not the prompt, enforces the boundaries:
 *  - --ignore-user-config / --ignore-rules: the owner's interactive Codex setup (plugins, MCP servers, browser, app tools) is not loaded;
 *  - workspace-write sandbox rooted at the task's output_dir; /tmp and $TMPDIR are not writable; reads elsewhere stay read-only;
 *  - network only for real (non-dry-run) tasks; web search off; approvals never (non-interactive);
 *  - a scrubbed child environment (no secrets, no inherited tokens) and no login shell, so the scrubbed PATH holds inside the sandbox;
 *  - --strict-config: an unknown -c key is an error, so a renamed setting can never silently fall back to a default.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CODE_DIR } from '../../infrastructure/database/config.js';
import type { BrandContext, TaskContract } from './contract.js';
import { schemaPath } from './validate.js';

export const DEFAULT_CODEX_BIN = process.env.OGE_CODEX_BIN ?? '/Users/lenovo/.local/bin/codex';
export const AGENTS_MD = path.join(CODE_DIR, 'AGENTS.md');
/** Scratch dir inside the output dir (the sandbox does not allow /tmp or $TMPDIR); never listed as a deliverable. */
export const TMP_SUBDIR = '.oge-tmp';

export interface CodexPlan { bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; stdin: string; network: boolean }

export function buildCodexInvocation(o: { bin?: string; task: TaskContract; outputDir: string; attemptDir: string; instructions: string; model?: string | null; providerPath?: string[] }): CodexPlan {
  const network = !o.task.dry_run;
  const args = ['exec', '--strict-config', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '-C', o.outputDir, '-s', 'workspace-write',
    '-c', 'approval_policy="never"',
    '-c', `sandbox_workspace_write.network_access=${network}`,
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'shell_environment_policy.inherit="core"',
    '-c', 'web_search="disabled"',
    '-c', 'allow_login_shell=false',   // probe 2026-12-18: a login shell re-sources the owner's profile and restores the full PATH
    '--output-schema', schemaPath('codexReport'),
    '-o', path.join(o.attemptDir, 'last-message.json'),
    ...(o.model ? ['-m', o.model] : []),
    '-'];
  // dry run: system tools only, so no provider CLI is even on PATH; real run: plus the brand's declared provider binary dirs
  const basePath = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const env: NodeJS.ProcessEnv = {
    PATH: [...(o.task.dry_run ? [] : o.providerPath ?? []), ...basePath].join(':'),
    HOME: process.env.HOME, USER: process.env.USER, LOGNAME: process.env.LOGNAME, LANG: process.env.LANG ?? 'en_US.UTF-8',
    TMPDIR: path.join(o.outputDir, TMP_SUBDIR) + '/',
    OGE_TASK_ID: o.task.task_id, OGE_BRAND: o.task.brand, OGE_DRY_RUN: o.task.dry_run ? '1' : '0',
  };
  if (process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
  return { bin: o.bin ?? DEFAULT_CODEX_BIN, args, env, cwd: o.outputDir, stdin: o.instructions, network };
}

export function providerPathFor(b: BrandContext): string[] {
  return [...new Set(Object.values(b.providers ?? {}).filter(p => p.interface === 'cli' && p.binary).map(p => path.dirname(p.binary!)))];
}

export interface CodexRun { exitCode: number | null; signal: string | null; timedOut: boolean; spawnError: string | null; durationMs: number }

/** Runs the plan, streaming stdout (JSONL events) and stderr into files. SIGTERM at the timeout, SIGKILL 10 s later. */
export function runCodex(p: CodexPlan, timeoutMs: number, eventsFile: string, stderrFile: string): Promise<CodexRun> {
  const t0 = Date.now();
  return new Promise(resolve => {
    const out = fs.openSync(eventsFile, 'wx'), err = fs.openSync(stderrFile, 'wx');
    let timedOut = false, settled = false, spawnError: string | null = null;
    const child = spawn(p.bin, p.args, { cwd: p.cwd, env: p.env, stdio: ['pipe', out, err] });
    const term = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 10_000).unref(); }, timeoutMs);
    const done = (exitCode: number | null, signal: string | null) => {
      if (settled) return; settled = true; clearTimeout(term);
      fs.closeSync(out); fs.closeSync(err);
      resolve({ exitCode, signal, timedOut, spawnError, durationMs: Date.now() - t0 });
    };
    child.on('error', e => { spawnError = e.message; done(null, null); });
    child.on('close', (code, sig) => done(code, sig));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(p.stdin);
  });
}

export async function codexVersion(bin = DEFAULT_CODEX_BIN): Promise<string | null> {
  return new Promise(resolve => {
    const c = spawn(bin, ['--version'], { env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME } });
    let s = ''; c.stdout?.on('data', d => { s += String(d); });
    c.on('error', () => resolve(null)); c.on('close', () => resolve(s.trim() || null));
  });
}

/** The instruction file handed to Codex on stdin (and kept next to the manifest for audit). */
export function buildInstructions(t: TaskContract, b: BrandContext, o: { attemptDir: string; attempt: number }): string {
  const list = (xs: (string | null | undefined)[]) => xs.filter(Boolean).map(x => `- ${x}`).join('\n') || '- (none)';
  const mode = t.dry_run
    ? `## Mode: DRY RUN
This is a planning run. Network access is off and no provider CLI is on PATH.
- Do not call Higgsfield or any other generation provider, do not spend credits, do not post anything.
- Write ONLY planning files into the output directory: \`plan.md\` (the shot list / steps you would run, with the prompt
  template ids you would use and an estimated credit cost per step) and optionally \`plan.json\`. No images, video or audio.
- Your final report must use status "planned", credits_spent 0 and an empty provider_jobs list.`
    : `## Mode: PRODUCTION
- Use providers only through their CLIs listed under "Providers". Never exceed ${t.budget.max_credits} credits for this task
  (estimate: ${t.budget.estimated_credits}). Check the price before each paid call; stop and report "failed" if the next call would exceed the max.
- Record every provider job id and its credit cost in the final report.
- Write deliverables only into the output directory. Never publish or upload anything to a social platform or store.`;
  return `# OGE agent-bridge task ${t.task_id} (attempt ${o.attempt})

Read the onboarding document first: ${AGENTS_MD}
It explains the project, the folder layout, budget rules, QC standards and how to report.

## Task
- brand: ${t.brand} (${b.display_name})
- task_type: ${t.task_type}
- created_by: ${t.created_by}
- output directory (your working directory, the only writable place): ${t.output_dir}
- runner log/manifest folder for this attempt (outside your sandbox): ${o.attemptDir}
- scratch space: ${t.output_dir}/${TMP_SUBDIR}

## Brief
${t.inputs.brief}

## Inputs
- prompt_template_id: ${t.inputs.prompt_template_id ?? '(none)'}
- parameters: ${JSON.stringify(t.inputs.parameters)}
- product references:
${list(t.inputs.product_refs)}

## Constraints
${JSON.stringify(t.constraints, null, 2)}

## Acceptance checks (report each one in qc[] by check_id)
${t.acceptance.checks.map(c => `- ${c.id} [${c.kind}]${c.value !== undefined ? ` (${JSON.stringify(c.value)})` : ''}: ${c.description}`).join('\n')}

## Shared brand context (read-only)
- brief / strategy:
${list(b.brief)}
- research:
${list(b.research ?? [])}
- product catalogue: ${b.product_references.catalogue ?? '(none)'}
- product photos: ${b.product_references.photo_dir ?? '(none yet)'}${b.product_references.note ? `\n  note: ${b.product_references.note}` : ''}
- prompt library: ${b.prompt_library.templates_file ?? '(none)'}
${list(b.prompt_library.extra ?? [])}

## Providers
${Object.entries(b.providers ?? {}).map(([k, v]) => `- ${k}: ${v.interface}${v.binary ? ` (${v.binary})` : ''}${v.note ? ` — ${v.note}` : ''}`).join('\n') || '- (none)'}

${mode}

## Report
Finish with the JSON final report required by the output schema: status (done | planned | failed | declined), summary, the files
you wrote (paths relative to the output directory), provider_jobs, credits_spent, qc (one entry per acceptance check) and errors.
If you decide not to carry out the task, report status "declined" with the reason in errors. The runner hashes the files and
writes the result manifest; do not write manifest files yourself.
`;
}
