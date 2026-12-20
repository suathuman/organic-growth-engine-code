# Requirement traceability matrix — 2026-11-29 (independent, read-only re-audit)

**Snapshot:** HEAD `c0d2e67` (24 commits after the 11-28 matrix at `c02c6ce`, `git rev-list --count`). The tree is clean apart from untracked
`evidence/runs/2026-11-28-e2e/*`. Every claim in `autonomous-acceptance-2026-11-29.md`, `prelive-readiness-2026-11-28.md`,
`onboarding-checklist.md`, ADR-021/022, `community-accounts-apis-2026-11-29.md` and `evidence/runs/2026-11-29-*` was treated as a claim and
checked against code, migrations and tests.

**Tests re-run by this audit** (`OGE_INTERNAL_RESERVE_GB=2 OGE_DB=oge_test`, internal disk 5.2 GiB free). There was no full suite run and no
acceptance or soak run:

| Batch | Files | Result |
|---|---|---|
| 1 | `tests/security/{guardian-signer,review-closure,role-isolation}`, `integration/{planner-stale-drafts,community-ingest,facebook-quarantine-resolution,oauth-flow,adapters-tiktok-business}` | 8 files, 76 passed |
| 2 | `integration/{planner-platform-rotation,production-tick-bounded,community-post-product,conversion-router,account-manager,oauth-refresh,community-respond,brief-autonomy,onboarding,creative-critic-eval-v3,community-eval}` | 11 files, 112 passed + 1 expected fail (v3 critic floor, `it.fails`) |
| 3 | `integration/{publishing,runner-five-brands,research-actors,runtime-services}` | 4 files, 146 passed |
| 4 | `integration/{shopify-orders,webhook-ingress,shopify-admin,commerce-intelligence,inbox,research-client,runtime-cycle,runtime-production,runtime-resilience,runtime-routing,runtime-restart,cycle-handlers,community-handlers}` | 13 files, 115 passed |
| **Total** | | **36 files, 449 passed + 1 expected fail** |

Rows not covered by these files rest on the last full CI at HEAD~6 (1379/1379 + 1 expected fail, as reported by the caller and not re-run here)
or on the 11-28 run.

**Side effect, disclosed:** `community-eval.test.ts` rewrites `evidence/runs/2026-11-29-community/final-eval.json`. The rewrite changed only
the `at` timestamp; the metrics were identical. I copied my run's output to the session scratchpad and restored the committed bytes
(`git show HEAD:…`). `git status` is clean again.

**Yardstick:** Master v1.0 (§), EXT-001..004, DIRECTIVE-003 (D3), the 11-28 latest-directive areas (LD), and the **latest directive (LD-29)**:
- account automation to the maximum permitted, and the full OAuth lifecycle
- the Autonomous Community & Conversion Engine
- official community API research, including TikTok Business and Social MCP
- the Product Link & Conversion Router
- every handler wired into the persistent runtime
- closure of all audit findings, including the second independent signer and privileged credential isolation
- five-brand acceptance with adversity, mutation, hidden-eval and prolonged-runtime tests
- the consolidated onboarding checklist

**Status vocabulary:** DESIGNED · IMPLEMENTED · LOCAL_VERIFIED · SIMULATION_VERIFIED · CONTRACT_VERIFIED · PRE_LIVE_READY · LIVE_VERIFIED ·
BLOCKED. The rules from 11-28 still apply. In addition:
- **PRE_LIVE_READY** is given per path, never system-wide. It requires all of the following:
  - the highest level reachable without credentials;
  - no open critical/high defect on that path;
  - a path that does not depend on operator/Guardian separation, which stays nominal while the admin keychain is absent (C1b).
- **Not live evidence:** simulated accounts, publications, comments and orders (the five-brand acceptance and the soak).
- **"Contract" fakes:** OAuth providers, IG/YT/TT insights, the TikTok Business API and community APIs are fakes written from the dated
  research docs. No network was available to re-check them. Where the source file itself says UNVERIFIED, the row says so.

Blocker IDs are as on 11-28:
- **B1–B6:** see `blockers.md`.
- **OPS-KC:** the admin keychain. `daten/secure/` was still absent on 11-29.
- **OPS-LA:** the LaunchAgent consent.
- **TT-ACC (new):** the TikTok Accounts API access form plus a verified URL property.
- **META-AL (new):** the Meta allowlist for Page creation.

---

## A. Matrix

