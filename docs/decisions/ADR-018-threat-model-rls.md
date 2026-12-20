# ADR-018 — Threat model for RLS, triggers and local credentials

Status: accepted (2026-11-28) · Trigger: independent audit (`docs/acceptance/audit-2026-11-28-ext001-raw.md`).

## Attacker models (from the audit)
- **M1 — compromised `oge_app` SQL session.** It can `set_config('app.tenant_id' / 'app.brand_id')` itself, so tenant/brand
  isolation by RLS does NOT hold against it. RLS + triggers are a defence against **application bugs in a correctly scoped
  session**, not against a stolen app connection. Containment for M1 = least privilege of `oge_app` (no DELETE, no ownership,
  immutable/one-way tables via triggers, column grants), the API being the only path for brand tokens, and audit trails.
- **M2 — any process running as the same macOS user** (e.g. an agent shell). It can read the user's login Keychain and the
  Postgres socket. Mitigated by C1 (no `trust` auth; every role needs a password) — but a same-uid process can still read the
  Keychain items with `security`. Full separation (approval signer under a separate uid / app-specific Keychain ACL) is a
  future step before multi-operator use; until then the approval key's protection is "never in prompts, logs, argv or git".
- **M3 — untrusted input** (webhooks, provider responses, media files): verified/parsed fail-closed (HMAC raw body, strict
  schemas, ffmpeg protocol/format allowlists, size limits).

## Decisions taken in 0007
- Budget amounts change only inside ledger operations (`app.ledger_op` transaction marker) — stops stray code from editing
  reserved/settled; not a boundary against M1.
- Tenant-only tables: brand sessions see only rows tied to a visible parent (job_attempts→jobs, ledger→reservation,
  raw_records→actor_runs, segments→inventory); no inbox access; policy/actor/tenant writes need a tenant session.
- Approval inputs immutable after the fact: scopes (one-way revoke only), capabilities (downgrade only; new facts = new
  revision), account identity + monotonic epoch, ACTIVE-like states require verified ownership.
- Residual (open): evidence records can be self-attested by any session of the brand (`verified_by` is text). Independent QA
  evidence needs a separate writer role/signature (planned with the Visual QA framework, Extension 002 §8).
