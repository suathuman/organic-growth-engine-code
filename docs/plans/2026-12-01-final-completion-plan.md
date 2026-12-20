# Final completion plan — DIRECTIVE-004 (2026-12-01)

**Baseline:** HEAD `1f71c17`, migrations 0001–0034, ADR-001..023. The last full CI was 1379/1379 at HEAD~13 on 11-29; the Command
Wall commits were tested with targeted suites only. The audit is `requirement-matrix-2026-11-29.md` (240 rows, 0 live, 7 pre-live);
security follow-ups are in `security-review-2026-11-30-migrations.md`.

**Rules for every work package (WP):**
- Original disk thresholds: the internal disk reserve is 5 GiB and the SSD reserve 20 GiB. No `OGE_INTERNAL_RESERVE_GB` override
  without new written approval.
- Status labels per spec §0. Each WP ends with its own tests, a regression test that is red without the fix (shown, not claimed),
  a devlog entry, a register/matrix update and a local commit.
- No push. Nothing is deleted. Secrets live only in the Keychain.
- The sealed eval data (`daten/eval-sealed/`) is never opened by implementation agents. Only the evaluation harness reads it, once
  per measured version.
- Optional features are parked (they are not part of this plan): the phone-view follower reader and the real poster frames in the
  Command Wall. They will be taken up only where a matrix row (ACC-12 / ANA-*) requires them.

## Gate 0 — Environment (user + me)
1. **User:** restart the Mac (swap was 11 GB and the internal disk fell to 0.4 GiB).
2. **Me:** verify the internal disk has ≥ 5 GiB free, then start PG (`pixi run pg-start`) and run `bash scripts/ci.sh` with no
   override (**item 1**).
   - Record the result in `evidence/runs/2026-12-0x-ci/`.
   - If it fails, fixing it is the first WP.
3. If the disk is still < 5 GiB after the restart, stop and report it, together with the largest consumers on the internal disk.
   Do not lower the threshold.

## WP-1 Security (item 2) — first, because everything else builds on it
| Finding | Change | Acceptance |
|---|---|---|
| Sec-H2 `tenant_session()` forgeable | Every privileged policy and definer checks a role (`operator_session()` / `guardian_session()` / owner) instead of the GUC-only `tenant_session()`. Inventory with `grep tenant_session` over the migrations. Migration 0035. | Security test: an `oge_app` session that sets `app.brand_id=''` cannot perform any act that was formerly gated on tenant_session (one test per policy). |
| H-NEW-1 worker holds the operator pool | Move consent confirmation (`account_discovery` / `resumePendingConsents`) out of the worker into the callback process, or into a dedicated operator daemon with its own launch unit. The worker gets no `oge_operator` credentials. | A grep/test asserts that `apps/worker/**` never calls `createPool('oge_operator')`. The OAuth flow test is still green. |
| H4 generation chain forgeable | Bind the generation job → provider remote proof (request id + output sha) → asset; preflight refuses assets without a matching proof. Add a `planGeneration` brief gate (approved brief required). | Forged chain test: red without the fix. |
| M1 `create_tenant` executable by `oge_app` | REVOKE it from `oge_app`; only owner/operator may create tenants (bootstrap through `scripts/create-tenant.ts`). | Test: `oge_app` → permission denied. |
| M2 `post_owner_account` oracle | Return only `mine` / `not_mine`. Make the function VOLATILE; use a safe cast for malformed manifests. | Test: a brand-A session learns nothing about brand-B ids. One malformed manifest does not break the lookup. |
| L2 reserve override | Enforce a floor of 2 GiB on the reserve. Log every override as an audit line. | Unit test. |
| C1b prerequisites | Complete and document the admin keychain flow: the script exists (`admin-keychain-migrate.ts`); add a preflight that refuses privileged daemons while their secrets are still in the login keychain (production mode only). | **User:** creates the admin keychain (OPS-KC). Until then the status stays BLOCKED and is reported honestly. |

## WP-2 Operational principals (item 3)
- **Release approver:**
  - CLI `scripts/approver.ts` with `register` (Ed25519 key in the admin keychain, registry row through the owner) and
    `list|show|sign <manifest>`. It shows the full manifest and its preflight verdict before signing.
