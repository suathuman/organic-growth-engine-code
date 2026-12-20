# ADR-023 — Komuta Duvarı (multi-screen operator console)

Status: accepted (2026-12-01), **implemented, REFERENCE_TESTED** on real PostgreSQL with synthetic data. Nothing is LIVE_VERIFIED.
Trigger: the user asked to apply the useful mechanisms found in the OrganikFlow study (`docs/research/organikflow-analysis-2026-12-01.md`).
No migration. No new privilege: every action the console can take already existed in the API.

## Problem
Operators need to see every account across every brand at once: what state it is in, whether the runtime would publish for
it now, what is queued, and what is ambiguous. They also need to act on several accounts with one deliberate decision. Until
now the only views were SQL, the MCP tools and the progress dashboard (:55480, build progress only).

## What was learned, and how (mechanisms, not code)
The competitor's code behind its login was never available (only its marketing pages and string tables are public). Its code
was not copied: the charter (`code/CLAUDE.md`) learns competitor mechanisms only, and its code is bound to its own backend.
The following mechanisms were re-implemented from scratch on OGE's model:

| Mechanism | OGE implementation |
|---|---|
| Multi-screen: Grid / Focus, Alt+1–9, ←/→, Enter | `apps/console/public/*` |
| Per-device card: online state, time left, data | per-account card: lifecycle status, enforced stops, open challenge, queue, next / last post |
| Health −25 per restriction screen in 14 d, max −50 | `engines/command-wall/score.ts` (advisory, every deduction listed) |
| Auto-publish paused when the last result is unclear | shown as an enforced count: UNKNOWN_REMOTE / CANCEL_UNCERTAIN / unresolved QUARANTINED (see "Not done") |
| One approval card for a bulk command; nothing runs unapproved | `engines/command-wall/pause-card.ts`, digest-bound confirm |
| Calendar in 15-minute steps, "N accounts, 15 min apart" | `engines/command-wall/stagger.ts` (preview only) |
| Credit ring: share LEFT, never 100 once used, never 0 while left; averages; "low for one run" | `engines/command-wall/budget-view.ts` over the budget ledger |
| Wall that lights up once in a wavefront, reduced-motion aware | CSS entrance animation, once per load |

**Rejected (A4 / platform terms):** automated "human-like" engagement (warm-up), SMS-based account creation, burner accounts,
device-fingerprint evasion narratives.

## Decisions
1. **Badges show only enforced state.** A badge means the runtime enforces it: lifecycle status, `challenge_open`, active stops
   at global / tenant / brand / account level, ambiguous publication outcomes, and brand jobs in `WAIT_USER/AUTH/BUDGET/QUOTA`.
   ~~`publishable = ACTIVE ∧ ¬challenge ∧ no stop`~~ — **superseded by WP-5 (2026-12-02):** the three-condition field is gone.
   Each card shows four separate indicators: *Health* (the probe), *Activation* (lifecycle), *Authorization*
   (credential / token expiry / scope drift / epoch) and *Publish eligibility* = `accountReadiness()` from
   `engines/publishing-engine/preflight.ts` (brand, stops, status, epoch, ownership evidence, capability, provider cap,
   unknown-outcome hold) with its exact DENIED / HOLD / ASSISTED codes. Preflight calls the same function, so the wall cannot
   disagree with the gate; per-publication checks (market, disclosures, manifest binding) are not part of the account view.
   The score is labelled *advisory* everywhere and gates nothing.
2. **Read model in one READ COMMITTED transaction under RLS** (`withScope`). A tenant token sees every brand; a brand token
   sees its brand only. No SECURITY DEFINER lookup was added (the 2026-11-30 review flagged one as an enumeration oracle).
   Token references are never returned (WP-5: `accountReadiness` reads the ref to test it, nothing leaves the function).
3. **The bulk action is protective only:** pause = account-level emergency stop, which `POST /v1/system/stop` already allows.
   - The card states its real consequences. Stops are one-way from this screen: no clear route exists, so an operator clears
     them. The permission epoch bumps, so signed approvals for those accounts must be signed again. In-flight effects are
     reconciled separately.
   - Confirm requires the digest of the card the operator saw. The server rebuilds the card from the request; any difference
     returns 409 and nothing happens.
   - The confirm runs inside the existing idempotency transaction (Idempotency-Key, stored response, replay header), with the
     stop audits and a `console.pause_card.confirm` audit.
   - Unknown or out-of-scope accounts fail the whole card with 404. There are no partial cards and no existence oracle.