### A1. Account infrastructure (§11, EXT-001 §2, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ACC-01 | Dedicated Chrome workspace provisioning per brand × platform | §11.2.2, §4.3, LD | `infrastructure/browser/workspace.ts` | Profile dirs under the OGE root (0700), manifest (tenant/brand/platform/locale/tz), personal-profile refusal, single-session lock, playwright-core persistent context | H7 FIXED: `openWorkspace` now uses `realpathSync` + root binding (workspace.ts:67-70); symlink regression in `onboarding.test.ts`. Residual: lock TOCTOU (L4); not an OS boundary | none | yes (A1 local) | `tests/integration/onboarding.test.ts` (real Chrome against `tests/fixtures/fake-signup-site.ts`) | test run 11-29 | LOCAL_VERIFIED | Open the workspace on the real platform signup page (B4) |
| ACC-02 | Brand profile isolation (cookies, downloads, sessions) | §4.3, §11.2.2 | `workspace.ts` | Separate data dir per brand/platform, `acceptDownloads:false`, `--disable-sync`, mock keychain | Not an OS-level boundary (same uid). No domain allowlist enforced in the browser context | none | yes | `onboarding.test.ts` ("isolates brands") | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| ACC-03 | Resumable assisted onboarding engine (versioned plans, operator checkpoints, crash resume) | §11, §11.2 | `onboarding.ts`, `engines/account-manager/onboarding-deps.ts`, migr. 0019/0025/0031, `cycle-handlers.ts` | As 11-28, plus production `OnboardingDeps` (`accountOnboardingDeps`) wired in `launch/main.ts`; fact steps `ownership_readback`/`health_check` only completable by the Guardian (0031 trigger); runs cannot jump to `completed` | H2 CLOSED for the two fact steps. Residual (ADR-022): `profile_api`, `brand_assets`, `market_config`, `browser_workspace` still app-completed (forgeable by a brand session). Production Guardian daemon has NO provider readback deps bound (`scripts/guardian-signerd.ts:19`), so in production fact steps never complete | B4 for real; OPS-KC for the operator boundary to mean anything | partial: engine + deps yes; Guardian readbacks unbound | `onboarding.test.ts`, `guardian-signer.test.ts`, acceptance e2e | test run 11-29 | SIMULATION_VERIFIED | Full run per platform on a real brand account |
| ACC-04 | Google account / YouTube Brand Account + channel onboarding | §11.2.4, S15/S16 | `onboarding.ts`, `integrations/oauth/providers.ts` (google), `engines/account-manager/{oauth-service,profile,guardian-deps}.ts` | Assisted creation steps + Google OAuth (PKCE S256), `channels?mine` discovery/readback, YT profile update (description/keywords) with readback | Brand Account/channel creation is UI-only (human). Google "Testing" refresh tokens expire after 7 days (research §7) — app must be in production status | B4 (Google Cloud OAuth client, brand channel) | partial (connect/readback/profile yes; creation human) | `oauth-flow.test.ts`, `account-manager.test.ts`, acceptance (fake Google over HTTP) | `evidence/runs/2026-11-29-acceptance/acceptance.json` | SIMULATION_VERIFIED | Create/select a Brand Account, read the channel id back, bind it |
| ACC-05 | Instagram professional account onboarding | §11.2.5 | PLANS.instagram, providers.ts (meta_instagram), oauth-service discovery | Assisted create/switch + Instagram Login OAuth + subject readback + Guardian ownership | No account-type (BUSINESS/CREATOR) assertion beyond what readback returns; insights scope name UNVERIFIED; no profile/bio API exists (research §8) | B4 | partial | `oauth-flow.test.ts`, acceptance | acceptance.json | SIMULATION_VERIFIED | Real IG Professional account id readback + Page link |
| ACC-06 | TikTok account onboarding | §11.2.5 | PLANS.tiktok, providers.ts (tiktok = Login Kit v2) | Login Kit OAuth (open.tiktokapis.com), user-info readback; connected for 5 brands in the acceptance run | **Token route mismatch:** the only eligible publish/community route is the TikTok API for Business (`business-api.tiktok.com`, token `/tt_user/oauth2/token/`), but no Business OAuth provider exists; Login Kit tokens cannot drive `business-publish.ts` / `community-business.ts`. Login Kit token/revoke URLs UNVERIFIED | B4 (TikTok Business app + Accounts API access form); Business OAuth is buildable | no | `oauth-flow.test.ts` | acceptance.json | IMPLEMENTED | Real account + open_id readback |
| ACC-07 | Facebook Page onboarding (per brand) | EXT-001 §2 | PLANS.facebook, `lifecycle.ts`, providers.ts (meta_facebook), `guardian-deps.ts`, `page-create.ts` | OAuth, `/me/accounts` discovery, Page subject binding, Guardian-attested owner evidence, eligibility-gated Page creation (allowlist only) | Page creation via API only for allowlisted apps (research §0.1) → human creates Page. FB Login for Business dialog URL / PKCE UNVERIFIED | B4 | partial | `account-lifecycle.test.ts`, `account-manager.test.ts`, `guardian-signer.test.ts`, acceptance | acceptance.json | SIMULATION_VERIFIED | Real Page id, tasks CREATE_CONTENT/MODERATE/ANALYZE, ownership readback |
| ACC-08 | Meta Business Portfolio integration | EXT-001 §2 | PLANS.meta_business, `owner_business_ref` compare in lifecycle | Assisted portfolio step; Guardian self-readback compares `ownerBusinessId` (`guardian-deps.ts:18`) | No Business API calls (owned_pages, verification status) | B4 | no | none | — | IMPLEMENTED | Read portfolio id + Page ownership via Business API |
| ACC-09 | Profile picture / cover / bio / username / link configuration | §11.2.7, LD | `engines/account-manager/{profile,assets,usernames}.ts`, `profile_sync` handler | Desired-profile diff → provider apply (FB about/website/picture/cover, YT description/keywords/banner) → readback → drift; UI-only fields become assisted steps; asset validation (type/size/bio/link same-brand domain); handle suggestions | IG/TikTok have no profile API (research) → assisted. Asset minimums UNVERIFIED. Production `assets` dep throws "not configured" (main.ts). No recurring drift schedule (`profile_sync` never enqueued by a schedule) | B4, B3 (avatar/cover) | partial | `account-manager.test.ts` | test run 11-29 | SIMULATION_VERIFIED | Before/after readback per platform; manual-edit conflict (T09) |
| ACC-10 | OAuth lifecycle (consent, PKCE/state, token exchange, refresh, rotation) | §11.2.6, §4.3, T09 | `integrations/oauth/*`, `engines/account-manager/oauth-service.ts`, `apps/api/oauth-routes.ts`, migr. 0028, ADR-021 | Signed single-use expiring state, PKCE S256 where supported, own loopback callback listener, code exchange, Keychain-only versioned token refs, subject binding, scope readback, single-flight refresh + rotation, revoke/reauth, discovery | Fakes built from the dated research doc; several endpoints/PKCE/revoke UNVERIFIED (providers.ts `unverified`); TikTok Business OAuth absent (ACC-06); app credentials absent | B4 (OAuth apps + exact redirect URIs) | yes (refresh scheduled every 30 min) | `oauth-flow.test.ts`, `oauth-refresh.test.ts`, `account-manager.test.ts`, acceptance (4 fake providers over HTTP) | acceptance.json; boot smoke in commit 35c6d40 | SIMULATION_VERIFIED | Real consent per provider, refresh, rotation, revoke |
| ACC-11 | Ownership verification | §11.2.6, EXT-001 §2 | `lifecycle.ts` REQUIRES, `preflight.ts:112-113`, onboarding readback | Owner evidence must carry a 128-hex Ed25519 attestation from a registered `guardian_fact`/`evidence` signer (0031 `t_fact_evidence`); preflight + lifecycle verify and pin to subject/brand; subject uniqueness | H3 CLOSED in mechanism. Nominal until OPS-KC (Guardian key + `pg/oge_guardian` readable by same uid); Guardian daemon has no real provider readback bound | B4, OPS-KC | partial | `guardian-signer.test.ts`, `publishing.test.ts`, `account-lifecycle.test.ts` | test run 11-29 | LOCAL_VERIFIED | Readback of the real subject id/owner by provider API |
| ACC-12 | Account health monitoring (token expiry, restrictions, warnings, failed posts) | §11.2.8 | `engines/account-manager/health.ts`, `account_health` handler, adapter error classifiers, diagnosis breaker | Token expiry horizon, scope drift, restriction hook, state transition (RECONNECT) + human task; analytics/publish auth failures move account to RECONNECT | `account_health` is never scheduled (only `oauth_refresh_due` is); `restricted` provider check not implemented for any platform | buildable; live B4 | partial | `account-manager.test.ts`, acceptance revoked-token round | acceptance.json | SIMULATION_VERIFIED | Token-expiry and restriction detection on real accounts |
| ACC-13 | Session recovery (browser + onboarding) | §11 | `workspace.ts` persisted profile, `onboarding.ts` stale-step retry | Interrupted signup resumes from the persisted session; a crashed step is retried and finished steps are not repeated | M8: a stale `running` step can be re-executed while the first executor is alive | none | yes (local) | `onboarding.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Resume a real platform login session |
| ACC-14 | Permission revocation handling | §11.2.8, §12.2.1 | `preflight.ts` (permission_epoch, scope revoke, stops), lifecycle REVOKED/RECONNECT | Epoch bump/scope revoke/signer revoke fail closed; refresh failure or provider 401 → RECONNECT + epoch bump; reauth must return the registered subject | No provider deauthorization webhook / `debug_token` poll; detection only on use/refresh | B4 for detection | partial | `publishing.test.ts`, `oauth-refresh.test.ts`, acceptance R-revoked/reauth | acceptance.json | SIMULATION_VERIFIED | Revoke the app on a real account → route held |
| ACC-15 | Regional infrastructure (network region, geo proxy for research only) | §6, ADR-007 | none (only an Actor proxy flag in `actor-discovery.ts`) | — | No proxy configuration, no `authorized_network_region` handling | B1 (Apify proxy cost) | no | none | — | DESIGNED | Apify geo-proxy research run in target country |
| ACC-16 | Market configuration (market ≠ account country ≠ network region) | §6 | `engines/global-market/markets.ts`, `0001` / `0026` (AU), `brand_markets` | Closed market registry (US, GB, DE, FR, CH, CA, AU…), locales/currency/zones; preflight `market_unknown` | Separate `legal_account_country` / `commercial_music_territory` / holidays not modelled | none | yes | `tests/unit/markets.test.ts`, e2e | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |

### A2. Research intelligence (§7–8, EXT-004, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| RES-01 | Apify API client (runs, status, abort, dataset pagination, budget settle, caching, provenance) | §7.2, T01 | `integrations/apify/client.ts`, `research-run.ts`, `actor-runs.ts`, migr. 0023 | Checkpointed pagination, run-once start, ambiguous start → UNKNOWN_REMOTE (budget held), usage re-read settle, cache TTL | Contract basis per dated doc only; `maxTotalChargeUsd` behaviour unverified. PRE_LIVE_READY: highest level reachable without credentials; no open critical/high on this path (independent of operator/Guardian separation); residuals listed | B1 | yes once the token exists (CLI registers research handlers only when `apify/token` is present; it is absent) | `research-client.test.ts` (19), `research-ops.test.ts`, `apify.test.ts` | test run 11-29 | PRE_LIVE_READY | Real run: run id, pinned build, pagination, invoice vs ledger |
| RES-02 | Actor / API discovery | EXT-004, §15, LD | `engines/deep-research/actor-discovery.ts` | Store search, detail, input schema analysis, platform inference, pricing flags into the candidate registry | API/MCP/GitHub discovery not covered (Apify store only) | B1 | yes (A0) | `research-actors.test.ts` (9) | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | Real store search |
| RES-03 | Capability + cost evaluation of Actors | §7.1, LD | `actor-evaluation.ts` | Metrics (dup rate, null-vs-zero, cost per valid record); adopt / reject / needs_approval; paid or scope-expanding Actors need approval; credentialed Actors rejected without a run | C1 residual FIXED: paid adoption now requires `oge_operator` (0027 replaces the tenant_session gate; regression test in `research-actors.test.ts`) | B1, OPS-KC | partial | `research-actors.test.ts` | test run 11-29 | SIMULATION_VERIFIED | Benchmark 2–3 real Actors (cost, coverage, drift) |
| RES-04 | Source selection / research planner with rationale | §7.2, LD | `research-planner.ts` | Priority (never-collected > stale > candidates), budget-bounded, written rationale, blocks targets without an adopted Actor | — | B1 | yes | `research-ops.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | — |
| RES-05 | Competitor discovery | §8, EXT-004 | `competitor-discovery.ts` | Related accounts via shared hashtags/mentions, canonical + deduped | No search-based discovery (Google search Actor unused) | B1 | yes | `research-ops.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | Real competitor set for brand 1 |
| RES-06 | Viral outlier detection | EXT-004, §8.2 | `trend-intelligence/research-signals.ts`, `outliers.ts`, `baseline.ts` | ≥3× / ≤⅓ of matched account median, sponsored excluded, null ≠ 0, peer fallback stated | Actor field mappings are `-mapping-v0-unverified` | B1 | yes | `research-ops.test.ts`, `tests/property/core-libs.property.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | On real Reels/TikToks |
| RES-07 | Trend velocity tracking | §8.2 | `research-signals.ts` (`detectRisingVelocity`, `velocity`) | Two same-definition snapshots + peer set; ratio vs account median | No saturation / expiry model beyond insight expiry | B1 | yes | `research-ops.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | Real repeated snapshots |
| RES-08 | Success vs failure comparison | §8.2, EXT-004 | `content-comparison.ts` | Mechanism rates with counter-examples, capped low-sample confidence | Features are metadata-level (not semantic video features) | B1 | yes | `research-ops.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | — |
| RES-09 | Timestamped multimodal video understanding | §8.2, EXT-004 | `media-segments.ts`, `workers/media/analyze.py` (ffmpeg scdet, tesseract OCR, whisper.cpp + Silero VAD) | Scene/OCR/transcript/audio segments `[start,end)`, pinned tool versions, coverage PARTIAL_AV (never FULL), process-group kill | No semantic (vision-LLM) labelling of hooks/emotion/reveal. Accuracy under music/fast cuts unmeasured on real reels. H8 residual: `media_analyze` ingests with a tenant-only scope, so a brand job can write into another brand's inventory (code-read) | B1/B6 for real media | yes (handler) | `media-analysis.test.ts` (13, synthetic ground truth) | `evidence/runs/2026-11-28-final-closure/` | LOCAL_VERIFIED | Real competitor reels; human-validated sample |
| RES-10 | Audience / comment / purchase-intent intelligence | §8.3, LD | `comment-intelligence.ts`, `comment-lexicon.ts`, `research-analysis.ts` | Multi-intent lexicon classifier, spam / negation handling, demand summary | Held-out set C: **precision 0.875 / recall 0.269**, which is weak recall. No LLM classifier | B1 | yes | `research-ops.test.ts` (sets A/B/C) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Calibrate on real labelled comments |
| RES-11 | Music / sound trends | §8, LD | `research-signals.ts` `soundTrends` | Distinct-post/account velocity over 24 h windows | No TikTok Creative Center / Meta Sound Collection source. No licence linkage | B1 | yes | `research-ops.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | Real sound ids from Actor output |
| RES-12 | Geographic research | §6, LD | `research-signals.ts` `geoSplit`, `global-market/geo.ts` | Country only when provided, unknown stays unknown, share bounds | No region-specific collection (no proxy, no per-country queries) | B1 | yes | `research-ops.test.ts`, `facebook-insights.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | — |
| RES-13 | Research scheduling | §7.1, WF02 | `apps/worker/research-handlers.ts` (`researchSchedules`) | Recurring research stages; exercised through `buildRuntime()` with an Apify fake in the acceptance run | Only registered when the Apify token exists (absent) | B1 | yes once token exists | `research-loop.test.ts`, `research-ops.test.ts` | acceptance.json | SIMULATION_VERIFIED | 7-day pilot cadence |
| RES-14 | Prioritization + deduplication | §7.2.5 | planner, `insights.ts` (supersede by `pattern_key`), raw record hashes | Idempotent upsert, history kept, cross-brand evidence refused | — | B1 | yes | `research-ops.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | — |
| RES-15 | Research → creative transfer (evidence-linked insights cited by briefs) | EXT-004 | `insights.ts`, `brief_guard` (0023/0026), `cycle-handlers.ts` `brief_draft` | Briefs must cite this brand's insight/experiment rows; `planner_tick` (runtime) drafts `brief_draft` from current insights; stale-insight drafts are retired (G3) | Brief creation is autonomous; approval still needs operator or Guardian (no auto approval before 10 calibrations) | LLM approval exists; B1 for real insights | yes | `cycle-handlers.test.ts`, `planner-stale-drafts.test.ts`, acceptance | acceptance.json | SIMULATION_VERIFIED | — |
| RES-16 | Chase Heaven all-Reels inventory + 7 training videos full AV | §8.1, T02 | `coverage.ts` (registry) | Coverage registry + statuses | Zero items collected | B1, B6 | no | `coverage` tests | — | BLOCKED | Full inventory at a fixed cutoff, missing list |
| RES-17 | Research coverage registry (by count and by time, no fake 100 %) | §8.1 | `coverage.ts` | Interval union, gaps, status rules | — | none | yes | property + unit tests | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| RES-18 | Ai MODA corpus analysis (D3 §4) | EXT-002 §3, D3 §4 | `workers/research/*`, `docs/research/ai-moda-corpus.md` | Counts reproduced, 1,110 media linked, 59 videos machine-analysed | No independent human validation; prompt↔output adherence is machine-only | none | yes | (python, no vitest) | `docs/research/ai-moda-*` | LOCAL_VERIFIED | — |
| RES-19 | Facebook competitor intelligence (Reels / posts / comments Actors) | EXT-001 §5 | `apify/mappings.ts` FB reel mapping, `tests/unit/fb-community-research.test.ts` | Normalizer for FB reels | Mapping unverified. No FB Actor evaluated | B1 | partial | `fb-community-research.test.ts` (6) | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | Real FB Actor sample |
| RES-20 | Authenticity & trust intelligence (AI complaints, fake claims, delivery) | §8.3 | lexicon intents (trust/complaint classes), no dedicated engine | Trust/complaint intents classified | No authenticity tracker joining refunds/complaints; no feed into fulfillment | buildable | no | `research-ops.test.ts` | — | DESIGNED | — |

### A3. Creative intelligence (§9, EXT-004, D3 §3, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| CRE-01 | Product / market understanding (Product Truth, claims with evidence) | §5.1, LD | `0001`/`0009` products, product_claims (evidence trigger), `brief_draft` context | Verified claims only (allowed_for_marketing, valid_until) fed to drafting; preflight claim checks | No catalog extraction (WF01); no category rule engine | B3 | partial | `creative-commerce.test.ts`, `claim-normalization.test.ts`, `publishing.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real product truth for brand 1 |
| CRE-02 | Brand DNA | §5.1, LD | `cycle-handlers.ts` (reads `audit_events action='brand.dna'`), `creative-critic.ts` BrandDNA | DNA used by drafting and critic | No table, no versioning, no onboarding capture; stored as a free audit event | B3 | no | `cycle-handlers.test.ts`, critic eval | 11-28 run (not re-run 11-29) | IMPLEMENTED | — |
| CRE-03 | Audience definition | §8.3, §9.1 | `creative_briefs.target_audience` (mandatory) | Required field per brief | No audience model/segments derived from research | B1 | partial | `creative-commerce.test.ts` | — | IMPLEMENTED | — |
| CRE-04 | Hook tournaments (~20 → 5 → ≤3) | §9.1, LD | `creative-critic.ts` `hookTournament` | Family evidence weighting, tournament selection | Still not wired into any production handler (`hookTournament` only referenced in critic + sim fixtures) | LLM | no | `tests/fixtures/sim-stages.ts` (e2e) | e2e evidence | SIMULATION_VERIFIED | — |
| CRE-05 | Viral DNA library | §8, EXT-004 | research insights `pattern`; `viral_patterns` table absent | Insight patterns with evidence/expiry | No reusable cross-brand Viral DNA library with holdout promotion | B1 | no | `research-ops.test.ts` | — | IMPLEMENTED | — |
| CRE-06 | Storytelling / retention strategy | §9.1-9.2, EXT-004 | brief fields `retention_strategy`, storyboard shot purposes in `BriefDraftSchema` | Mandatory fields; critic checks hook timing / CTA | No retention model; retention metrics only via UNVERIFIED insight readers (PLT-14) | B4 for retention data | partial | `cycle-handlers.test.ts`, critic eval | 11-28 run (not re-run 11-29) | IMPLEMENTED | Retention readback per platform |
| CRE-07 | Positioning | LD | none | — | No positioning/differentiation-vs-competitor module (critic only checks cross-brand similarity) | buildable | no | none | — | DESIGNED | — |
| CRE-08 | Script + storyboard contract (§9.2) | §9.2 | `BriefDraftSchema` (shots with start/end/purpose/text/VO) | LLM-drafted storyboard stored in `audit_events.detail` | No `scripts`/`storyboards`/`shots` tables; no camera/light/continuity/required_asset fields per §9.2; not linked to the prompt compiler | LLM | partial | `cycle-handlers.test.ts` (fake LLM) | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | One real LLM draft (key present; spend approval) |
| CRE-09 | Hypothesis validation (pre-registered experiments) | §9.1, §15 | `engines/learning/experiments.ts`, migr. 0024 | Randomized stratified assignment, frozen design, fixed-age outcomes, inverse-variance analysis, lessons only from concluded experiments | M2 open: experiments/lessons forgeable from a brand session (designed→concluded jump, decision flip, arbitrary-arm assignment, seed readable) | none | yes (`learning_evaluate` handler) | `experiments.test.ts`, `experiments-analysis.test.ts` (power-checked property) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real publication outcomes |
| CRE-10 | Platform adaptation (FB Creative Adaptation Engine, per-platform captions/variants) | EXT-001 §2/§6, §10.3 | editing `specs.ts` per-platform export only | Per-platform render formats / safe zones | No caption/title/CTA/hook adaptation per platform; identical copy reused | buildable | no | `editing.test.ts` (formats) | — | DESIGNED | — |
| CRE-11 | Campaign planning | §9.1, §16.2 `/v1/campaigns/plan` | `engines/planning/next-cycle.ts`, `apps/worker/planner.ts` | Runtime next-cycle planner: platform rotation over publishable platforms only, explore/exploit from DB scores, rationale in `plan.next_cycle` | No campaign object / campaign API / experiment-allocation across campaigns; `/v1/campaigns/plan` absent | buildable | yes (planner) | `planner-platform-rotation.test.ts`, acceptance | acceptance.json | IMPLEMENTED | — |
| CRE-12 | Conversion strategy (CTA, landing, attribution code) | §9.1, §14.2 | brief `conversion_objective`, critic CTA check, `attribution.ts` codes | Required field + CTA screening + attribution codes | No landing-page/offer strategy logic | B5 | partial | critic eval, `commerce-intelligence.test.ts` | 11-28 run (not re-run 11-29) | IMPLEMENTED | Real CTA → store visit |
| CRE-13 | Multi-category testing | §1, EXT-002 §5 | critic hidden set (5 categories), 108 benchmark specs | Category-agnostic critic and libraries; no fashion default | No generated output across categories | B2/B3 | partial | `creative-critic-eval.test.ts` | `evidence/runs/2026-11-28-creative-critic/` | LOCAL_VERIFIED | — |
| CRE-14 | Independent evaluation of generic / repetitive / weak content | §9.1, §10.3, LD | `creative-critic.ts`, `semantic-judge.ts` | Fail-closed lexical critic + independent grounded semantic judge (LLM, quote must exist in draft) wired into `brief_draft` | **Fresh blind v3: P 0.686 / R 0.854 / S 0.529 — below the pre-registered floor S ≥ 0.70**; v2 (S 0.93) was overfit. Semantic judge never measured (Anthropic key stored empty). `creative-critic-eval-v3.test.ts` is `it.fails` | Anthropic key re-entry + spend approval | yes | `creative-critic-eval-v3.test.ts` (expected fail, re-run 11-29) | `evidence/runs/2026-11-29-creative-critic-v3/` | IMPLEMENTED | Judge measured once on the still-blind v3 set; S ≥ 0.70 |
| CRE-15 | Provider-agnostic LLM gateway | §2.1 | `llm-gateway.ts` (AnthropicGateway, zod structured output, stop-reason check, refusal → human, cost from usage) | Fail-closed when the key is absent | No cheap/local routing tier; only one provider | spend approval (key present) | yes | `llm-gateway.test.ts` (local fake) | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | One budgeted real call; cost reconciliation |
| CRE-16 | Staged risk-based brief autonomy (D3 §3) | D3 §3 | `guardian/policies/brief-autonomy.ts`, 0014/0025, `preflight.ts:71-85` | Scope + calibration + attested independent review + breaker + sampling | H1 CLOSED in mechanism: `brief_approvals` INSERT requires `guardian_session()` for auto / `operator_session()` for human (0031:26), Ed25519 typed claims, HMAC retired, preflight verifies registered `guardian_decision` key + attested review. Residual: policy inputs (`approve_brief` scope, `brand_markets`, `product_claims`) still app-writable; nominal until OPS-KC | OPS-KC | partial | `brief-autonomy.test.ts`, `publishing.test.ts` (forged auto approval), `guardian-signer.test.ts` | test run 11-29 | LOCAL_VERIFIED | — |
| CRE-17 | Evidence-backed brief required for every production candidate (EXT-004) | EXT-004 | publish preflight (`no_creative_brief` HOLD), 0009/0023 | Enforced at publish | Production chain refuses non-approved briefs (`production-handlers.ts:107,243`); `planGeneration(briefId?)` itself still unchecked (H1(3), defence-in-depth only) | none | partial | `publishing.test.ts`, `creative-commerce.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |

### A4. Prompt compilers, visual intelligence, product asset factory (§10, EXT-002, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| VIS-01 | Model-specific compilers (scene spec → Veo / Runway / Higgsfield / dry-run; image, i2v, t2v, multi-ref, keyframe, audio, defect repair) | EXT-002 §7 | `prompt-compiler.ts` | Per-route compile; `prompt_compile → generation_plan` stage of the runtime production chain | Only dry-run route enabled (no verified capability); no generation adapter injected in production main | B2 | partial | `prompt-compiler.test.ts`, `runtime-production.test.ts` | acceptance.json | SIMULATION_VERIFIED | Compile → real Higgsfield model per route |
| VIS-02 | Reference-first production | §10.1, ADR-004 | SceneSpec refs, `generation.ts` reference sha → CAS bytes | References by sha256, uploaded per contract | No reference sheet builder | B2/B3 | partial | `generation.test.ts`, `adapters-higgsfield.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| VIS-03 | Product identity / geometry preservation check | §10.3, EXT-002 §4 | `workers/media/vision_qa.py` (fidelity), `anatomy_agreement.py` | OpenCV feature fidelity screening with measured agreement on Ai MODA | Not wired into generation QA or editing; not ground truth | B2/B3 | no | python only | `docs/research/ai-moda-*` | LOCAL_VERIFIED | Real product vs generated shots |
| VIS-04 | Character consistency | EXT-002 §5/§8 | visual library entries, benchmark specs | Library guidance only | No identity embedding / consistency metric | B2 | no | `visual-eval.test.ts` (none for identity) | — | DESIGNED | — |
| VIS-05 | Cinematography / lens / camera / camera-motion library | EXT-002 §5 | `visual-library.ts` (18 groups, sourced) | Versioned, searchable, category-agnostic entries | Effectiveness unbenchmarked (status `benchmarked` never reached) | B2 | yes (lookup) | `prompt-compiler.test.ts` / library tests | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Benchmark per entry |
| VIS-06 | Lighting / exposure / texture library | EXT-002 §5 | `visual-library.ts` | as VIS-05 | as VIS-05 | B2 | yes | as VIS-05 | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| VIS-07 | Materials / fabric / skin realism library | EXT-002 §5 | `visual-library.ts` | as VIS-05 | as VIS-05 | B2 | yes | as VIS-05 | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| VIS-08 | Human motion / anatomy library + anatomy screening | EXT-002 §5/§8 | `visual-library.ts`, `vision_qa.py` (MediaPipe) | Library + anatomy screening | Screening is not a validated detector | B2 | partial | python | — | LOCAL_VERIFIED | — |
| VIS-09 | Fashion editorial / premium commercial / UGC / product demo styles | EXT-002 §5 | `visual-library.ts`, editing `STYLE_SPECS` | Entries + editing styles (fast hook, cinematic, UGC, product demo) | — | B2 | yes | `editing.test.ts` | `evidence/runs/2026-11-28-editing/` | LOCAL_VERIFIED | — |
| VIS-10 | Keyframe / transitions / morphing / seamless loops | EXT-002 §5/§7 | compiler keyframe route, editing xfade | Compile route + xfade in renderer | Morph/loop generation not exercised | B2 | partial | `prompt-compiler.test.ts`, `editing.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| VIS-11 | Defect-specific repair prompts / shot-level repair | §10.3, EXT-002 §5/§7 | compiler `defect repair` task, library group | Compile only | No repair loop: QA defect → repair job → re-QA | B2 | no | `prompt-compiler.test.ts` | — | IMPLEMENTED | Repair job on a real defective render |
| VIS-12 | Audio / ambient realism | EXT-002 §5 | library group; editing synth SFX | Entries + synthetic SFX | No audio-generation route | B2 | no | `editing.test.ts` | — | IMPLEMENTED | — |
| VIS-13 | Product Asset Factory (original evidence vs synthetic derivatives, multi-view, flatlay / ghost mannequin, detail shots) | EXT-002 §4 | `product_assets` roles (0009), `media_provenance_guard` (0025) | Provenance immutable; generated bytes forced `ai_generated` + synthetic; original_evidence role distinct | No ingest pipeline, view-completeness check, flatlay/ghost-mannequin generation or fidelity validation | B3, B2 | no | `generation.test.ts`, `publishing.test.ts` (provenance) | 11-28 run (not re-run 11-29) | IMPLEMENTED | Ingest real product photos |
| VIS-14 | Visual evaluation framework (flicker, blur, exposure, cuts, palette; human dims never machine-scored) | EXT-002 §8 | `workers/media/visual_eval.py` | Machine metrics on synthetic clips | No product fidelity / prompt adherence / audio sync metrics on generated output | B2 | partial | `visual-eval.test.ts` (4) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real generated outputs + blind human rating |
| VIS-15 | VBench / VBench 2.0 evaluation | EXT-002 §8 | ADR-019 | Evaluated, not installed (CUDA, ~8.6 GB) | Decision only | none | n/a | none | `docs/decisions` ADR-019 | DESIGNED | — |
| VIS-16 | ≥100 benchmark specifications executed progressively | EXT-002 §8 | `benchmarks.ts` (108 specs) | Specs exist | 0 executed | B2 (approved test budget) | no | unit | — | BLOCKED | Low-cost progressive benchmark |
| VIS-17 | Autonomous Prompt Learning Lab (lineage, benchmark → canary → active, rollback) | EXT-002 §9, D3 §5 | `prompt-lab.ts`, migr. 0013 | Immutable versions, only verified runs count, ledger costs, CI / Wilson, activation from DB outcomes | No real runs | B2, B4 | partial | `creative-commerce.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real canary |

### A5. Higgsfield integration (§10.2, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| HF-01 | Capability discovery (model catalog, estimates) | §10.2 | `integrations/higgsfield/models.ts`, `adapter.ts` (`capabilities`, `primeEstimates`) | Static model table + estimate cache; unestimated models are unroutable | No dynamic catalog endpoint (none documented); `/estimate/{model}` path for multi-segment ids UNVERIFIED | B2 | yes | `adapters-higgsfield.test.ts` (57) | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Catalog/estimate vs real account |
| HF-02 | Routing with rationale | §10.2 | `engines/production/generation.ts` `routeModel` | Hard gates (kind/aspect/duration/refs/cost) and rationale stored | `measuredQuality` is null for every model, so routing is by cost only | B2 | yes | `generation.test.ts` (11) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| HF-03 | Request validation | §10.1 | `validateRequest` | Unsupported params rejected | H5 FIXED in practice: extras pass only when listed in `allowedExtraKeys` (default empty) and not reserved (`json-api-adapter.ts:36-38`). No test covers a non-empty allowlist | B2 | yes | `generation.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| HF-04 | Async tracking (submit → status → outputs → CAS) | §10.2 | `generation.ts` submit/poll, `adapter.ts` | Durable SUBMITTING, status mapping, CAS ingest, output expiry ≠ failure | As 11-28; `generation_tick` runs in `buildRuntime()`, but production `main.ts` injects no generation adapter ("jobs wait until one is injected") | B2 | yes (`generation_tick`, but the CLI registers no generation adapter) | `generation.test.ts`, `adapters-higgsfield.test.ts`, `tests/fixtures/fake-higgsfield.ts` | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Real job lifecycle |
| HF-05 | Budget reservations | §4.2 | `guardian/budgets/ledger.ts` | Hierarchical reserve / settle / release, replay-safe | OVERAGE does not stop the brand (M3) | B2 | yes | `budget.test.ts` (11), e2e | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Ledger vs Higgsfield invoice |
| HF-06 | Cancel | §10.2 | `cancelGeneration`, adapter cancel (202 queued / 400 started) | CANCEL_REQUESTED → provider truth | — | B2 | yes | `adapters-higgsfield.test.ts` | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Cancel a queued real job |
| HF-07 | Reconcile ambiguous submits | §3.2, §10.2 | `reconcileUnknown`, opt-in idempotent replay | Never resubmits without proof | M4: the generic JSON adapter trusts a single empty lookup as "not created"; Higgsfield key retention UNVERIFIED | B2 | yes | `generation.test.ts` | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | Replay semantics on the real API |
| HF-08 | Recovery (stale SUBMITTING, 404, crash) | §3.2 | `recoverStaleSubmits`, 404 → UNKNOWN_REMOTE | Sweeper + no release on 404 | Terminal job with RESERVED reservation not swept (M3) | none | yes | `generation.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| HF-09 | Higgsfield webhook verification | §3.2 | `integrations/higgsfield/webhook.ts` | Per dated contract | Not mounted in `apps/api/webhooks.ts` (only Shopify + Meta routes exist) | B2 | partial | `adapters-higgsfield.test.ts` | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Real signed callback |
| HF-10 | State-machine integrity of generation_jobs (H4) | security review | 0025 `generation_guard` | Legal-transition table, immutable identity, outputs only on success, actual ≥ 0 | H4 unchanged (ADR-022 follow-up): legal chain PLANNED→…→SUCCEEDED with fabricated outputs/`actual_minor` writable by a brand session; needs Guardian-read provider status | none | n/a | `generation.test.ts` (forgery test) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |

### A6. Professional editing (§10.3, R07, T07, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| EDT-01 | Objective-driven EDL planner (cut selection, hook-first, dedupe, retries) | §10.3 | `engines/editing/planner.ts` | Deterministic seeded EDL, decision log, byte-identical re-plan | Source-set sensitive (e2e gap 11: QC fail with 10 clips) | none | yes (`edit_assemble` runtime handler) | `editing.test.ts` (11) | `evidence/runs/2026-11-28-editing/` | LOCAL_VERIFIED | — |
| EDT-02 | Beat-synced cuts | §10.3 | `music.ts` beat detector, planner snapping | ±15 ms on synthetic tracks | Real music untested | real licensed music | yes | `editing.test.ts`, `editing-qc.test.ts` | as above | LOCAL_VERIFIED | — |
| EDT-03 | Reframing / safe zones per platform | §10.3 | `planner.ts` computeReframe, `specs.ts` SafeBox | Face/saliency reframe, blurred pad, safe-box checks | Platform safe zones/specs self-declared UNVERIFIED (from memory) | none | yes | `editing-qc.test.ts` (22) | as above | LOCAL_VERIFIED | Platform spec check against current docs + real upload |
| EDT-04 | Captions (word-timed, burned ASS) | §10.3 | `captions.ts`, whisper word timestamps | Cue builder + property test; sync re-measured on output | One speech clip (Russian) only; no SRT/VTT sidecar; no translation | none | yes | `editing.test.ts`, `editing-qc.test.ts` | as above | LOCAL_VERIFIED | — |
| EDT-05 | Audio mix: ducking, loudness normalization, true peak | §10.3 | `render.ts` | Measure → gain → limiter → re-measure encoded (−14 LUFS) | Platform loudness target not documented-verified | none | yes | `editing-qc.test.ts` | as above | LOCAL_VERIFIED | — |
| EDT-06 | Render (x264/AAC, faststart, exact frame accounting) | §10.3 | `render.ts` | Bitexact, reproducible sha256 | — | none | yes | `editing.test.ts` | as above | LOCAL_VERIFIED | — |
| EDT-07 | Watermark detection (source watermark screening) | LD | `edit_features.py`, `analysis.ts`, `qc.ts` | Static-edge temporal-median detector; flags, never crops | In-sample tuning only (38 clips, 2 inspected); OCR leg never fired, so unverified; misses moving/faint/locked-off watermarks | none | yes | `editing.test.ts` (burned-logo positive/negative) | as above | LOCAL_VERIFIED | Held-out labelled watermark set |
| EDT-08 | Music rights gate (licence, territory, platform, expiry, hash) | §10.3, LD | `music.ts` musicGate / assertMusicCleared | Enforced in planner, renderer and QC | `MUSIC_LIBRARIES` all BLOCKED; `music_licenses` table not built; no real licence source | licensing decision (music library) | no | `editing.test.ts` | as above | BLOCKED | Real licensed track per platform |
| EDT-09 | Final technical QC on output (conformance, black/freeze, cuts, beat, subtitle sync, safe zone, loudness, music rights) | §10.3, T07, LD | `qc.ts` | Measured on output file; defect file rejected | No product-fidelity or AI-label QC; no measured false accept/reject on held-out defective clips | none | yes | `editing-qc.test.ts` (22) | as above | LOCAL_VERIFIED | Real generated media + defective held-out set (T07) |
| EDT-10 | Scene/shot repair, speed, stabilisation, colour continuity | §10.3 | colour advisory only | Advisory colour rule (relaxed after measurement) | No repair loop, no speed/stabilisation | B2 | no | — | — | DESIGNED | — |
| EDT-11 | Editing as an autonomous worker stage (edit_assemble/qa handler) | §3.3 WF06 | `apps/worker/production-handlers.ts` (`edit_assemble`, `qa_independent`) | Edit + measured QC as runtime stages; `qa_independent` requests an external evidence signature (`qa_review_request`) | No production consumer for `qa_review_request` (reviewer tool exists only in tests); heavy kinds gated by storage | buildable | partial (stops at the external reviewer) | `runtime-production.test.ts`, `runtime-cycle.test.ts`, acceptance | acceptance.json | SIMULATION_VERIFIED | — |
| EDT-12 | Preserve AI provenance/labels through editing | §10.3 | renderer leaves metadata untouched | Nothing stripped | No C2PA/label carry-through or check | buildable | n/a | none | — | DESIGNED | — |

### A7. Four-platform publishing (§11.3, §12, EXT-001 §3, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| PUB-01 | Platform-independent routing via capability registry (Facebook not an exception) | §11.1, EXT-001 §6 | `platforms.ts`, `preflight.ts`, `delivery.ts` | One gate for all platforms; provider-bound capability | `capability_registry` still operator-seeded (acceptance "operator-seeded SIMULATION"); adapter routing is now per account (MB-10) | B4 | partial | `publishing.test.ts` (50) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PUB-02 | Combined fail-closed preflight immediately before every effect | §12.2 | `preflight.ts` | Bytes hash, attested QA/rights, market, scope, signed release, budget, rate, outbox, brief, crosspost | H3 CLOSED: owner/policy evidence verified against registered signers. Residual G5 (HOLD retried to DEAD_LETTER) | OPS-KC | yes | `publishing.test.ts` (re-run 11-29) | test run 11-29 | LOCAL_VERIFIED | — |
| PUB-03 | Scheduling (local due-time) | §12.3 | `global-market/schedule.ts`, outbox due | Local scheduling preferred | No learned posting windows per market/account | none | yes | `schedule.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PUB-04 | Time zones / DST gap & fold policy | §3.2, T13 | `schedule.ts` resolveLocal | Explicit gap/fold policy; property oracle incl. southern hemisphere and non-DST | — | none | yes | `schedule.property.test.ts`, `schedule.test.ts`, e2e | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PUB-05 | Media preparation per platform | §10.3, §12.2.3 | `platforms.ts` checkMedia, editing specs | Duration/aspect/size rules | Specs UNVERIFIED for IG/TT/YT edit exports | none | yes | `media-probe.test.ts`, `publishing.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real upload acceptance |
| PUB-06 | Captions / titles bound to the manifest | §12.1 | `manifest.ts` (caption_sha256, canonical JSON) | Exact approved caption hashed and signed | No per-platform caption generation (see CRE-10) | none | partial | `publishing.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PUB-07 | Disclosures (AI label, own-brand, paid partnership; FB AI-disclosure verification route, D3 §2) | §11.3, EXT-001, D3 §2 | `manifest.ts` exact booleans, `disclosure-verifier.ts`, 0015/0025, adapters | As 11-28 + optional `disclosureCheck` wiring into reconcile (G2a) and operator quarantine resolution (G2b, 0034) with append-only resolutions | Production main wires no disclosure verifier → every synthetic FB reel goes to operator review; TikTok labels UNVERIFIED; YouTube with `ai_label_supported=false` excluded by planner | B4, OPS-KC | partial | `publishing.test.ts`, `facebook-quarantine-resolution.test.ts` | test run 11-29 | SIMULATION_VERIFIED | Live pilot: observed label on a public post per platform |
| PUB-08 | Permission + budget preflight (scope, epoch, reservation, caps) | §12.2.5 | `preflight.ts`, ledger | Scope max/currency, serialized cap counting | — | none | yes | `publishing.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PUB-09 | Idempotency / exactly-once (outbox, fencing, logical effect key) | §3.2, §12.1 | `engines/orchestrator/tasks.ts`, `delivery.ts`, inbox/outbox | Fenced ack, no re-dispatch, cancel flag survives death | Remote exactly-once impossible where the provider lacks idempotency (documented) | none | yes | `tasks.test.ts`, `inbox.test.ts`, `publishing.test.ts`, e2e A4 | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PUB-10 | Ambiguous remote reconciliation | §12.3 | `delivery.ts` reconcile, adapters `resolveAmbiguous` | In-process timeout path resolved; quarantine otherwise | e2e gap 3 still open by design (IG container PUBLISHED without media id is never auto-resolved); now routed to a `publication_quarantine` human task whose consumer is a library function only | none | partial | `publishing.test.ts`, e2e R1 | e2e evidence | SIMULATION_VERIFIED | Lost-ack reconciliation on a real account |
| PUB-11 | Public verification (PUBLIC_VERIFIED only by authoritative readback) | §12.3 | adapters + `reconcile` | Readback bound to the recorded handle; FB via Page listing | TikTok readback cannot see private posts | B4 | yes | `publishing.test.ts`, adapter suites, e2e | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | Real permalink + visibility readback |
| PUB-12 | Cross-platform duplicate prevention (IG→FB auto-crosspost) | EXT-001 §3 | `preflight.ts:260-285`, `account_links` | HOLD unless "off" proven by PASS unexpired `policy` evidence | H3 CLOSED: crosspost-off needs Guardian-attested `policy` evidence with link-exact subject; Guardian readback of the Accounts Center setting unbound in production (no API, research) | B4 (Accounts Center proof) | partial | `publishing.test.ts` | test run 11-29 | LOCAL_VERIFIED | Screenshot/API evidence of the crosspost setting |
| PUB-13 | Rate limits (FB 30/24 h, IG daily limit, YT quota, TT caps, Retry-After / BUC) | §3.2, EXT-001 | `facebook-reels.ts`, `instagram/errors.ts`, `youtube/quota.ts`, `tiktok/direct-post.ts`, `meta/graph.ts` | Local enforcement + classification | Quotas from docs, not measured | B4 | yes | adapter suites, `publishing.test.ts` | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Observe real headers/quota |
| PUB-14 | Token expiry | §11.2.8 | adapter 401/190 classification; `token_ref` | 401/190 → not_sent/auth; single-flight refresh before expiry; RECONNECT on loss | Live expiry semantics per provider unobserved | ACC-10 | yes | `oauth-refresh.test.ts`, acceptance revoked-token round | acceptance.json | SIMULATION_VERIFIED | Expired-token behaviour live |
| PUB-15 | Failed / resumable uploads | §11.3 | `youtube/upload.ts` (resumable session), `tiktok/direct-post.ts` (chunks), `facebook-reels.ts` (START/FINISH) | Resume same session/intent; effect boundary documented | — | B4 | yes | adapter suites | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Interrupted real upload |
| PUB-16 | Platform restrictions / policy rejections | §3.2 | error classifiers | Policy → terminal; restricted/auth → account RECONNECT + human task (no dispatch while not ACTIVE) | G5: a HOLD needing a human is retried as an ordinary failure until DEAD_LETTER (`publish-routing.ts:105`, `tasks.ts:162`) | B4 | partial | acceptance | acceptance.json | SIMULATION_VERIFIED | — |
| PUB-17 | Emergency stop (task/campaign/account/brand/tenant/global) | §4.1, R13 | `guardian/emergency-stop/stop.ts`, MCP `oge_emergency_stop`, REST `/v1/system/stop` | Local stop epoch honoured by runner, generation, preflight | Remote cancel of provider schedules not built | none | yes | `tasks.test.ts`, `runner-five-brands.test.ts`, `mcp.test.ts`, e2e R2 | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Stop during a real in-flight upload |
| PUB-18 | Recovery (lease expiry, SIGKILL, WAIT_REMOTE) | §3.2, T19 | `tasks.ts`, `runner.ts` | Fenced recovery, no double post | M6: heartbeat errors swallowed; zombie handlers unfenced for non-publish kinds | none | yes | `tasks.test.ts`, `publishing.test.ts`, e2e (real SIGKILL) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PUB-19 | Instagram Reels adapter | §11.3, T10 | `integrations/instagram/reels.ts`, `errors.ts` | Container → poll → publish exact container → media readback; `is_ai_generated` | Gap 3 (PUB-10); public URL hosting for `video_url` undecided | B4 | yes once tokens exist | `adapters-instagram.test.ts` (34) | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Public Reel on the brand account (T10) |
| PUB-20 | YouTube Shorts adapter | §11.3, T12 | `integrations/youtube/upload.ts`, `quota.ts`, `errors.ts` | Resumable insert, explicit privacy, `containsSyntheticMedia`, channel-bound readback | Shorts criteria / publishAt scheduling not exercised | B4 (Google Cloud OAuth, channel) | yes once tokens exist | `adapters-youtube.test.ts` (38) | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Public Short + label readback (T12) |
| PUB-21 | Facebook Page Reels adapter | EXT-001 §3, T22 | `integrations/meta/facebook-reels.ts`, `graph.ts` | START/upload/FINISH, AI self-claim, Page-listing verification, 30/24 h | Remote scheduling deliberately unused; `feed_targeting` effect unmeasured | B4 | yes once tokens exist | `publishing.test.ts` (FB suite, fake Graph) | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Live Reel, `post_id`, permalink, disclosure observed (T22) |
| PUB-22 | TikTok publishing via an eligible route | §11.3, T11 | `integrations/tiktok/{business-publish,direct-post}.ts`, preflight deny-by-default | Direct Post always DENIED; new TikTok API for Business publish adapter (default OFF, needs opt-in, verified media host, Guardian-attested eligibility evidence) | Not exercised end to end; field names UNVERIFIED; no producer of the eligibility attestation; no Business OAuth token (ACC-06); no media host on a verified domain; TikTok `maxApiPublishesPer24h` unset (doc: 15/day) | B4: TikTok Accounts API access form + verified URL property + Business app | no | `adapters-tiktok-business.test.ts` (12), `adapters-tiktok.test.ts` | test run 11-29 | BLOCKED | Publish one public video via Business API; labels observed; video id swap verified |
| PUB-23 | Remote schedule cancel / CANCEL_UNCERTAIN / ALREADY_PUBLIC | §12.3 | none (local cancel only) | — | Not built | B4 | no | none | — | DESIGNED | — |
| PUB-24 | Publish stage wired into the production worker | §3.3 WF08 | `apps/worker/publish-routing.ts`, `launch/{main,registry}.ts` | `routedPublishHandler`/`routedReconcileHandler` registered by `buildRuntime()`; per-account adapters with Keychain tokens; IG + FB always, YouTube only when operator sets made-for-kids/category env | Release approval (`release_approval_request`) has no production consumer → nothing reaches publish without test-side principals | B4, OPS-KC, approver tooling | partial | `runtime-routing.test.ts`, `runtime-cycle.test.ts`, acceptance, soak | acceptance.json, soak.json | SIMULATION_VERIFIED | — |
| PUB-25 | Release approval tooling (approver key registration + signing CLI) | §4.1, §12.1 | `guardian/permissions/approval.ts` | Ed25519 verify with purpose separation | Unchanged: no script registers a release approver or signs approvals; checklist §1 says "same way" but no such command exists | OPS-KC | no | `evidence-signers.test.ts` | 11-28 run (not re-run 11-29) | IMPLEMENTED | — |

### A8. Community / comment management (§13, EXT-001, T14, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| COM-01 | Own-comment ingestion IG / YT / FB | §13 | `engines/community/{ingest,poll}.ts`, `integrations/meta/{community-graph,community-webhook}.ts`, `integrations/youtube/community-comments.ts`, `integrations/tiktok/community-business.ts`, `apps/worker/community-handlers.ts` | Scheduled poll (5 min) + signed Meta webhook, dedup, account/brand routing checks (G8 fixed: post owned by another account → QUARANTINED), poll scopes registered from own verified posts | TikTok adapter not wired in production (`adapterFor` → null); no Business token. YouTube poll consumes quota (50 u/reply) | B4 | yes (IG/FB/YT) | `community-ingest.test.ts`, `community-handlers.test.ts`, acceptance (210 comments) | acceptance.json | CONTRACT_VERIFIED | Real comment read per platform (T14) |
| COM-02 | Product questions / purchase interest / price / delivery classification | §13, §8.3 | `engines/community/{classifier,lexicon,lang}.ts` | 15-class multilingual classifier with actions | Hidden set 0.959 is a CONTAMINATED upper bound (same author, `blind-caveat.md`); dev set first run 0.77, 0.986 only after tuning on it → no clean out-of-sample number | none | yes | `community-eval.test.ts` | `evidence/runs/2026-11-29-community/` | LOCAL_VERIFIED | — |
| COM-03 | Criticism / complaints handling (no deletion of legitimate criticism) | §13 | `meta/comments.ts` (intent → action) | Criticism never hidden; `criticism_review` escalation or generic acknowledgement without digits | No moderation policy engine with audit of hides/deletes | B4 | yes | `community-respond.test.ts`, acceptance | acceptance.json | SIMULATION_VERIFIED | — |
| COM-04 | Escalation (refunds, legal, payment, safety, sensitive data) | §13 | `meta/comments.ts` | Escalation classes (complaint, medical/legal, refund, safety) → escalations table + human task | No operator surface to work escalations (only DB rows / human_task) | buildable | yes (to queue) | acceptance | acceptance.json | SIMULATION_VERIFIED | — |
| COM-05 | Authorized, idempotent low-risk replies (brand tone + product truth) | §13 | `engines/community/{reply,respond,verifier,send,templates,facts}.ts` | Template/LLM replies verified against DB facts (prices, links, names), injection-resistant (obedient fake model never leaked), outbox send with readback, idempotent | G7: 4th identical-fact reply within the window HELD; cross-language held; LLM path needs the key | B4 | yes | `community-respond.test.ts`, acceptance | acceptance.json | SIMULATION_VERIFIED | Real reply on own Page (T14) |
| COM-06 | Comments → creative hypotheses / FAQ / landing improvements | §13 | `research-analysis.ts` analyzeBrandComments → insights | `community_learn` → `conversion_signals` (matched orders to brand links) + insights | Not from OWN comments (no sync) | B4 | yes | acceptance | acceptance.json | SIMULATION_VERIFIED | — |

### A9. Commercial intelligence (§14, EXT-003, D3 §6, T15/T26, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| COMM-01 | Verified paid orders (webhook HMAC per store, raw body, inbox) | §14.1 | `apps/api/webhooks.ts`, `integrations/shopify/webhook.ts`, `orders.ts`, 0011/0022 | Per-store secret, unknown shop refused, cross-shop signature rejected | Public ingress (tunnel/host) is a user decision. PRE_LIVE_READY: highest level reachable without credentials; no open critical/high on this path (independent of operator/Guardian separation); residuals listed | B5 | yes once ingress exists | `shopify-orders.test.ts` (7), `webhook-ingress.test.ts` (13, Fastify) | test run 11-29 | PRE_LIVE_READY | Real store webhook delivery |
| COMM-02 | Partial / full refunds | §14.1 | `orders.ts`, `ledger.ts`, `costs.ts` | Partial then full; tax on refunded part; COGS kept | — | B5 | yes | `shopify-orders.test.ts`, `commerce-intelligence.test.ts` | test run 11-29 | PRE_LIVE_READY | Real refund reconciliation |
| COMM-03 | Cancellations | §14.1 | `orders.ts` | Recorded, excluded from paid | — | B5 | yes | `shopify-orders.test.ts` | test run 11-29 | PRE_LIVE_READY | — |
| COMM-04 | Duplicate / out-of-order webhooks | §14.1 | inbox + monotonic state | Duplicate never re-applied; older state ignored | — | none | yes | `shopify-orders.test.ts`, `inbox.test.ts` | test run 11-29 | PRE_LIVE_READY | — |
| COMM-05 | Multi-store | §14.1 | store registry (0011/0022) | Separate store rows, per-store secrets | — | B5 | yes | `commerce-intelligence.test.ts` | test run 11-29 | PRE_LIVE_READY | — |
| COMM-06 | FX with provenance | §14.1 | `fx.ts` | Rate valid at the instant, stale → UNKNOWN, per-currency exponent | No automated rate source (manual `recordRate`) | buildable (free ECB feed) | partial | `commerce-intelligence.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| COMM-07 | COGS (windowed unit cost) | §14.2 | `costs.ts` CogsBook | History not rewritten | Source of COGS = operator declaration | B3/B5 | partial | `commerce-intelligence.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| COMM-08 | Shipping / payment / platform fees / return cost / chargeback | §14.2 | `costs.ts` ORDER_COST_KINDS, `order-extras.ts` | Missing ⇒ UNKNOWN with reason | Fee data presence from real Shopify unverified | B5 | partial | `commerce-intelligence.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real transaction fees |
| COMM-09 | Production expenses (settled budget spend → brand) | §14.2 | `costs.ts` syncProductionExpenses | Settled reservations only; tenant-wide unallocated | — | none | yes | `commerce-intelligence.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| COMM-10 | Contribution margin | §14.2 | `ledger.ts` contribution, `costs.ts` orderMargin | Formula with UNKNOWN propagation | — | none | yes | `commerce-intelligence.test.ts`, property tests | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| COMM-11 | Operating profit (fixed costs) | §14.2, EXT-003 | `kpi.ts` | Null when unknown; explicit zero declaration flagged | — | none | yes | `commerce-intelligence.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| COMM-12 | Attribution with uncertainty classes | §14.2 | `attribution.ts` | DIRECT_VERIFIED / ASSISTED / AMBIGUOUS / UNATTRIBUTED, supersede, no double credit | No incrementality / holdout estimate | B5 | yes | `commerce-intelligence.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real UTM/code orders |
| COMM-13 | Demand intelligence | §14.2, LD | comment demand summary, research signals | Demand signals from comments | No search-demand (Google Trends Actor) or store-demand model | B1 | partial | `research-ops.test.ts` | — | IMPLEMENTED | — |
| COMM-14 | Store conversion (sessions → checkout → paid) | §14.2, EXT-003 | `kpi.ts` (sessions if provided) | UNKNOWN without session data | No Shopify analytics / session ingestion | B5 | no | `commerce-intelligence.test.ts` | 11-28 run (not re-run 11-29) | IMPLEMENTED | Real sessions source |
| COMM-15 | Daily / weekly / monthly (local dates, DST days) and 1d/7d/30d KPIs | EXT-003 | `kpi.ts` | 23/25 h days, ISO weeks, milestone 100 orders/day | — | none | yes (`kpi_snapshot` daily) | `commerce-intelligence.test.ts`, `creative-commerce.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| COMM-16 | Shopify Admin GraphQL reconciliation / backfill | §14.1 | `admin-client.ts`, `admin-sync.ts` | Paginated backfill through the inbox, mismatches recorded | Scheduled `commerce_reconcile` now exists (runtime); field coverage of fees UNVERIFIED. PRE_LIVE_READY: highest level reachable without credentials; no open critical/high on this path (independent of operator/Guardian separation); residuals listed Residual: an Admin auth failure opens a `human_task` that has no production consumer (H-NEW-2) — fails closed, alerting only via DB/health | B5 | yes | `shopify-admin.test.ts`, acceptance | acceptance.json | PRE_LIVE_READY | Reconcile against real store totals |
| COMM-17 | Fulfillment intelligence (HOLD_FULFILLMENT, lead time, capacity, landed cost) | §5.2 | preflight stock/fulfillment state hold | HOLD when not READY | No capacity/lead-time/throttle model | B3/B5 | partial | `publishing.test.ts` | 11-28 run (not re-run 11-29) | IMPLEMENTED | — |
| COMM-18 | Commercial decision logic (views/visits/checkout diagnosis, no autonomous scale) | §14.2 | none | — | No diagnosis/recommendation engine | buildable | no | none | — | DESIGNED | — |

### A10. Continuous learning + capability discovery (§15, EXT-002 §9, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| LRN-01 | Discovery of tools / APIs / MCPs / models | §15, LD | Apify `actor-discovery.ts`; Higgsfield model table | Actors only | No API/MCP/GitHub/model discovery pipeline | buildable | no | `research-actors.test.ts` | — | IMPLEMENTED | — |
| LRN-02 | Controlled experiments | §15 | `experiments.ts`, 0024 | Randomized stratified, frozen design, power-checked analysis | M2 open | none | yes | `experiments*.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| LRN-03 | Rejecting unsupported conclusions | §15 | `lesson_guard` (0024), prompt-lab rules | Lessons only from concluded experiments with a decision; insufficient data stays a hypothesis | Lesson cross-brand FK oracle (L8) | none | yes | `experiments.test.ts`, e2e G | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| LRN-04 | Versioning (prompts, plans, lessons, policies) | §15 | prompt_versions (immutable), plan `version`, lesson supersede, policy_versions | Immutable versions | C1 residual still present: prompt/policy version writes and actor registries insert/update remain `tenant_session()`-gated (0023:228-231) | none | yes | `creative-commerce.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| LRN-05 | Rollback (canary → rollback, lesson expiry) | §15 | `prompt-lab.ts` retireOrRollback, `experiments.ts` monitorAndRollback | Adverse result → rollback | No real canary | B2/B4 | partial | `creative-commerce.test.ts`, `experiments.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| LRN-06 | Closed loop: next task auto-queued from results | §15, §17 | `engines/planning/next-cycle.ts`, `apps/worker/planner.ts` | Runtime planner reads snapshots/insights/experiments/lessons and enqueues the next briefs with DB-cited rationale | Approval of the drafted brief still needs operator/Guardian | buildable | yes | `planner-platform-rotation.test.ts`, `planner-stale-drafts.test.ts`, acceptance group `learning_next_cycle_plan_db_evidence` | acceptance.json | SIMULATION_VERIFIED | — |
| LRN-07 | Evolution pipeline for tools (sandbox → held-out → canary → promote/rollback, capability_experiments) | §15 | actor evaluation only | Actor adopt/reject | No generic capability_experiments table/pipeline | buildable | no | — | — | DESIGNED | — |
| LRN-08 | Independence from Claude Code (supervised runner, all stages as handlers, no manual prompting) | §2.1, §15, LD | `apps/worker/launch/{main,registry,health,launchagent}.ts`, `runner.ts` | `buildRuntime()` registers every handler + schedule; graceful drain; health file; LaunchAgent generator | Not installed (OPS-LA). Longest run 12 min (soak). External principals (reviewer, approver, operator, Guardian readbacks) have no production tooling, so an unattended cycle cannot complete. No Mac-off worker | OPS-LA, B-items | partial | `runtime-*.test.ts`, soak | soak.json | SIMULATION_VERIFIED | Multi-day unattended run |
| LRN-09 | n8n workflows WF01–WF13 | §3.3 | `workflows/n8n/*`, `scripts/gen-n8n-workflows.ts` | Generated JSON | Target REST routes still absent (IMPLEMENTED set = `/v1/brands` only); n8n not installed (ADR-012) | none | no | `n8n-workflows.test.ts` (shape) | — | DESIGNED | — |

### A11. Multi-brand operation (D3 §7, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| MB-01 | 5-brand end-to-end cycle | D3 §7 | `tests/e2e/five-brand-cycle.test.ts` + fixtures | Five brands through the production `buildRuntime()` + Runner (OAuth, Guardian, community, adversity); 21/22 groups green | Gate red: TikTok 0/5 verified; G3 gate entry stale text. Simulated principals in the test body; capability rows operator-seeded. Acceptance doc: `five-brand-cycle.test.ts` failed 2 tests once in a batched run and passed alone (not investigated) | B1–B5 | partial | `autonomous-acceptance.test.ts`, `five-brand-cycle.test.ts` | `evidence/runs/2026-11-29-acceptance/` | SIMULATION_VERIFIED | Single-brand live cycle, then five |
| MB-02 | Capacity 1 / 10 / 20 brands | LD | `scripts/capacity-sim.ts` | 194/331/249 jobs/s local orchestration | Not provider capacity; `generation_tick` serial LIMIT 200 unmeasured | none | n/a | `capacity-sim.test.ts` | e2e capacity JSON | SIMULATION_VERIFIED | — |
| MB-03 | Brand isolation (RLS, FKs, storage, MCP) | T04 | RLS everywhere, composite FKs, MCP tenant scope | Cross-brand/tenant negatives pass | G8 closed at ingest (0032 definer lookup); H8 closed; `post_snapshots` brand column gap (e2e gap 7) not re-checked; acceptance: 65 brand tables read per brand, 0 foreign rows | none | yes | + `community-ingest.test.ts`, `runner-five-brands.test.ts`, acceptance isolation group | test run 11-29 | LOCAL_VERIFIED | — |
| MB-04 | Differentiation between brands | LD | critic cross-brand similarity, `brief_draft` "avoid" list | 3-gram similarity gate | Lexical only | none | yes | e2e A2, critic eval | e2e | SIMULATION_VERIFIED | — |
| MB-05 | Scheduling fairness | LD | `runner.ts` round-robin, per-brand in-flight | Others served despite a 400-job backlog | p95 spread ~42 s for brands behind renders | none | yes | `runner-five-brands.test.ts`, e2e A5 | e2e | SIMULATION_VERIFIED | — |
| MB-06 | Shared resources (one tenant tick, render CPU, PG pool) | LD | `handlers.ts` generation_tick | Tenant tick; G9 bounded `production_tick` cursor (≤12/brand, ≤48/tick, round robin); heavy kinds 1 at a time, paused by storage/diagnosis | Bound shown by test; "red without fix" not demonstrated | none | yes | `production-tick-bounded.test.ts`, soak | soak.json | SIMULATION_VERIFIED | — |
| MB-07 | Budget allocation across brands | §4.2 | hierarchical ledger | Per-brand limits enforced | No allocation policy (60/25/15 etc.) | none | partial | `budget.test.ts`, e2e A3 | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| MB-08 | Quotas per brand / account | LD | per-brand in-flight, per-account caps in preflight | Enforced locally | — | none | yes | `publishing.test.ts`, `runner-five-brands.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| MB-09 | Recovery under multi-brand load | LD | runner lease recovery | Abandoned-lease recovery; one brand stop | — | none | yes | `runner-five-brands.test.ts`, e2e R1/R2 | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| MB-10 | Per-account adapter routing (N accounts per provider) | LD | `apps/worker/publish-routing.ts` (`AccountRouter`) | Adapter per account (factory keyed provider/platform, token per account) | — | buildable | yes | `runtime-routing.test.ts`, acceptance (20 identities) | acceptance.json | SIMULATION_VERIFIED | — |

### A12. Validation types (§18.3, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| VAL-01 | Unit tests | §16.3 | `tests/unit` | 17 files (incl. 8 mutation-oriented) | — | none | n/a | `tests/unit/*` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| VAL-02 | Integration tests (real PG) | §16.3 | `tests/integration` | 57 files | This audit re-ran 33 of them (see header) | none | n/a | `tests/integration/*` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| VAL-03 | Contract tests | §16.3 | fakes in `tests/fixtures/fake-*.ts`, `tests/fakes/*` | IG/YT/TT/HF/Apify/Graph/Shopify | Basis is the summarised dated doc (see header) | none | n/a | adapter suites | 11-28 run (not re-run 11-29) | CONTRACT_VERIFIED | Captured real fixtures with consent |
| VAL-04 | End-to-end tests | §18.3 | `tests/e2e/*` | 5 files (incl. autonomous-acceptance, soak) | Fake providers only; acceptance doc reports one intermittent `five-brand-cycle` failure in a batched run (2 tests, passed alone; not investigated) | B1–B5 | n/a | `tests/e2e/*` | e2e evidence | SIMULATION_VERIFIED | — |
| VAL-05 | Property tests | §18.3 | fast-check in 5 files | DST, money, coverage, budget, gate composition | — | none | n/a | `tests/property/*` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| VAL-06 | Mutation testing | §18.3 | `stryker.conf.json`, `vitest.mutation.config.ts`, `tests/unit/*-mutation.test.ts` | Stryker with runner-name-pattern fix; 90–100 % on covered code of 9 pure modules (url-guard, redact, approval, evidence-attest, canonical-json, experiments.analyze, schedule, geo, coverage); found canonical-json `__proto__` bug | DB-bound code (preflight, delivery, ledger, community verifier, router, oauth-service) not mutated; config is a workaround plugin | buildable | n/a | Stryker logs | `evidence/runs/2026-11-29-mutation/report.md` | LOCAL_VERIFIED | — |
| VAL-07 | Concurrency tests | T17 | budget, tasks, publishing scope lock, two runners | Real PG transactions | — | none | n/a | `budget.test.ts`, `tasks.test.ts`, `publishing.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| VAL-08 | Security tests | T17 | `tests/security/*` (10 files) | RLS, roles, pg auth, SSRF, webhooks, signers | Regression tests now exist for H1 (forged auto approval), H2 (fact steps), H3 (forged owner/policy), H7 (symlink), H8 (scope refusal), C1 residual (0027), G8. Not covered: H4 chain forgery beyond legal edges, H5 allowlist | none | n/a | `tests/security/*`; this audit re-ran 3 of 11 files (guardian-signer, review-closure, role-isolation) + publishing/runner regressions | test run 11-29 | LOCAL_VERIFIED | — |
| VAL-09 | Fault injection | §18.3 | fake providers (429, lost response, 5xx, crash worker) | Injected faults | — | none | n/a | `generation.test.ts`, `research-ops.test.ts`, e2e | 11-28 run (not re-run 11-29) | SIMULATION_VERIFIED | — |
| VAL-10 | Recovery / restore drills | T19 | `scripts/backup-restore-drill.ts`, `encrypted-backup.ts` | Snapshot-consistent restore, encrypted backup verify | WAL/PITR none; off-device copy none; M7 (no AAD/rollback binding, key in login keychain) | OPS-KC + off-device destination | partial | `encrypted-backup.test.ts`, crash tests | `evidence/runs/2026-11-28-*` | LOCAL_VERIFIED | — |
| VAL-11 | Soak tests | LD | `tests/e2e/soak.test.ts` | 12-min soak through `buildRuntime()`: 1 208 publications, 0 errors/stuck/duplicates, heap +4 MB | 12 minutes is not prolonged operation; community and OAuth handlers excluded; synthetic release load | buildable | n/a | soak | `evidence/runs/2026-11-29-acceptance/20261129035657-soak.json` | SIMULATION_VERIFIED | — |
| VAL-12 | Creative quality evaluation | T05 | critic hidden set | 65 cases, blind + post-hoc | Fresh blind v3 executed: S 0.529 < floor 0.70 (fails); judge unmeasured | none | n/a | `creative-critic-eval.test.ts` | `evidence/runs/2026-11-29-creative-critic-v3/` | LOCAL_VERIFIED | — |
| VAL-13 | Commercial decision simulations | §18.3 | KPI/margin tests; no decision engine | Synthetic commerce scenarios | No 8×3×3×… corpus over a decision engine (COMM-18 absent) | buildable | n/a | `commerce-intelligence.test.ts` | — | DESIGNED | — |
| VAL-14 | Hidden / held-out eval cases | §17.1 | critic set, comment set C | Creative v3 blind (fails floor); community hidden set (contaminated upper bound) | No clean, independently authored hidden set passes its floor | none | n/a | `creative-critic-eval.test.ts`, `research-ops.test.ts` | evidence | LOCAL_VERIFIED | — |
| VAL-15 | Regression register §18.2 carried forward | §18.2 | `publishing.test.ts`, property tests | ZZ country, non-sha id, `"false"` label, unknown route, infinite expiry, bytes vs id, wrong provider, negative refund, fractional timeline | Duplicate-peer dedupe and geo bucket covered in baseline/geo tests, not mapped 1:1 | none | n/a | as listed; `publishing.test.ts` re-run 11-29 | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |

### A13. Privileged credential isolation + independent signing (§4.3, D3 §1, C1/C1b, LD)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| SEC-01 | Operator acts bound to a separate DB principal (C1) | review C1 | 0025 `operator_session()`, `scripts/create-operator-role.ts` | Human brief approvals, assisted confirmations, disclosure validation need `oge_operator` | (a) Still OPEN: `daten/secure/` absent (checked 11-29), so `pg/oge_operator`, `pg/oge_guardian`, `guardian/decision-signer` sit in the login keychain. (b) PARTLY FIXED: paid-Actor approval → operator (0027); actor registries insert/update (0023:228-231) and prompt/policy version writes still `tenant_session()`-gated. (c) NEW residual: the worker process itself constructs an `oge_operator` pool (`launch/main.ts`, for `account_discovery`/`resumePendingConsents`, documented in the ADR-021 addendum; this audit rates it high) — even after OPS-KC the LLM-handling worker can unlock operator credentials | OPS-KC | n/a | `creative-commerce.test.ts`, `onboarding.test.ts`, `brief-autonomy.test.ts` (positive paths via operatorPool) | 11-28 run (not re-run 11-29); keychain item listing (no values read) | BLOCKED | — |
| SEC-02 | Admin keychain for privileged secrets (C1b) | D3 §1 | `infrastructure/security/keychain.ts` PRIVILEGED, `scripts/admin-keychain-migrate.ts` | Isolation proven on a throwaway keychain | Unchanged: not provisioned (checked 11-29) | OPS-KC | no | `role-isolation.test.ts` | `evidence/runs/2026-11-28-c1b/isolation-check.json` | BLOCKED | — |
| SEC-03 | Independent Ed25519 release approvals (approver key never in production) | §4.1, 0020 | `guardian/permissions/approval.ts` | Registry-verified, purpose-separated, no self-approval | L1 key-type check; L2 no approver registration/signing tooling | OPS-KC | n/a | `evidence-signers.test.ts`, `publishing.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| SEC-04 | Independent Ed25519 evidence attestations (QA / rights) | 0016/0017 | `evidence-attest.ts`, `scripts/register-reviewer.ts` | `oge_app` cannot write signers; preflight verifies | Owner/policy kinds now covered (Guardian `guardian_fact` purpose). M5 (record binding/revocation) open; no reviewer registered in production; no production reviewer tool | OPS-KC | n/a | `evidence-signers.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| SEC-05 | Brief decision signing outside production (H1) | review H1 | `guardian/signer/{service,decision,socket}.ts`, 0031, `scripts/guardian-signerd.ts`, ADR-022 | Guardian Ed25519 typed decisions, own role `oge_guardian`, re-evaluates policy from DB, socket with strict schema; HMAC retired | Nominal until OPS-KC (same-uid readable key); daemon not supervised (no LaunchAgent) and has no provider readbacks | OPS-KC | n/a | `guardian-signer.test.ts`, `brief-autonomy.test.ts` | test run 11-29 | LOCAL_VERIFIED | — |
| SEC-06 | PG auth hardening (SCRAM, no trust, socket 0700) | C1 (orig.) | `scripts/pg-auth-harden.ts` | Live auth tests | — | none | n/a | `pg-auth.test.ts` (7) | `evidence/runs/2026-11-28-c1-auth/` | LOCAL_VERIFIED | — |
| SEC-07 | Secrets never in logs/DB/URLs; SSRF guard | §4.3 | `redact.ts`, `url-guard.ts` | Redaction, name allowlist, safeJoin | L5: no post-resolution IP check (DNS rebinding); downloads buffered before size cap | none | n/a | `url-redact.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| SEC-08 | Encrypted backups | §4.3 | `encrypted-backup.ts`, `scripts/backup-encrypted.ts` | AES-256-GCM streaming, verify-after-write, privileged connection injected by operator script | M7: key in the login keychain (not PRIVILEGED), no AAD/manifest binding, partial dump left on failure, db name unvalidated | OPS-KC, off-device target | no (not scheduled) | `encrypted-backup.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Off-device restore with measured RPO/RTO |
| SEC-09 | Per-provider webhook verification | §3.2 | Shopify, Meta, Higgsfield webhook modules | Raw-body HMAC, replay, account binding | TikTok/YouTube none (not needed yet) | B4/B5 | n/a | `shopify-orders.test.ts`, `meta-webhook.test.ts`, `webhook-ingress.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real signed deliveries |

### A14. Platform, app, API and other spec items (§2, §3, §4, §16, §17)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| PLT-01 | Durable task engine (lease, fencing, states) | §3.2 | `engines/orchestrator/tasks.ts` | SKIP LOCKED claim, fencing, WAIT_* states | M6 | none | yes | `tasks.test.ts` (16) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PLT-02 | Guardian autonomy classes A0–A4 | §4.1 | `guardian/policies/autonomy.ts` | Classification + automaticAllowed | — | none | yes | publishing/tasks tests | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PLT-03 | REST v1 (17 routes) | §16.2 | `apps/api/server.ts` | 4/17 v1 routes + 5 OAuth routes (`/v1/oauth/*`) + separate loopback callback listener | 13 spec routes still absent; no route for quarantine resolution, escalations, approvals | buildable | n/a | `api.test.ts` (16) | 11-28 run (not re-run 11-29) | IMPLEMENTED | — |
| PLT-04 | MCP server wrapping the same services | §16.2, T18 | `apps/mcp/server.ts` | 5 tools: status, brands, kpis, experiments, emergency stop (no privileged acts) | No brand.create/research/video/publish tools; stdio only | none | n/a | `mcp.test.ts` (3) | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | External scoped caller |
| PLT-05 | Mission Control Mac app | §16.1 | `ops/dashboard/index.html` (dev progress tracker only) | — | No app | buildable | n/a | none | — | DESIGNED | — |
| PLT-06 | Storage Guardian (SSD temp dirs, capacity, no silent fallback) | EXT-002 §1 | `infrastructure/storage/guardian.ts` | Per-run dirs, cleanup, preflight, health handler | — | none | yes | `storage-guardian.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PLT-07 | CAS media store (SHA-256, fsync, symlink refusal) | §2.1 | `infrastructure/storage/cas.ts` | Put/verify/repair | No tenant-scoped signed URLs; no CAS backup | none | yes | `cas-repair.test.ts` | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | — |
| PLT-08 | Data deletion lifecycle / re-import suppression | §4.3 | none | — | Not built | buildable | n/a | none | — | DESIGNED | — |
| PLT-09 | Category rule engine (claims / age limits per category) | §1, §5.1 | none | — | Not built | buildable | n/a | none | — | DESIGNED | — |
| PLT-10 | Docker Compose / n8n runtime | §2.1 | none (ADR-012 deferral) | — | — | ADR | n/a | none | — | DESIGNED | — |
| PLT-11 | Mac-off cloud worker | §4.3, §12.3 | none | — | Not built | user decision | n/a | none | — | DESIGNED | — |
| PLT-12 | Global geo analytics with denominators (known/unknown bounds) | §6, T13 | `global-market/geo.ts`, `facebook-insights.ts` | Share bounds; FB country breakdown | Readers now exist for IG/YT/TT (UNVERIFIED metric names) and `analytics_collect` calls them; geography breakdown only for FB | B4 | partial | `facebook-insights.test.ts` (6), property tests | 11-28 run (not re-run 11-29) | LOCAL_VERIFIED | Real geography split |
| PLT-13 | Facebook geographic targeting semantics (`feed_targeting`) | EXT-001 §4 | research doc only | — | Not measured | B4 | n/a | none | `docs/research/facebook-graph-api.md` | BLOCKED | Paired-post measurement |
| PLT-14 | Owned analytics adapters (IG Insights, YouTube Analytics, TikTok) | §11.3, §14.2 | `engines/analytics/{instagram,youtube,tiktok,facebook}-insights.ts`, `analytics-handlers.ts` | Readers for all four platforms; fixed-age `analytics_collect` with null ≠ 0 and missed-window records | IG/YT/TT readers self-declared DESIGNED/UNVERIFIED (no contract section); acceptance used test-authored fakes; YouTube Analytics API not used (only `videos.list statistics`) | B4 | yes | acceptance group `analytics_fixed_age_snapshots` | acceptance.json | IMPLEMENTED | — |
| PLT-15 | Disk-exhaustion root-cause diagnosis | D3 §1 | docs | Non-destructive diagnosis documented | — | none | n/a | — | devlog | LOCAL_VERIFIED | — |

### A15. Account automation + full OAuth lifecycle (LD-29)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| OAU-01 | Signed single-use expiring state + PKCE + dedicated loopback callback listener | LD-29, ADR-021 | `integrations/oauth/state.ts`, `apps/api/oauth-routes.ts`, 0028 | HMAC state binding tenant/brand/platform/run/nonce, atomic consume before provider call, PKCE S256 where supported, no-store/no-referrer, code never logged | Meta/IG rely on state only (no PKCE documented); login-CSRF binding deferred | none | yes | `oauth-flow.test.ts` | test run 11-29 | SIMULATION_VERIFIED | Consent per provider with replayed state refused |
| OAU-02 | Token exchange + Keychain-only versioned token refs | LD-29, §4.3 | `oauth-service.ts`, `secret-store.ts` | DB stores `keychain:oge/...` refs only; versions never overwritten | Superseded refs never purged (by design) | B4 | yes | `oauth-flow.test.ts` | test run 11-29 | SIMULATION_VERIFIED | Real exchange; token never in DB/logs |
| OAU-03 | Subject binding + granted-scope readback | LD-29 | `oauth-service.ts` handleCallback/completeOwnership | Identity from provider readback only; reauth must return registered subject; scope shortfall never confirmed | Scope names for insights/messages UNVERIFIED | B4 | yes | `oauth-flow.test.ts`, acceptance | test run 11-29 | SIMULATION_VERIFIED | Least-scope consent; shortfall → WAIT_USER |
| OAU-04 | Single-flight refresh + rotation (scheduled) | LD-29 | `refreshConnection`, `oauth_refresh_due` (30 min) | Advisory single-flight, rotation stored as new version, loss → RECONNECT | Google Testing-mode 7-day refresh expiry; IG refresh needs token ≥24 h old | B4 | yes | `oauth-refresh.test.ts` | test run 11-29 | SIMULATION_VERIFIED | Forced expiry → refresh → new ref |
| OAU-05 | Revoke / reauthorization / RECONNECT epoch | LD-29 | `revokeConnection`, lifecycle | Revoke, epoch bump, reauth resumes publishing exactly once | Provider-side revoke OFF for Meta (whole-app grant); no deauth webhook | B4 | yes | `oauth-flow.test.ts`, acceptance reauth round | acceptance.json | SIMULATION_VERIFIED | Revoke in provider UI → RECONNECT within one cycle |
| OAU-06 | Account discovery after consent | LD-29 | `rediscover`, `account_discovery`, `selectAccount` | `/me/accounts`, `channels?mine`, user info; selection re-read from provider | Linked IG business account listed, not auto-registered | B4 | yes | `account-manager.test.ts`, acceptance (4 connections/5 accounts per brand) | acceptance.json | SIMULATION_VERIFIED | Discovery lists exactly the brand-owned assets |
| OAU-07 | Consent confirmation authority via operator pool (ADR-021) | ADR-021 | `oauth-service.ts:262`, `launch/main.ts` | One statement under `oge_operator` after state+exchange+readback; `operator_unavailable` retries | Worker process constructs the operator pool (SEC-01c); nominal until OPS-KC | OPS-KC | yes | `oauth-flow.test.ts` | test run 11-29 | LOCAL_VERIFIED | — |
| OAU-08 | Eligibility-gated Facebook Page creation via API | LD-29, research §0.1 | `page-create.ts` | Refuses unless the app is marked allowlisted; otherwise assisted | Only allowlisted apps / test users can create Pages | B4 + Meta allowlist | no | `account-manager.test.ts` | test run 11-29 | BLOCKED | Only if Meta allowlists the app |
| OAU-09 | Username/handle availability | LD-29, research §6 | `usernames.ts` | Candidate suggestions; human checks in platform UI | No official availability API on any platform | none | no | `account-manager.test.ts` | test run 11-29 | IMPLEMENTED | — |
| OAU-10 | TikTok API for Business OAuth (`/tt_user/oauth2/token`) | LD-29, research §7 | none | — | Not built; required for Business publish + community | buildable vs fake; live B4 | no | none | — | DESIGNED | Business consent → token drives publish/comment APIs |
| OAU-11 | OAuth app credentials + exact redirect URI registration | checklist §6 | Keychain refs `oauth/<p>/client-id|secret` | Read at use; absent → not configured | No values exist | B4 | no | — | checklist | BLOCKED | Four apps registered with `http://127.0.0.1:55471/oauth/callback/<p>` |

### A16. Autonomous Community & Conversion Engine (LD-29)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| CCE-01 | Webhook + poll ingestion with dedup and account/post routing checks | LD-29 | `engines/community/{ingest,poll}.ts`, 0029, 0032 | Inbox dedup, misrouted account → QUARANTINED, post of another account → QUARANTINED (G8) | Unknown (non-OGE) posts stay answerable | B4 | yes | `community-ingest.test.ts`, acceptance | test run 11-29 | SIMULATION_VERIFIED | Real webhook + poll overlap → one event |
| CCE-02 | Fact-verified, injection-resistant replies | LD-29 | `verifier.ts`, `reply.ts`, `facts.ts`, `text.ts` | Prices/links/names must equal DB facts; model output never trusted (102 obedient-model calls, 0 leaks); F3/F4 fixes | LLM path unmeasured live (key empty); G7 human workload | Anthropic key | yes | `community-respond.test.ts`, acceptance prompt-injection group | acceptance.json | SIMULATION_VERIFIED | Reply on own post; price equals store |
| CCE-03 | Private-reply windows / regions / platform rules | LD-29, research §5 | `platform-rules.ts` | IG/FB 1 msg ≤7 d; TikTok 48 h, US/VN/ID/TH; DMs off in EEA/CH/UK | Message-tag list UNVERIFIED; links-in-replies rules UNVERIFIED | B4 | yes | `community-respond.test.ts` | test run 11-29 | LOCAL_VERIFIED | One private reply inside window; outside refused |
| CCE-04 | Outbox send with lock-ordered claim, readback, lost-response handling | LD-29 | `send.ts` (a739f15) | decision → outbox → policy lock order; 8×5 stress test; lost response → 1 reply | — | B4 | yes | `community-respond.test.ts` (stress) | test run 11-29 | LOCAL_VERIFIED | Ambiguous reply reconciled by readback |
| CCE-05 | Post → product resolution from own manifest (G6) | LD-29 | `facts.ts` productOfOwnPost | Digest-verified manifest product; ambiguous never guessed | Organic posts still need operator mapping | none | yes | `community-post-product.test.ts` (3/4 red without fix) | test run 11-29 | LOCAL_VERIFIED | — |
| CCE-06 | TikTok community via Business API / Social MCP | LD-29, research §4a/4c | `integrations/tiktok/community-business.ts` | Adapter contract-tested against fake | Not wired in production; no Business token; Social MCP not integrated | B4 + OAU-10 | no | `community-respond.test.ts` | test run 11-29 | IMPLEMENTED | Read/reply on an owned TikTok video |
| CCE-07 | Escalation queue + operator handling | LD-29, §13 | escalations, human_task | Rows + tasks created | No consumer/UI/notification | buildable | partial | acceptance | acceptance.json | IMPLEMENTED | — |

### A17. Official community/account API research (LD-29)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| RSH-01 | Official API research Meta/IG/YouTube/TikTok (Business, Accounts, Messaging, Social MCP), dated + sourced | LD-29 | `docs/research/community-accounts-apis-2026-11-29.md` | Capability table, OAuth table, automation rules, UNVERIFIED list | Not re-fetched by this audit (no network); TikTok pages read as rendered text; several items UNVERIFIED | none | n/a | — | research doc | IMPLEMENTED | Re-check UNVERIFIED items at app review |
| RSH-02 | TikTok Social MCP integration decision | LD-29, research §4c | none | Evaluated: comments/insights usable, publishing not via MCP | No adapter; commercial terms UNVERIFIED | B4 | no | none | research doc | DESIGNED | — |

### A18. Product Link & Conversion Router (LD-29)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| PLR-01 | Brand-isolated link routing (exact registered host, DB guard) | LD-29 | `engines/conversion/router.ts`, 0029 | Host registered to one brand globally, exact match, DB re-check; nothing copied from comments | — | B5 (real store hosts) | yes | `conversion-router.test.ts`, acceptance (every URL = brand host) | test run 11-29 | LOCAL_VERIFIED | Link opens the correct live product page |
| PLR-02 | Market/language/currency/availability resolution + attribution params | LD-29 | `router.ts`, `methods.ts` | Sold-out product never linked; currency per market | Real catalog sync absent (B3/B5) | B3, B5 | yes | `conversion-router.test.ts` | test run 11-29 | LOCAL_VERIFIED | — |
| PLR-03 | Discount codes only when real and verified | LD-29 | `router.ts` | No code unless an active verified code row exists; fake codes from comments ignored | No Shopify discount sync | B5 | yes | `conversion-router.test.ts`, acceptance fake-discount group | test run 11-29 | LOCAL_VERIFIED | — |
| PLR-04 | Anti-spam: per-user cooldown, per-account caps, idempotent per event/product | LD-29 | `router.ts` | Cooldown + hourly/daily caps; stable retry link | Cap values not tuned on real data | none | yes | `conversion-router.test.ts`, acceptance | test run 11-29 | LOCAL_VERIFIED | — |
| PLR-05 | Destination health check | LD-29 | `router.ts` hook | FAIL destination → no link | No production checker implementation/schedule | buildable | no | `conversion-router.test.ts` | test run 11-29 | IMPLEMENTED | Broken store URL detected |
| PLR-06 | Link → order conversion attribution | LD-29 | `community/learn.ts`, `attribution.ts` | Orders with link tokens → `conversion_signals`, only own brand | Live UTM/token survival through checkout unknown | B4, B5 | yes | acceptance KPIs group | acceptance.json | SIMULATION_VERIFIED | Real order carries the token |

### A19. Persistent runtime wiring (LD-29)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| RT-01 | All handlers + schedules registered by one composition root | LD-29 | `launch/registry.ts`, `main.ts` | Missing deps → not registered + listed; external kinds refused as Runner handlers | Generation adapter, disclosure verifier, assets, YouTube env not configured in main | none | yes | `runtime-services.test.ts` | test run 11-29 | SIMULATION_VERIFIED | — |
| RT-02 | Diagnosis + per-provider circuit breaker + atomic per-job claim | LD-29 | `diagnosis.ts` (615f2ac) | Breaker opens per provider; DEAD_LETTER re-queue; advisory-lock claim (4→1 regression) | G5 | none | yes | `runtime-resilience.test.ts`, acceptance 5xx round | acceptance.json | SIMULATION_VERIFIED | — |
| RT-03 | Graceful drain, health file, crash recovery, process-group kill | LD-29, T19 | `main.ts`, `runner.ts`, crash-worker | Drain ≤55 s, lease recovery, whole process group killed (158 leaked workers found) | 158 orphaned tsx workers on the machine were not killed by that run | none | yes | `runtime-restart.test.ts` | test run 11-29 | LOCAL_VERIFIED | — |
| RT-04 | External principals in production (QA reviewer, release approver, operator tasks incl. quarantine/escalation) | LD-29 | `quarantine.ts`, `humanApproveBrief`, `EXTERNAL_KINDS` | Library functions with role enforcement | No CLI/API/MCP/UI consumes `qa_review_request`, `release_approval_request`, `human_task`; no approver script | buildable | no | tests only (fixtures) | — | IMPLEMENTED | — |
| RT-05 | Guardian signer daemon with provider readbacks, supervised | ADR-022 | `scripts/guardian-signerd.ts`, `guardian-deps.ts` | Socket daemon signs decisions | Daemon binds no provider deps ("bind here (B4)") → no ownership attestation in production; no LaunchAgent | buildable (wiring), OPS-KC | no | `guardian-signer.test.ts` (in-process + socket) | test run 11-29 | IMPLEMENTED | Attest one real account |
| RT-06 | release_prepare: stale epoch → new manifest revision | LD-29 | `production-handlers.ts` (afd5586) | New revision for undispatched release; dispatched never re-released | No dedicated regression test (commit says so) | none | yes | indirect (acceptance reauth round) | acceptance.json | IMPLEMENTED | — |

### A20. Audit closure, second signer, credential isolation (LD-29)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| AUD-01 | Second independent signer (Guardian) for auto decisions + facts | LD-29, ADR-022 | 0031, `guardian/signer/*` | No role membership with app/operator, no BYPASSRLS, Ed25519 per purpose | Same-uid key access until OPS-KC | OPS-KC | n/a | `guardian-signer.test.ts` (re-run) | test run 11-29 | LOCAL_VERIFIED | — |
| AUD-02 | Privileged credential isolation (admin keychain, separate daemons/users) | LD-29, C1b | `keychain.ts` PRIVILEGED, `admin-keychain-migrate.ts` | Migration script + isolation proof on throwaway keychain | Admin keychain absent; worker holds operator pool; Guardian not a separate OS user | OPS-KC (user, ~5 min) | no | `role-isolation.test.ts` | test run 11-29 | BLOCKED | `c1b-isolation-check` on the real admin keychain |
| AUD-03 | Acceptance findings G1–G10 closed with regression tests | LD-29 | see §C | G1, G2, G3, G4 (code), G6, G8, G9 fixed with tests; F1–F5 fixed | G5, G7, G10 open; F2 and G9 "red without fix" not demonstrated; G3 gate text stale | none | n/a | listed in §C | test run 11-29 | IMPLEMENTED | — |

### A21. Five-brand acceptance: adversity, mutation, hidden eval, prolonged runtime (LD-29)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ACPT-01 | Five brands × 4 platforms autonomous through production runtime | LD-29 | `tests/e2e/autonomous-acceptance.test.ts` | 21/22 groups green | Gate red: TikTok 0/5 (route OFF + no Business token) | B4 (TikTok) | partial | acceptance | acceptance.json | SIMULATION_VERIFIED | LV-MB-01 |
| ACPT-02 | Adversity (429, ambiguous write, kill, 5xx, stop, revoked token, reauth, unsupported label, injection, duplicates) | LD-29 | acceptance | All adversity groups PASS | Fakes only | none | yes | acceptance | acceptance.json | SIMULATION_VERIFIED | — |
| ACPT-03 | Mutation testing | LD-29 | Stryker | See VAL-06 | DB-bound safety code not mutated | none | n/a | Stryker | mutation report | LOCAL_VERIFIED | — |
| ACPT-04 | Hidden evaluation passes pre-registered floors | LD-29 | critic v3, community eval | Executed | Creative S 0.53 < 0.70; community hidden contaminated | Anthropic key for judge | n/a | `creative-critic-eval-v3.test.ts` (it.fails), `community-eval.test.ts` | v3 + community evidence | IMPLEMENTED | Judge measured on v3; new independent community set |
| ACPT-05 | Prolonged runtime test | LD-29 | soak | 12 min, 0 errors/duplicates, flat heap | Not prolonged (hours/days); community/OAuth not in soak | none (buildable: multi-hour soak) | yes | soak | soak.json | SIMULATION_VERIFIED | LV-LRN-08 72 h |

### A22. Consolidated onboarding checklist (LD-29)

| ID | Requirement | Spec ref | Implementation files | Implemented functionality | Remaining gaps | Dependencies / blockers | Autonomous? | Test coverage | Evidence | Status | Remaining live verification |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ONB-01 | One consolidated user checklist for every credential/approval | LD-29 | `docs/acceptance/onboarding-checklist.md` | C1b, Guardian, OAuth apps + redirect URIs, TikTok Accounts API form, FB Page eligibility, Shopify, music, LaunchAgent, B6 | Missing: TikTok Business app OAuth (only Login Kit keys listed), release-approver registration command (none exists), `OGE_YT_MADE_FOR_KIDS`/`OGE_YT_CATEGORY_ID`, TikTok verified media host, Guardian provider credentials, Anthropic budget account; header still dated 11-28 | user | n/a | — | checklist | IMPLEMENTED | — |

---

## B. Changed since 11-28

31 of the 199 earlier rows changed status. 41 rows are new (A15–A22). Generated from the data (`old → new`):

**Accounts**
- ACC-04, ACC-05, ACC-07, ACC-09: IMPLEMENTED → SIMULATION_VERIFIED
- ACC-08: DESIGNED → IMPLEMENTED
- ACC-10, ACC-12: DESIGNED → SIMULATION_VERIFIED
- ACC-14: LOCAL_VERIFIED → SIMULATION_VERIFIED

**Research**
- RES-01: CONTRACT_VERIFIED → PRE_LIVE_READY

**Creative**
- CRE-11: DESIGNED → IMPLEMENTED
- **CRE-14: LOCAL_VERIFIED → IMPLEMENTED (downgrade).** The fresh blind v3 measurement fails its pre-registered floor.

**Visual and editing**
- VIS-01: LOCAL_VERIFIED → SIMULATION_VERIFIED
- EDT-11: DESIGNED → SIMULATION_VERIFIED

**Publishing and community**
- PUB-14, PUB-16, PUB-24: IMPLEMENTED → SIMULATION_VERIFIED
- COM-06: IMPLEMENTED → SIMULATION_VERIFIED

**Commerce**
- COMM-01, COMM-02, COMM-03, COMM-04, COMM-05: LOCAL_VERIFIED → PRE_LIVE_READY
- COMM-16: CONTRACT_VERIFIED → PRE_LIVE_READY

**Learning and multi-brand**
- LRN-06: DESIGNED → SIMULATION_VERIFIED
- LRN-08: IMPLEMENTED → SIMULATION_VERIFIED
- MB-06: IMPLEMENTED → SIMULATION_VERIFIED
- MB-10: DESIGNED → SIMULATION_VERIFIED

**Validation, security, platform**
- VAL-06: DESIGNED → LOCAL_VERIFIED
- VAL-11: DESIGNED → SIMULATION_VERIFIED
- SEC-05: IMPLEMENTED → LOCAL_VERIFIED
- PLT-14: DESIGNED → IMPLEMENTED

Other rows kept their status but got updated gap text: ACC-01 (H7), ACC-03 (H2), ACC-11 (H3), RES-03 (C1 residual), CRE-16 (H1), CRE-17,
HF-03 (H5), HF-04, HF-10 (H4), PUB-02/07/10/12/22/25, COM-01..05, COMM-16, MB-01/03, VAL-08/12/14, SEC-01/02/04 and PLT-03.

**Claims that did not hold up as written:**
- **G3 is out of sync between documents.** `autonomous-acceptance-2026-11-29.md` and the gate in `acceptance.json` say G3 is unfixed and
  that "no guard exists in product code". In fact `bb9da5a` added `retireStaleDrafts` (`next-cycle.ts`) with a passing regression test
  (`planner-stale-drafts.test.ts`). The gate entry is stale recorded text.
- **"All handlers wired" holds for the Runner registry only.** Production `main.ts` injects no generation adapter, no disclosure verifier
  and no profile assets. YouTube is registered only with operator env vars, and TikTok Business is OFF. The three external-principal job
  kinds have no production consumer. The Guardian daemon binds no provider readbacks. An unattended production cycle therefore cannot
  complete.
- **The hidden community eval (0.959) is an author-contaminated upper bound,** as its own caveat says. The dev set's 0.986 was reached after
  tuning on that set. The only untuned dev figure is 0.77 (first run, commit `28cb706`).
- **The soak ran 12 minutes, without the community or OAuth handlers.** That is not prolonged runtime.
- **Mutation testing covers 9 pure modules.** No DB-bound safety code is mutated: preflight, delivery, ledger, verifier, router and OAuth.
- **ADR-022 says LOCAL_VERIFIED, and that is correct for the mechanism.** The separation it provides is nominal until OPS-KC, as the ADR
  itself states.

## C. Open critical / high defects (verified in code and tests at `c0d2e67`)

**Status of the 11-28 findings**

| Finding | Claimed fix | Verified state | Evidence |
|---|---|---|---|
| **C1** (operator = self-selected GUC) | 0025 role + 0027 | **PARTLY FIXED in SQL:** paid-Actor approval is operator-only (0027:7), but actor registries insert/update (0023:228-231) and prompt/policy version writes are still `tenant_session()`-gated. It is still **OPEN in effect (critical)**, because the operator, Guardian, owner and super credentials are in the login keychain. | 0027, `research-actors.test.ts` (re-run) |
| **C1b** admin keychain | migrate script | **OPEN (critical, BLOCKED OPS-KC):** `organic-growth-engine/daten/secure/` does not exist (checked 11-29). | filesystem |
| **H1** auto brief approval | Guardian Ed25519 (0031) | **FIXED.** INSERT needs `guardian_session()` for auto rows or `operator_session()` for human rows (0031:26). The 128-hex CHECK and the `brief_guard` 128-hex filter apply. HMAC is removed. Preflight verifies against the registered `guardian_decision` key. Residuals (medium): `planGeneration` takes an unchecked optional `briefId`, though the production chain gates on the approved status (`production-handlers.ts:107,243`), and the policy inputs are app-writable. | `publishing.test.ts` "forged automatic brief approval", `brief-autonomy.test.ts`, `guardian-signer.test.ts` (all re-run, green) |
| **H2** forged onboarding facts | 0031 trigger + Guardian | **FIXED for `ownership_readback`/`health_check`** and early `completed`. Residual (medium): `profile_api`, `brand_assets`, `market_config` and `browser_workspace` are still app-completed. | `guardian-signer.test.ts:104-170` |
| **H3** owner/policy evidence | `t_fact_evidence` + registry verify | **FIXED.** PASS owner/policy rows need an attestation, and preflight/lifecycle verify it and pin it to the subject and link. | `guardian-signer.test.ts:172-201`, `publishing.test.ts:855-869` |
| **H4** generation chain forgeable | — | **OPEN (medium-high).** It is an explicitly deferred follow-up in ADR-022. | `0025:52-75` unchanged |
| **H5** extras override | allowlist | **FIXED in practice.** `allowedExtraKeys` is empty by default and reserved keys are removed (`json-api-adapter.ts:36-38`). No test covers a non-empty allowlist (low). | code-read |
| **H6** mutable provenance | 0025 | FIXED (unchanged). | — |
| **H7** symlinked profile | realpath at open | **FIXED** (`workspace.ts:67-70`), with a symlink regression test. | `onboarding.test.ts` (re-run) |
| **H8** media_analyze cross-brand | brand-scoped lookup | **FIXED** (`handlers.ts:95-98`). | `runner-five-brands.test.ts:99` (re-run) |

**Acceptance findings G1–G10 and F1–F5**

| Finding | Claimed fix | Verified state | Evidence |
|---|---|---|---|
| **G1** planner rotation starves | publishable-only rotation | FIXED. | `planner-platform-rotation.test.ts` (re-run) |
| **G2** FB label unconfirmable / quarantine without consumer | verifier wiring + 0034 | FIXED as a mechanism. Production wires no verifier, by design: every synthetic FB reel goes to the operator. **The operator path exists only as a library function** (see H-NEW-2). | `facebook-quarantine-resolution.test.ts` (re-run) |
| **G3** draft/approval deadlock | `retireStaleDrafts` | **FIXED in code** (bb9da5a). The acceptance doc and gate are stale. | `planner-stale-drafts.test.ts` (re-run) |
| **G4** TikTok never publishes | Business publish adapter | **Code exists, path not usable.** It is default OFF and needs TT-ACC. **No TikTok Business OAuth exists** (H-NEW-3). | `adapters-tiktok-business.test.ts` (re-run) |
| **G5** human HOLD retried to DEAD_LETTER | — | **OPEN (medium).** `publish-routing.ts:105` returns `retryable: waitOnly`, and `tasks.ts:162` moves the job to DEAD_LETTER at max attempts. | code-read |
| **G6** post→product needs operator | manifest lookup | FIXED. | `community-post-product.test.ts` (re-run) |
| **G7** duplicate-reply / language holds | — | OPEN (medium; human workload). | `verifier.ts:71-72` |
| **G8** reply to another brand's post | 0032 definer lookup | FIXED. Residual (low): posts made outside OGE stay answerable. | `community-ingest.test.ts` (re-run) |
| **G9** unbounded production_tick | 0033 cursor | FIXED. "Red without the fix" was not demonstrated. | `production-tick-bounded.test.ts` (re-run) |
| **G10** environment | — | Internal disk at 5.2 GiB (reserve 5). The 158 orphaned tsx workers are gone (0 found on 11-29). | `df`, `pgrep` |
| **F1–F5** (shared-code fixes in the acceptance run) | — | Present. F2 has no regression test. | acceptance doc |

**New high findings from this audit**

| Finding | Verified state | Evidence |
|---|---|---|
| **H-NEW-1** worker holds the operator role | **OPEN (high, buildable).** The design is documented in the ADR-021 addendum; this audit rates it high. `launch/main.ts` builds `operatorPool: createPool('oge_operator')` inside the worker, which also runs the LLM handlers (`brief_draft`, community). It is used for `account_discovery`/`resumePendingConsents` (ADR-021 addendum). Even after OPS-KC, an unlocked admin keychain lets the worker act as the operator. | `apps/worker/launch/main.ts` |
| **H-NEW-2** no production consumer for external principals | **OPEN (high, functional, buildable).** `qa_review_request`, `release_approval_request` and `human_task` (brief approval, quarantine, escalation, auth re-issue) are consumed only in test fixtures. No script registers or signs as a release approver. `resolveQuarantinedPublication` is not exposed by the API, MCP or scripts. No entry point in `apps/` or `scripts/` calls `humanApproveBrief` or signs an attestation/release (grep). Outside tests nothing can be released, so nothing publishes. | `diagnosis.ts:22`; grep over `scripts/`, `apps/` |
| **H-NEW-3** TikTok token route mismatch | **OPEN (high for the TikTok path, buildable).** The OAuth `tiktok` provider is Login Kit (`open.tiktokapis.com`), but publish/community use `business-api.tiktok.com`. No `/tt_user/oauth2/` flow exists. | `providers.ts:153-166`, `business-publish.ts:25` |
| **H-NEW-4** Guardian daemon unbound | **OPEN (high, functional, buildable).** `scripts/guardian-signerd.ts:19` constructs `GuardianService` with no provider deps, although `guardianProviderDeps` exists; `attestOwnership` then returns `guardian_unavailable: no provider readback configured` (`service.ts:98`). In production no account can get Guardian-attested ownership, so none reaches `OAUTH_CONNECTED`/`ACTIVE`. | `scripts/guardian-signerd.ts` |

**Quality findings below their floor (non-safety)**

| Finding | Verified state | Evidence |
|---|---|---|
| **Q-1** creative critic | Blind v3 S 0.529 (floor 0.70). The semantic judge is unmeasured because the Anthropic key is empty. | `evidence/runs/2026-11-29-creative-critic-v3/` |
| **Q-2** community classifier | No clean out-of-sample number (see §B). | `blind-caveat.md` |

Medium items carried forward unchanged: M2, M4, M5, M6, M7, the M8 residuals and e2e gaps 3 and 7.

## D. Still missing / not implemented (not blocked; buildable without credentials)

Ordered by impact on the autonomous live path:
1. **External-principal tooling (H-NEW-2):**
   - release-approver register + sign CLI;
   - QA reviewer tool;
   - operator CLI/API for brief approval, quarantine confirm/withdraw, escalations and re-auth tasks (RT-04, PUB-25, COM-04, CCE-07).
2. **Guardian daemon (H-NEW-4):** bind `guardianProviderDeps` (real readbacks, its own credentials) and supervise it in its own LaunchAgent or OS user (RT-05).
3. **Operator credentials out of the worker (H-NEW-1):** move the operator-pool consent confirmation into the callback process or a dedicated daemon.
4. **TikTok Business OAuth provider (H-NEW-3, OAU-10):**
   - wire the TikTok Business publish and community adapters to it;
   - add an issuer path for the eligibility attestation;
   - set TikTok `maxApiPublishesPer24h`.
5. **G5:** park human-needed HOLDs (WAIT_USER plus a human task) instead of retrying them into DEAD_LETTER.
6. **Account checks:** schedule `account_health` and `profile_sync` (drift), and implement the `restricted` checks (ACC-12, ACC-09).
7. **Generation wiring:**
   - production generation adapter (Higgsfield, operator-configured hosts);
   - mount the Higgsfield webhook (HF-04, HF-09);
   - H4 remote-proof binding;
   - a `planGeneration` brief gate.
8. **Longer tests:**
   - a multi-hour soak that includes the community and OAuth handlers (ACPT-05);
   - mutation testing of DB-bound safety code: preflight, delivery, ledger, verifier, conversion router, OAuth state.
9. **Clean evaluations:**
   - an independently authored community hidden set;
   - a critic fix for the paraphrase false rejections behind specificity (`no_benefit`, `weak_cta`) before the judge is measured.
10. **Regression tests:** for `release_prepare` stale epoch (afd5586), the F2 planner conflict and the H5 allowlist.
11. **Hook tournament:** wire it into `brief_draft` (CRE-04).
12. **Destination health checker:** implement it and schedule it (PLR-05).
13. **Onboarding checklist gaps (ONB-01):**
    - TikTok Business app keys;
    - an approver command;
    - YouTube env vars;
    - the TikTok media host;
    - Guardian readback credentials;
    - an Anthropic budget account.
14. **Still DESIGNED from 11-28:**
    - ACC-15 regional research;
    - RES-20 authenticity and trust;
    - CRE-07 positioning;
    - CRE-10 platform adaptation;
    - VIS-04 character consistency;
    - EDT-10 shot repair;
    - EDT-12 provenance carry-through;
    - PUB-23 remote cancel;
    - COMM-18 decision engine;
    - LRN-07 capability evolution;
    - LRN-09 n8n;
    - VAL-13 commercial simulations;
    - PLT-05 Mission Control;
    - PLT-08 data deletion;
    - PLT-09 category rules;
    - PLT-10 compose;
    - PLT-11 cloud worker (needs a user decision);
    - RSH-02 TikTok Social MCP adapter.
15. **REST:** 13 of the 17 v1 routes are still absent.

## E. Counts per status (computed from the rows above)

| Status | 11-28 rows (199) | New LD-29 rows (41) | **Total (240)** | 11-28 matrix |
|---|---|---|---|---|
| DESIGNED | 18 | 2 | **20** | 28 |
| IMPLEMENTED | 19 | 11 | **30** | 26 |
| LOCAL_VERIFIED | 89 | 11 | **100** | 95 |
| SIMULATION_VERIFIED | 48 | 14 | **62** | 30 |
| CONTRACT_VERIFIED | 11 | 0 | **11** | 13 |
| PRE_LIVE_READY | 7 | 0 | **7** | 0 |
| LIVE_VERIFIED | 0 | 0 | **0** | 0 |
| BLOCKED | 7 | 3 | **10** | 7 |

## F. Verdict

**System as a whole: NOT PRE_LIVE_READY.** Two things block it:
- C1/C1b is open in effect (BLOCKED on OPS-KC).
- Four high findings are buildable and open: H-NEW-1 operator role in the worker, H-NEW-2 no external-principal tooling, H-NEW-3 TikTok
  token route, and H-NEW-4 Guardian unbound. Because of H-NEW-2 and H-NEW-4, a credentialed production install could not complete one
  cycle without test-side principals.

**Per subsystem**

| Subsystem | Verdict | Reason |
|---|---|---|
| Commerce ledger (Shopify webhooks, refunds, cancels, dedup, multi-store, Admin reconcile) | **PRE_LIVE_READY** (under the ADR-018 threat model) | Local and contract tests are green (re-run 11-29), and it is scheduled in the runtime. No high finding is on this path, and it does not depend on operator/Guardian separation. Residuals: owner/super DB credentials are readable by the same uid until OPS-KC, and an Admin auth failure raises a `human_task` with no consumer (fails closed). Needs B5 plus a public-ingress decision. |
| Research client (Apify) | **PRE_LIVE_READY** for the client (RES-01) | The client qualifies. Paid-Actor adoption (RES-03) does not, because it depends on the operator boundary (C1). |
| Safety core (gate, outbox/fencing, RLS, ledger, Ed25519 approvals, emergency stop) | Not PRE_LIVE_READY | The mechanisms are LOCAL_VERIFIED. Approval and attestation trust stays nominal until OPS-KC, and H4 is open. |
| Account automation / OAuth | Not PRE_LIVE_READY | Simulation-verified, but blocked by H-NEW-1, H-NEW-3, H-NEW-4 and C1b. |
| Publishing IG / YT / FB | Not PRE_LIVE_READY | The adapters are contract-verified and routing is simulation-verified. Nothing can release without approver tooling (H-NEW-2), and accounts cannot become ACTIVE without the Guardian (H-NEW-4). |
| Publishing TikTok | Not PRE_LIVE_READY (BLOCKED + H-NEW-3) | Needs TT-ACC, the Business OAuth flow, an eligibility attestation and a media host. |
| Community & Conversion Engine | Not PRE_LIVE_READY | The engine is simulation-verified, but it depends on account activation (H-NEW-4) and has no escalation consumer. G7 is open, and there is no clean classifier measurement. |
| Product Link Router | Not PRE_LIVE_READY on its own | The module is locally verified, but it has no destination health checker and is only reachable through community replies. |
| Creative / critic / LLM | Not PRE_LIVE_READY | The critic fails its blind floor (Q-1). The LLM key is empty. |
| Production (Higgsfield) and editing | Not PRE_LIVE_READY | No production generation adapter is injected. H4 is open. The QA reviewer has no consumer (H-NEW-2). |
| Learning / planner / runtime | Not PRE_LIVE_READY | Simulation-verified. G5 is open, the soak lasted 12 minutes, and the LaunchAgent is not installed. |
