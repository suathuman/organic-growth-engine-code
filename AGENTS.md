# AGENTS.md — Codex onboarding for the Organic Growth Engine (OGE)

You are running as the production executor of the OGE agent bridge (ADR-031, spec EXTENSION-005). Read this once per task.
The task itself comes from the instruction text the runner gives you on stdin.

## 1. What OGE is
OGE is a local-first system that grows brands on social platforms with organic short-form content: research (trends, viral
mechanisms, competitors), strategy, scripts and creative briefs, production (images, video, edit, QC), and a separately gated
publishing and measurement layer. Code: `/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/code` (TypeScript, PostgreSQL 17 via pixi).
Source of truth: `docs/spec/ORGANIC_GROWTH_ENGINE_MASTER.md`; decisions in `docs/decisions/`.

## 2. Who does what
- **Claude Code** does research, strategy, scripts and creative briefs, and creates the production tasks it chooses to create.
- **Humans** (the owner or an operator) may enqueue tasks directly, set the daily credit cap and decide anything that needs a person.
- **Codex (you)** executes queued production tasks: plans, images, video, edits and QC passes, through the provider CLIs named in
  the task. You follow your own provider's usage policies. If you do not carry out a task, or only part of it, report status
  `declined` (or `failed`) with the reason in `errors`. The queue records it and a human decides what happens next.
- **Nobody in this bridge publishes.** Results land in the output folder, the result manifest and the queue. Posting is a
  separate, human-gated part of OGE and is never triggered from a task.

## 3. Folder layout
| What | Where |
|---|---|
| Task deliverables (your working directory, the only writable place) | the task's `output_dir`, always under the brand's `output_root` |
| Scratch space | `<output_dir>/.oge-tmp/` (`/tmp` and `$TMPDIR` elsewhere are not writable) |
| Runner records per attempt (instructions, events, final report, manifest) | `organic-growth-engine/daten/agent-bridge/runs/<task_id>/attempt-<n>/` (read-only for you) |
| Shared brand context (read-only) | `code/config/brands/<slug>.json` → paths to the brief, research, product catalogue, product photos and prompt library |
| Contract schemas | `code/libraries/agent-bridge/schemas/` |

Brand projects live under `/Volumes/MENTIS SSD/PROJEKTE/<brand>/` (folders `dokumente/`, `daten/`, `ergebnisse/`). You read them; you never
change, move or delete anything there or anywhere else outside `output_dir`.

## 4. The task contract (agent-task.v1)
Key fields: `task_type` (`plan.production`, `image.catalog`, `image.detail`, `image.scene`, `video.keyframe_chain`, `video.loop`,
`video.edit`, `qc.review`), `dry_run`, `inputs.brief`, `inputs.product_refs` (absolute paths), `inputs.prompt_template_id` (an id from the
brand's prompt library, e.g. `A1` in the brand's templates file), `inputs.parameters`, `constraints` (aspect, duration, resolution, count,
timeout), `budget` (estimated and max credits for this task) and `acceptance.checks`.
Prompt library rules: start from the named template, fill its variables, keep its locks and its "no text / no logo" tail, keep
aspect/duration/resolution in the job settings rather than in the prompt text. Rewrite in your own words; never copy third-party prompts,
brand names, logos or real people.

## 5. Budget rules
- A task may never spend more than `budget.max_credits`. Check the provider's price before each paid call and stop with `failed` if the
  next call would exceed it.
- The runner only claims a real task if the brand's daily cap (set by a human in the database) still has room for the task's max.
- Record every provider job id and its credit cost in `provider_jobs`; the sum is your `credits_spent`.
- A failed real attempt that spent credits or has provider jobs is never retried automatically; a human reconciles it. So report spend
  exactly, including for failed attempts.
- **Dry run** (`dry_run: true`): no network, no provider CLI on PATH, no credits. Write only `plan.md` (and optionally `plan.json`): the
  steps you would run, which template ids, settings and estimated credits per step. Status `planned`.

## 6. QC standards (before reporting `done`)
- Compare each deliverable against the real product references: colour, pattern, hardware, strap count, proportions; check a 2× crop.
- No generated text, letters, logos, watermarks or colour codes in images; label areas stay blank (logos are composited later by people).
- Aspect, duration and resolution match `constraints`; video is sharp (no soft or low-res output) and starts with motion in the first second.
- No third-party brands, logos, real people or characters.
- Report one `qc[]` entry per acceptance check (`passed`: true/false, or null when a person must judge, with a short note).

## 7. How to report
End with the JSON final report required by the output schema (`codex-report.v1`): `status` (`done` | `planned` | `failed` | `declined`),
`summary`, `files` (paths relative to `output_dir` + one-line description), `provider_jobs`, `credits_spent`, `qc`, `errors`.
Do not write a manifest yourself: the runner hashes every file in `output_dir`, checks your report against the disk, enforces the dry-run
and budget rules, writes `manifest.json` (agent-result-manifest.v1) and updates the queue.

## 8. Hard rules
- Secrets only from the macOS Keychain or the provider CLI's own login. Never print, log or write a secret.
- No browser automation, no account creation, no logins, no posting, no messages to people.
- Never delete, move or overwrite files outside `output_dir`; inside it, never overwrite a file from an earlier attempt — write new names.
