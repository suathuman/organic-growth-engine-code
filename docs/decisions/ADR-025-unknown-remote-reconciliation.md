# ADR-025 — Safe UNKNOWN_REMOTE reconciliation: re-open only on provider-proven absence

Status: accepted (2026-12-01) · DIRECTIVE-004 item 5 (WP-4) · No migration · Builds on spec §12 (exactly-once intent), ADR-005, the
outbox/fencing design and audit M-2.

## Problem
When a publish call's outcome is lost, the publication goes to UNKNOWN_REMOTE. Until now it stayed there until a readback found the
post or a human decided. "Not found" was never acted on, which is correct, but it meant that an effect which provably never happened
blocked that content forever. The directive asks for reconciliation with three properties:
- no duplicate publication;
- no unsupported fallback (e.g. another provider);
- no permanent unnecessary account lockout.

## Key distinction
`found: false` means **"could not identify"**, never "absent". The Instagram adapter, for example, returns `found: false` for a
container that is PUBLISHED but does not name its media id. That post exists, and treating it as absent would post twice. So absence
is a separate, explicit, provider-specific signal: `Readback.absence = { basis }`. An adapter sets it only when the provider's own
protocol proves the effect was not created:

| Adapter | Proof | Basis |
|---|---|---|
| Instagram (container path, no media id known) | status_code `EXPIRED` or `ERROR`; `media_publish` turns a container `PUBLISHED`, so these were never published | `ig_container_EXPIRED` / `ig_container_ERROR` |
| TikTok Business | **none (2026-12-02 revision).** `FAILED` is documented only for the Content Posting API status endpoint; for the Business API route it is UNVERIFIED, so it is NOT an absence proof. A FAILED readback stays `found/failed` → operator path. Re-enable only with a provider-contract citation. | — |
| YouTube | **none**: an expired resumable session looks the same whether or not the upload completed | — |
| Facebook Reels | **none**: an `unpublished` video is an existing object (a "resume" path, not a re-post) | — |

## Decision
`reconcile()` re-opens the SAME logical effect only when all of the following hold:
1. the readback carries `absence`;
2. the publication is UNKNOWN_REMOTE or ACKNOWLEDGED (not IN_FLIGHT);
3. the provider settle window has passed since dispatch (`absenceSettleMs`, default 15 min);
4. fewer than 2 re-openings have happened for this publication (`MAX_ABSENCE_RETRIES`).

The re-opening is one transaction:
- the outbox row of that logical effect → `PENDING`; remote id and handle cleared; `remote_status = absence_proven:<basis>`;
- the publication → `RELEASED`; `dispatched_at` cleared, so no rate-limit slot is consumed;
- the publish job → `RETRYABLE` with exactly one more attempt;
- an audit row `publication.absence_reopened` with the basis.

Nothing is re-sent from the reconciler. A second send can only come from `dispatch()`, i.e. a fresh preflight: approval, epoch,
stops, caps, and the outbox upsert that requires `PENDING` for the same payload. The third proven absence → `QUARANTINED` for a human,
audited as `publication.absence_retries_exhausted`.

**Account hold.** Preflight returns `HOLD account_outcome_unclear` for an account that has another publication in UNKNOWN_REMOTE /
CANCEL_UNCERTAIN dispatched less than 6 h ago (`UNCLEAR_HOLD_MS`). Two reasons:
- the reconciler needs that window to resolve the unclear post;
- an unknown outcome can mean provider or account trouble.

It is a HOLD (resumable), never a DENY, and it is bounded: after the window the hold lifts and the unclear post is a human decision.
One ambiguous post therefore never locks an account.

**Human task (2026-12-02).** At the same age the reconciler (both the built-in and the production routed handler) opens ONE
`publication_outcome_unclear` human task per publication (idempotent): after an unresolved readback, a denied account route, or an
unparseable manifest. The hold lifts and the case is never silent. The operator console that acts on it is WP-2.

**CANCEL_UNCERTAIN.** The state exists in the schema, but no code produces it yet (there is no remote-cancel flow). The account hold
already counts it; reconciliation of it is to be added together with a cancel flow, not before (it would be dead code).

## Consequences
- No duplicate: re-opening needs a provider proof of non-creation, and the outbox keys the effect.
- No fallback: the same adapter and provider handle the re-attempt; no route switching.
- No lockout: the account hold expires; the content gets at most 2 automatic re-attempts.
- Live behaviour of the proofs is UNVERIFIED until B4 (contract fakes only), so the status label stays REFERENCE_TESTED.

## Evidence
`tests/integration/publishing.test.ts` › "ADR-025": no proof → unresolved; inside the window → unresolved; after the window → one
re-attempt through dispatch and exactly one post; budget exhausted → QUARANTINED; no reopen when the publish job is no longer
re-runnable (red without the guard); account hold bounded to the window; one human task after the window, never twice.
`tests/integration/adapters-instagram.test.ts`: EXPIRED/ERROR → absence; PUBLISHED → not an absence. `adapters-tiktok-business`:
FAILED is never an absence proof.