4. **Stagger is a preview.** It is pure and writes nothing.
   - The gap is a 15-minute multiple between 15 and 720; there can be 1 to 50 accounts.
   - The start time is resolved with the strict DST policy of `global-market/schedule.ts`, which fails closed.
   - Later slots are spaced in absolute time.
   - Accounts that are not publishable are listed as skipped, with the enforced reason.
   - Publishing still goes manifest → approval → preflight.
5. **Auth boundary.** The browser cannot send a bearer header on navigation. Only three static files are exempt from the
   token: `GET /console`, `/console/app.js` and `/console/app.css`. The match is exact, GET only, and the files carry no data.
   - Lookalikes, query strings and every `/v1/console/*` route still return 401 (tested).
   - Responses carry a strict CSP (`default-src 'none'; script-src 'self'; …; frame-ancestors 'none'`), `nosniff`,
     `no-store` and `no-referrer`.
   - The page has no inline script; all server values are inserted as `textContent`.
   - The token sits in `sessionStorage` only. A `#token=` fragment is accepted once and removed from the address bar.
   - The API stays loopback-only.
6. **New scope `console:read`** (scopes are free-form in SQL; no migration). Pausing additionally needs `system:stop`.
7. **Real vs demo.** `oge_dev` has no accounts yet (B4), and the wall shows a proper empty state for it.
   - `scripts/console-demo.ts` seeds a fresh synthetic tenant in `oge_test` and never touches `oge_dev`.
   - The API reports `env: {db, demo}`; anything other than `oge_dev` shows a striped DEMO banner.
   - The demo token is written only to a 0600 file as a URL fragment. It is never printed.

## Not done (deliberately)
- **Preflight gate "hold an account while it has an unresolved ambiguous outcome".** Nothing moves a publication out of
  `UNKNOWN_REMOTE` automatically, so such a gate could block an account forever without a resolution path. The five-brand
  acceptance would also need re-running. It needs its own ADR and the reconciliation path first. Until then the wall counts
  these outcomes and the score deducts for them, labelled advisory.
- Clearing stops from the console (no clear route exists anywhere; operator-only by design).
- Live screen mirroring of devices: OGE publishes through official APIs and has no devices.

## Evidence
- `tests/unit/command-wall.test.ts` (18): score rules and properties, ring rules and properties, median, stagger
  (DST, fail-closed cases), digest, static-path matcher.
- `tests/integration/command-wall.test.ts` (18) on the real PG `oge_test`:
  - static headers and the exact exemption;
  - tenant and brand isolation;
  - queue buckets and restriction window;
  - quarantine resolution;
  - budget meter;
  - stagger writes nothing;
  - card preview, mismatch 409, idempotent replay, epoch bump, audit and cross-tenant denial.
- Headless-Chromium run of the demo: Grid, Focus, keyboard selection, approval card confirmed end to end (stopped 1 → 3),
  stagger, budget, mobile; zero console errors. Screenshots are in `daten/research/command-wall/2026-12-01/`.

## Addendum (2026-12-01, user request): phone view
Each account is shown as its own platform-style profile screen inside a phone frame (`Telefon` view, Alt+T, `GET /v1/console/phones`):
- **Profile header:** name, bio and website from `account_profiles.observed`.
- **Content count:** only posts published through OGE.
- **Totals:** views, likes and the other metrics.
- **Viral count:** posts at ≥ 3× the median of the account's OTHER posts, with at least 5 comparable posts. The decision uses the
  exact ratio; the display is floored, so 2.995 is not shown as 3.
- **Post tiles:** caption, views and velocity. Velocity is views per hour between the two latest reads of the same metric
  definition.
- **Post sheet:** every metric, or "—" with its reason.

Honesty rules:
- Only observed values are shown. A null from the platform stays null with its reason (`not_exposed`, `collection_window_missed`,
  `not_collected`); it is never shown as 0.
- Reads after "now" are ignored.
- The status bar shows the age of the latest observation. "Live" means as fresh as the last insight read.
- Followers are not collected anywhere yet (there is no account-level insight reader), so they are shown as "—" with that reason.
  This is the next gap to close once real accounts exist (B4).
- Screens use the platforms' dark layouts and colours only; no logos or trademarks.
- Tiles are colour fields derived from the post id, never invented thumbnails. Serving real poster frames from the CAS is a follow-up.

Evidence: unit tests (latest read wins, aliases, null ≠ 0, velocity, viral sample and edge rounding) and an integration test (scope,
isolation, future reads ignored, profile, followers null). Headless run: 20 phones, viral tiles, post sheet, 0 console errors.
