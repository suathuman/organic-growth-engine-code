# ADR-031 — Agent bridge: Claude Code × OpenAI Codex CLI production queue

Status: accepted (2026-12-18) · Migration: 0050_agent_bridge · Spec: docs/spec/EXTENSION-005-agent-bridge.md · Level: REFERENCE_TESTED (see register)

## Context
OGE needs a second executor for production work (images, video, edit, QC) next to Claude Code. The owner chose the OpenAI Codex
CLI (`codex exec`, 0.169.0, ChatGPT login). The bridge must be reusable for every brand, must not spend or publish on its own, and
must keep the existing guarantees: budget before spend, idempotent production, no blind retry after an uncertain remote write
(ADR-025 UNKNOWN_REMOTE), secrets only in the Keychain, strict brand scoping (ADR-014).

## Decision
1. **Queue in PostgreSQL** (PG is running and is the source of truth, ADR-002), not files on the SSD. Tables `oge.agent_tasks`,
   `oge.agent_task_results` (append-only, one per attempt), `oge.agent_brand_budgets` (daily credit cap; written only by `oge_operator`).
   All three: tenant+brand FK, FORCE RLS with `scope_strict`, no DELETE for `oge_app`.
   Migration number 0050 because 0045–0047 are taken on unmerged branches (activation, community-dm).
2. **States** `queued → claimed → running → done | failed | queued (retry)`, `queued|claimed → cancelled`. A guard trigger keeps identity
   (contract, idempotency key, brand, type, dry_run, owner, output_dir, credit limits) immutable, terminal states final, spend monotonic
   and ≤ max, and requires a stored result for `done`.
3. **Idempotency key** = sha256(canonical JSON of brand slug + task_type + inputs + output-shaping constraints (aspect, duration, resolution, count; not timeout) + dry_run). `dry_run` is part of the key so a finished
   plan never blocks the real production. Partial unique index over `queued|claimed|running|done` **or `needs_human`**: failed/cancelled
   tasks may be re-queued, but not when a failure left spend uncertain.
4. **Budget** in provider credits (separate from the minor-unit money ledger). A real task is claimed only if the brand has a cap row and
   `committed today (brand timezone) + task.max_credits ≤ cap`, where committed = max_credits of in-flight tasks + spent of finished ones.
   Claims of one brand are serialised by `pg_advisory_xact_lock`. No cap row = no paid work (fail-closed).
5. **Retry**: clean failures back off exponentially (base 60 s, max 1 h) until `max_attempts`; a real attempt that timed out, reported
   provider jobs, spent credits or left no valid final report and did not succeed → `failed` + `needs_human` (no blind retry). `declined` never retries.
   Expired leases: claimed → re-queued; running real → `needs_human`.
6. **Contract files** are versioned JSON Schema (2020-12) under `libraries/agent-bridge/schemas/`: `agent-task.v1`, `agent-result-manifest.v1`,
   `codex-report.v1` (strict-mode shape for `--output-schema`) and `brand-context.v1`. Validated with ajv (now a direct devDependency;
   it was already in the lockfile via fastify).
7. **Runner writes the manifest, not Codex.** It diffs the output dir (sha256 of every file before/after), rejects symlinks and paths outside
   the output dir, checks Codex's report against the disk, enforces dry-run rules (only .md/.json/.txt, 0 credits, no provider jobs) and the
   task max, validates the manifest and stores it (file + DB row with canonical sha256).
8. **Codex invocation** (`libraries/agent-bridge/codex.ts`): `codex exec --strict-config --json --ephemeral --ignore-user-config --ignore-rules
   --skip-git-repo-check -C <output_dir> -s workspace-write -c approval_policy="never" -c sandbox_workspace_write.network_access=<!dry_run>
   -c sandbox_workspace_write.exclude_slash_tmp=true -c sandbox_workspace_write.exclude_tmpdir_env_var=true -c shell_environment_policy.inherit="core"
   -c web_search="disabled" -c allow_login_shell=false --output-schema codex-report.v1 -o <attempt>/last-message.json -` with the instructions on stdin.
   `--ignore-user-config` matters: the owner's interactive Codex config loads browser/computer-use plugins, app tools and an MCP server.
   Probe 2026-12-18 (0.169.0, `daten/agent-bridge/probe-2026-12-18/`): reads outside the workspace work, writes outside it and to /tmp are
   denied, DNS/network fails with network_access=false; without `allow_login_shell=false` the shell re-sources the owner's profile and the
   full PATH (incl. the Higgsfield CLI) comes back, with it PATH stays scrubbed. `--strict-config` rejects unknown `-c` keys.
   The child env is scrubbed (PATH, HOME, USER, LOGNAME, LANG, TMPDIR, task ids). Dry run: no network, PATH = system dirs only (no provider
   CLI). Never used: `--dangerously-bypass-approvals-and-sandbox`, `--approve-for-me`, `danger-full-access`, `--add-dir`, `--trust`.
   Runner records (instructions, events JSONL, stderr, final report, manifest) live outside the sandbox in `daten/agent-bridge/runs/<task>/attempt-<n>/`.
9. **Shared brand context** = `config/brands/<slug>.json` (pointers to brief, research, product catalogue/photos, prompt library, output root,
   providers). Brand projects are only read; deliverables go to `<output_root>/<task folder>`. First example fantezi-giyim; Scalpriva by
   reference only (no change in the Scalpriva project).
10. **Division of work** (AGENTS.md): Claude Code does research, strategy, scripts and briefs and creates the tasks it chooses to create; humans
    may enqueue directly and set caps; Codex executes queued production tasks under its own provider's policies and may decline. The bridge
    never publishes; posting stays in the human-gated publishing engine.

## Consequences
- New executor types (Claude, human, another CLI) reuse the queue via `owner`; only the runner part is Codex-specific.
- Codex's credit figures are self-reported; the runner caps them at the task max and the DB rejects spend above max. Reconciliation against
  the Higgsfield balance is an open item before real production.
- Proven 2026-12-18 (first live batch, fantezi-giyim, oge_dev): real tasks with the Higgsfield CLI inside the Codex sandbox work with the
  flags above unchanged: `account status`, `generate cost`, uploads, `generate create`/`wait` and downloads ran; the CLI did not need to
  write its config dir (`~/.config/higgsfield` stays read-only; its access token was fresh, so a token refresh inside the sandbox is
  still unproven and would fail closed as a CLI error). Credits: Codex reported 6 + 4 + 12 = 22, the Higgsfield balance fell by exactly
  22.00 and the 7 account transactions match the 7 reported jobs. No runner change was needed.
