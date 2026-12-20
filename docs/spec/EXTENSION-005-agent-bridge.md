# EXTENSION-005 — Agent bridge (Claude Code × Codex CLI)

Status: DESIGNED → REFERENCE_TESTED (2026-12-18). Decision record: ADR-031. Onboarding for the executor: `code/AGENTS.md`.

## Scope
A shared, brand-scoped production task queue. Producers: Claude Code (tasks it chooses to create) and humans. Executor: OpenAI Codex CLI
via `codex exec`. Output: files in the task's output folder + a validated result manifest + queue state. Out of scope: publishing,
account work, browser automation, payments.

## Components
| Part | File |
|---|---|
| Schema / tables | `infrastructure/database/migrations/0050_agent_bridge.{up,down}.sql` |
| Contracts | `libraries/agent-bridge/schemas/*.schema.json` (task v1, result manifest v1, codex report v1, brand context v1) |
| Validation, idempotency, brand context | `libraries/agent-bridge/{validate,contract}.ts` |
| Queue (enqueue, claim + cap, finish, retry, reap, cancel) | `libraries/agent-bridge/queue.ts` |
| Codex invocation + instructions | `libraries/agent-bridge/codex.ts` |
| Runner (one cycle) | `libraries/agent-bridge/runner.ts` |
| CLI | `scripts/agent-task.ts` |
| Brand registry | `config/brands/<slug>.json` |

## Operating it
```bash
cd code; export OGE_DB=oge_dev OGE_TENANT_ID=<tenant uuid> TMPDIR="/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/daten/tmp"
npx tsx scripts/agent-task.ts skeleton --brand fantezi-giyim --type plan.production --dry-run > /path/on/ssd/task.json   # edit brief etc.
npx tsx scripts/agent-task.ts validate /path/on/ssd/task.json
npx tsx scripts/agent-task.ts enqueue  /path/on/ssd/task.json
npx tsx scripts/agent-task.ts run-once --brand fantezi-giyim        # claims + runs one codex task
npx tsx scripts/agent-task.ts show <task_id> --brand fantezi-giyim
npx tsx scripts/agent-task.ts set-cap --brand fantezi-giyim --credits 300   # operator role, before any paid task
```
Preconditions for a brand: a row in `oge.brands` (operator onboarding, `scripts/brand-onboard.ts`) and `config/brands/<slug>.json`.

## Acceptance (proven in this change)
- unit: schemas, brand files, idempotency key, retry decision, invocation flags/env (`tests/unit/agent-bridge-contract.test.ts`)
- integration on oge_test with a fake codex: dry-run happy path, idempotency, cap + concurrent claims, retry/backoff/exhaustion,
  needs_human after spend, timeout, dry-run guard, declined, guard triggers, strict brand scope (`tests/integration/agent-bridge-queue.test.ts`)
- live, opt-in (`OGE_CODEX_LIVE=1`): one real `codex exec` dry run (`tests/live/agent-bridge-codex-dryrun.test.ts`), evidence under `evidence/runs/`.
