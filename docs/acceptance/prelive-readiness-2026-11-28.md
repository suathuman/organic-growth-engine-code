# OGE — PRE_LIVE_READY assessment (2026-11-28)

**Verdict: NOT PRE_LIVE_READY yet.** This is the conclusion of the independent re-audit (`requirement-matrix-2026-11-28.md`, 199
rows, written by an agent that authored none of the code), and it is kept here unchanged. After the audit, the lead closed the
items marked ✅ below; the remaining blockers are listed with what closes them.

## Evidence
| Item | Where |
|---|---|
| Full suite: 60 files / 849 tests, 0 failed, real PostgreSQL, migrations 0001–0026 (0027 added after, its tests pass) | `evidence/runs/2026-11-28-prelive/summary.json` |
| Requirement matrix (8-level status per row) | `docs/acceptance/requirement-matrix-2026-11-28.md` |
| Live-verification register | `docs/acceptance/live-verification-register.md` |
| Independent audits | `capability-audit-2026-11-28.md`, `security-review-2026-11-28-prelive.md`, requirement matrix |
| Five-brand end-to-end + capacity 1/10/20 (local fakes, NOT provider capacity) | `docs/acceptance/e2e-simulation-2026-11-28.md`, `evidence/runs/2026-11-28-e2e/` |
| Editing engine measured on real clips | `docs/research/editing-engine.md`, `evidence/runs/2026-11-28-editing/` |
| Creative critic on a hidden independent set (blind v1 failed; post-hoc v2 P 0.94 / R 0.83 / S 0.93) | `evidence/runs/2026-11-28-creative-critic/README.md` |
| Official provider contracts (dated) | `docs/research/provider-contracts-2026-11-28.md`; Shopify schema-verified in `integrations/shopify/admin-client.ts` |
| First real research data (Winninghunter, 43 calls, raw + sha256) | `docs/research/winninghunter-chase-heaven-2026-11-28.md`, `daten/research/winninghunter/` |

Status counts (re-audit): LOCAL_VERIFIED 95 · SIMULATION_VERIFIED 30 · CONTRACT_VERIFIED 13 · IMPLEMENTED 26 · DESIGNED 28 ·
BLOCKED 7 · PRE_LIVE_READY 0 · LIVE_VERIFIED 0.

## Critical / high items from the re-audit
| Item | State |
|---|---|
| C1 operator boundary by DB role (0025) | ✅ in DB; **open in practice until the admin keychain exists** (operator/owner passwords are readable by same-user processes) → onboarding checklist step 1 (user, ~5 min) |
| C1 residual: paid Apify Actor approval via session variable | ✅ fixed (0027, operator role only; regression test) |
| H1 auto brief decision compare not constant-time | ✅ fixed (timingSafeEqual) |
| H1 brand session can mark a brief approved with a forged auto row (DB level) | open at DB level; publishing is still denied (preflight requires an Ed25519-attested independent review) — needs a regression test + Guardian-signed (Ed25519) decisions |
| H2 automatic onboarding steps can be marked done with forged output | open: same principal (oge_app) writes them legitimately; mitigation = account activation still needs evidence + lifecycle transitions |
| H3 ownership / crosspost-policy evidence not attested | open: evidence comes from production readbacks (same principal); fix = attest provider readbacks with a separate signer or operator confirmation |
| H7 symlink escape of browser profile | ✅ fixed (realpath + root binding at open; regression test) |
| H8 media_analyze cross-brand write | ✅ fixed (brand-scoped inventory check + confined paths; regression test) |
| H4/H5 (generation) | partial/medium per audit; DB state graph + extras ordering in place |

Architectural note (ADR-018): RLS and DB guards defend against code bugs and confused deputies; a fully compromised `oge_app`
process can still write rows that the same process is legitimately allowed to write. Closing H2/H3 completely requires a second
principal (Guardian signer / operator) for those facts — designed, not yet built.

## Main buildable gaps (no credentials needed) — next session
1. Ed25519 Guardian-signed auto decisions + attested provider readbacks (H1 DB-level, H2, H3) with regression tests.
2. OAuth lifecycle (consent/PKCE/token exchange/refresh/rotation) + real onboarding provider bindings.
3. Wire publish/edit-QC/analytics/comments/commerce-reconcile into the runner CLI with per-account adapter routing; move the
   closed-loop next-cycle planner from test fixtures into runtime code.
4. Owned-analytics adapters (IG/YouTube/TikTok), platform creative adaptation, campaign planning.
5. Remaining REST routes / Mission Control, shot-repair loop, product-fidelity QC in editing, Product Asset Factory ingest.
6. Mutation + soak tests; a fresh hidden creative eval set (v3) for an unbiased re-measurement.

## Technical readiness for a first store pilot vs. validated commercial production
- **First single-store pilot:** close item 1 above, the admin keychain (user), and supply B3 (real product + footage), B4 (one
  platform account, e.g. Facebook Page or Instagram), B5 (Shopify read-only app), the Anthropic key (entered empty — redo in
  Terminal), and (optional) Apify. Then the live register's first rows can run.
- **Validated commercial production:** requires live evidence the system does not have yet — real posts, measured reach, real
  orders, real generated video quality. Million-view reach and 100 paid orders/day remain objectives, not results; nothing is
  LIVE_VERIFIED.