- **Independent QA reviewer:**
  - CLI `scripts/reviewer.ts` with `queue|show|attest`, consuming `qa_review_request` jobs.
  - It never sees its own generated content: the separation of principals is enforced in the DB.
- **Operator console:**
  - `scripts/operator.ts` covers the human tasks: brief approval, quarantine `confirm|withdraw` (exposes
    `resolveQuarantinedPublication`), escalations and re-auth tasks.
  - It runs only under `oge_operator`.
  - Command Wall: read-only listing of the open human tasks, with the exact CLI command. No privileged act from the web shell.
- **Guardian daemon:**
  - Bind `guardianProviderDeps`: real readbacks with the Guardian's own credentials.
  - `attestOwnership` works end to end with fakes.
  - Prepare its own launch unit (not activated).
- **Acceptance:** a fresh install runs one full cycle with real principal tools and no test-side principals (simulation with fake
  providers).

## WP-3 TikTok Business + remaining publish/community (item 4)
- **Business OAuth:**
  - TikTok Business OAuth provider (`/tt_user/oauth2/token/`, refresh, revoke), with UNVERIFIED items failing closed.
  - Wire it to `business-publish.ts` and `community-business.ts`.
- **Eligibility and limits:**
  - Eligibility attestation issuer, via the Guardian readback of the Accounts API.
  - Set `maxApiPublishesPer24h` for TikTok (15/day per the docs).
  - Configure the media host on a verified domain (env + preflight).
- **Other buildable rows:** sweep the publishing/community rows of matrix §D (PLR-05 destination health checker, CRE-04 hook
  tournament wiring, the escalation consumer).

## WP-4 Safe UNKNOWN_REMOTE reconciliation (item 5)
- **Reconciler job:** for each UNKNOWN_REMOTE / CANCEL_UNCERTAIN publication, query the provider by idempotency handle (outbox
  `remote_handle`, the caption digest marker and the publish window) through the SAME provider.
