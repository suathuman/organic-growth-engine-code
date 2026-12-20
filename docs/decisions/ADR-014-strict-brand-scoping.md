# ADR-014 — Strict brand scoping and budget visibility (review #14b)

Status: accepted (2026-11-28) · Migration: 0004_review_closure

## Context
`oge.scope_ok(t, b)` lets a brand-narrowed session see rows whose brand is NULL (tenant-wide). That was used by every brand-column
table, so a brand token could read tenant-wide jobs/audit/research and create tenant-wide rows. Budget accounts had no brand at all.

## Decision
- New `oge.scope_strict(t, b)`: in a brand session only rows of exactly that brand are visible/writable. Used by all brand-column
  tables. `scope_ok` stays for tenant-only tables (called with NULL) — changing it would have broken them.
- `evidence_records`: read = `scope_ok` (tenant-wide reference evidence readable; the publish gate still rejects it for rights),
  insert = `scope_strict`.
- Budget: `budget_accounts.brand_id` (NULL only for overall/provider), children inherit the parent brand (trigger); identity
  columns immutable; a brand session may move reserved/settled but never limits/periods (trigger). Reservations carry the leaf brand
  (trigger) and are strictly brand-scoped.
- Research written by a brand session must belong to that brand; competitor/reference research is ingested by a tenant session.

## Consequences / residual risk (why #14b is PARTIAL)
Recorded precisely (second review pass, 2026-11-28):
- A brand session can READ overall/provider budget rows and can directly UPDATE their `reserved_minor` / `settled_minor`
  (the guard only protects limits, periods and identity). The ledger functions keep the books consistent, but a hostile
  brand-scoped caller with raw SQL could distort tenant-wide totals.
- Tenant-only tables (`job_attempts`, `research_segments`, `raw_records`, `post_snapshots`, `budget_ledger`, `inbox`,
  `actor_registry`, `policy_versions`) are readable by any brand session of the tenant.
- Today no brand-scoped principal gets raw SQL: brand tokens only reach the REST API, whose routes do not expose these tables.
  Closing fully = reserve/settle via SECURITY DEFINER + brand column/strict policy on those tables (before multi-operator use).

`reserve()` locks the chain root-first under the caller's scope, so overall/provider rows must stay visible to brand sessions:
a brand session can read tenant-wide budget totals and the tenant-only `budget_ledger`. Removing that would need reserve/settle
behind a SECURITY DEFINER function — deferred until multi-tenant/multi-operator use (not needed for the single-operator pilot).
