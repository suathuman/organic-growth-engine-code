# Organic Growth Engine (OGE) — code

A local-first, multi-brand system for growing brands on social platforms with organic short-form video.
It covers research (trends, viral mechanisms, competitors), strategy, scripts and creative briefs, production
(images, video, editing, quality checks), and a separately gated publishing and measurement layer.

**Türkçe özet:** OGE, markaları sosyal platformlarda organik kısa videolarla büyütmek için yazılmış, yerelde
(Mac) çalışan, çok markalı bir sistemdir. Araştırma, strateji, senaryo, üretim, kalite kontrol, onaylı paylaşım
ve ölçüm tek bir veritabanı (PostgreSQL) üzerinde birleşir. Her şey bir insanın onayından geçer; sistem kendi
başına hesap açmaz, para harcamaz, paylaşım yapmaz.

> The architecture specification alone is published at
> [organic-growth-engine](https://github.com/suathuman/organic-growth-engine); this repository holds the code.

> Status: a working personal project, not a product. Read [Status levels](#status-levels) before trusting any
> module: written code is not the same as verified code.

---

## What is in this repository

| Folder | What it holds |
|---|---|
| `apps/api` | HTTP API (Fastify): console routes, OAuth callbacks, webhooks |
| `apps/approver` | Separate signing process for approvals (the "guardian signer", ADR-022) |
| `apps/console` | The approval console ("Komuta Duvarı") front end |
| `apps/operator` | Operator tools: brand onboarding, escalations, owner overrides, consent |
| `apps/worker` | Background job handlers (accounts, analytics, production, publishing) |
| `apps/mcp` | MCP server, so AI assistants can read the system through a narrow interface |
| `engines/` | The domain logic: `trend-intelligence`, `deep-research`, `creative-intelligence`, `planning`, `production`, `editing`, `publishing-engine`, `analytics`, `learning`, `community`, `warmup`, `account-*`, `command-wall`, `orchestrator`, … |
| `integrations/` | Provider adapters: Apify, Higgsfield, Meta (Facebook/Instagram), TikTok, YouTube, Shopify, OAuth |
| `libraries/` | Shared code, including the agent bridge (Claude Code plans, Codex CLI produces) |
| `infrastructure/database` | 43 SQL migrations with up/down files (PostgreSQL 17 + pgvector, row-level security per tenant) |
| `guardian/` | Budgets, emergency stop, permissions, policies and the approval signer |
| `workers/` | Media and research workers |
| `workflows/n8n` | n8n workflow definitions (WF01–WF10) and samples |
| `config/` | Warm-up policy and per-brand context files (paths only, no data) |
| `docs/spec` | The master specification and its extensions (the source of truth) |
| `docs/decisions` | Architecture decision records (ADR-001 … ADR-031) |
| `docs/acceptance`, `docs/runbooks`, `docs/research` | Acceptance registers, go-live runbooks, provider research |
| `tests/` | Unit, property, integration, security and live (opt-in) tests |
| `scripts/` | CLI tools (database, CI, agent tasks, token import, dashboard) |

## Principles

- **PostgreSQL is the source of truth** (ADR-002). Every task, approval, publication and metric is a row.
- **Strict brand scoping** (ADR-014, ADR-018): row-level security keeps each brand's data apart.
- **Human-gated side effects.** Reading, coding, testing and drafting run on their own. Anything that touches a
  real account (publishing, new accounts, OAuth scope increases, paid plans) needs an explicit human approval,
  signed by a separate process.
- **No evasion.** No fake identities, no fake engagement, no bypassing platform controls. An uncertain external
  write is recorded as `UNKNOWN_REMOTE` instead of being retried somewhere else (ADR-025).
- **Secrets never enter the repo.** They live in the macOS Keychain (service `oge`); the database stores only a
  reference. `.env.example` lists names, never values. `scripts/ci.sh` fails on anything that looks like a key.
- **Nothing is deleted or overwritten** by the system; it copies and verifies.

## Status levels

Every module is only as finished as the evidence for it (spec §0):

`DESIGNED` < `DOC_VERIFIED` < `REFERENCE_TESTED` < `SANDBOX_VERIFIED` < `LIVE_VERIFIED` < `OPERATIONAL`, plus `BLOCKED` and `UNKNOWN`.

The current state of each module is in `docs/acceptance/register.md`. The evidence runs it refers to are **not**
part of this public repository (they contain account data).

## Getting started

Requirements: macOS on Apple silicon, Node.js 22+, pnpm, [pixi](https://pixi.sh) (it provides PostgreSQL 17,
pgvector, ffmpeg, tesseract and whisper.cpp).

```bash
pnpm install
pixi run pg-init      # first time only: creates a local cluster on 127.0.0.1:55432
pixi run pg-start
pnpm migrate
pnpm typecheck
pnpm test:unit        # no network, no database needed
pnpm test:integration # needs the local PostgreSQL
```

Live tests (`tests/live`) talk to real providers and are opt-in.

## Configuration

- Copy `.env.example` to `.env` and adjust ports if needed. Put secrets into the Keychain, never into `.env`.
- Brand context files live in `config/brands/<slug>.json`. They point to folders on the owner's drive (brief,
  research, product photos, prompt library); those folders are not part of this repository.
- `CLAUDE.md` and `AGENTS.md` are the working rules for Claude Code and the Codex CLI.

## Agent bridge (Claude Code × Codex)

Claude Code researches, writes briefs and creates production tasks. Codex executes queued tasks (plans, images,
video, edits, QC) with the provider CLIs named in the task, under a per-brand daily credit cap. Nobody in the
bridge publishes. Contract: `libraries/agent-bridge/schemas/`, spec: `docs/spec/EXTENSION-005-agent-bridge.md`.

```bash
npx tsx scripts/agent-task.ts skeleton --brand <slug> --type plan.production --dry-run
npx tsx scripts/agent-task.ts validate <task.json>
npx tsx scripts/agent-task.ts run-once --brand <slug>
```

## What is not included

This public copy was exported from a private repository without its history. Left out on purpose:
evidence runs (`evidence/`), the development log, competitor research about named companies, brand project data,
media, and any credentials. Some documents are written in Turkish; code and schema identifiers are in English.

## Related

- [organic-growth-engine](https://github.com/suathuman/organic-growth-engine): the architecture specification.
- [scalpriva-coordinator](https://github.com/suathuman/scalpriva-coordinator): the scheduled jobs and Python
  tools that ran one brand's daily publishing, auditing and analysis on top of this kind of system.

## License

No license has been chosen yet. Until one is added, all rights are reserved: you may read the code, but not reuse it.