- **Outcomes:**
  - `found` → ACKNOWLEDGED, then the normal verify path.
  - `provably absent` (provider-confirmed, after the provider's settle window) → RELEASED for a new attempt **with the same
    logical_effect_key**. The outbox dedupe guarantees at most one effect.
  - `still unknown` → bounded backoff and a human task after N tries. No other provider and no fallback route, ever.
- **Account hold:** while a publication of the account is unknown, new publishes for that account are HOLD (not DENIED). The
  hold lifts automatically on resolution. There is no permanent lockout: an age cap turns the case into a human task instead of a
  silent block.
- **ADR-024** with a fault-injection test matrix: crash before/after the provider ack, duplicate response, timeout, provider 5xx,
  late visibility.

## WP-5 Command Wall readiness = authoritative preflight (item 6)
- **Readiness from preflight:** extract the account-level part of `preflight.ts` (stops, status, epoch, ownership evidence,
  capability, caps, unknown-outcome hold) into `accountReadiness(c, accountId, now)`. Preflight itself calls it, so there is one
  source of truth.
- **Four separate readiness indicators on the wall:**
  - **Health:** the probe.
  - **Activation:** the lifecycle.
  - **Authorization:** token/scopes/epoch.
  - **Publish eligibility:** the result of `accountReadiness`, with the exact deny/hold codes.
- The current three-condition `publishable` field is replaced.

## WP-6 G5 / G7 and needless human work (item 7)
- **G5:** a HOLD that needs a legitimate human act parks the job as `WAIT_USER` with a linked human task and an
  `awaiting: {kind, ref}` field. It is resumed by the act (trigger or poll), never retried into DEAD_LETTER. Test: max_attempts is
  exceeded while waiting, and the job is still resumable.
- **G7:**
  - Duplicate-reply holds resolve automatically when the earlier reply is confirmed sent.
  - Language holds route to the multilingual classifier first; only unsupported languages escalate.
  - Measure the human-task rate per 100 comments before and after.

## WP-7 Sealed evaluation (item 8) — needs a budget
- **User:** set an explicit USD cap for the paid model calls (estimate: a few dollars). A ledger budget account `llm-eval` is
  created with that limit, and the harness reserves against it before every call.
- **Runs:** critic v-next, the semantic judge and the community classifier, each measured **once** on
  `daten/eval-sealed/2026-11-30/`.
- **Reporting:** false acceptance and false rejection are reported separately, with CIs and per-class numbers. The sha256 of the
  harness inputs is recorded. Below the floor means FAIL, and FAIL is reported as is.
- **Isolation:** the existing deny rules stay. The evaluation runs as a separate process, and results are written to `evidence/`
  only.

## WP-8 Matrix completion (item 9)
- Go through every row of `requirement-matrix-2026-11-29.md` that is DESIGNED / IMPLEMENTED / insufficiently verified and not
  credential-blocked (§D items 6–14).
- Examples:
  - ACC-12 `account_health` + `restricted` checks scheduled; ACC-09 `profile_sync`, plus the account-level follower reader as
    part of ACC-12 / analytics.
  - The HF-04 / HF-09 production generation adapter and webhook mount.
  - The research DESIGNED rows (ACC-15, RES-20, CRE-07, CRE-10) as real modules, with tests on recorded fixtures.
  - Regression tests: release_prepare stale epoch, the F2 planner conflict, the H5 allowlist.
  - Mutation testing of the DB-bound safety code.

## WP-9 Endurance (item 10)
- **Scope:** five brands and 20 accounts for ≥ 4 h, with real local media (ffmpeg / tesseract / whisper on real clips under
  `daten/`).
- **Fault injection:** provider 5xx, timeouts, worker kill -9, PG restart, a disk-reserve breach drill and clock skew.
- **Resource monitoring:** RSS, PG connections, queue depth and disk, sampled every minute into `evidence/`.
- **Acceptance:** no duplicate effects, no stuck jobs, bounded memory, and recovery within an SLO.
- It runs only while the internal disk is ≥ 5 GiB.

## WP-10 Autonomy without Claude Code (item 11)
- **Plists (not activated):** LaunchAgent plists for worker, API, OAuth callback and Guardian, prepared in
  `ops/launchd/*.plist`. Each has a separate log and keep-alive.
- **Health and stop:** a health check script and a documented start/stop.
- **Drill:** start the units manually in a terminal-only session, close Claude Code, and let them run a full cycle for an hour.
  Evidence goes to `evidence/`.
- **Activation:** `launchctl bootstrap` only after the user's written OK (OPS-LA).

## WP-11 Independent audit (item 12)
- **Auditor:** a fresh agent with read-only access and no implementation context.
- **Outputs:**
  - the new requirement matrix, with evidence per row;
  - the remaining defects;
  - the consolidated onboarding checklist (one document: every user action, credential and approval).
- **Verdict:** PRE_LIVE_READY per path only, and only if no essential internal gap or critical defect remains on that path.

## Needed from the user
| When | What |
|---|---|
| Now | Restart the Mac (Gate 0). |
| WP-1 | Create the admin keychain (OPS-KC). The step-by-step instructions are in `onboarding-checklist.md`. |
| WP-7 | A written USD cap for the sealed evaluation's model calls. |
| WP-10 | A written OK before persistent operation is activated (OPS-LA). |
| Later | Production APIs and accounts (B1–B6, TT-ACC); this comes after the pre-live work, as the directive says. |

## WP-1 design note (2026-12-01, inventory from the live oge_test catalog)
- **Scale:** 19 policies use `tenant_session()`.
- **Already safe:** `evidence_signers` (`oge_app` has SELECT only).
- **Privileged for `oge_app` today, moved to `operator_session()` in 0035:**
  - `stops` UPDATE: an app session could clear a tenant / brand / account stop. No code path clears stops, so it becomes
    operator-only.
  - `tenants` UPDATE.
  - `policy_versions` INSERT/UPDATE: no code writer.
  - `store_connections` INSERT: no code writer; store setup is an operator act.
- **To check:** the actor approval path (0027) and the `actor_registry` ADOPTED transition.
- **Routine worker writes:** prompt lab (`prompt_versions`), fx (`fx_rates`), the disclosure verifier (`disclosure_*`) and actor
  discovery / evaluation inserts. Here `tenant_session()` is scoping only, not a security boundary, because the app can set its
  own GUCs. This is documented in ADR-018 terms, and the code paths stay on `oge_app`.
- **Environment:** tests run with `OGE_INTERNAL_RESERVE_GB=2`, user-approved on 2026-12-01 ("5gb siniri önemli degil", nothing
  removed). The `scripts/ci-batched.sh` runner checks the disk before every batch.
