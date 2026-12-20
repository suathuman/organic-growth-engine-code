# Independent capability audit — 2026-11-28

Auditor: independent read-only review (no code modified; this file is the only write).
Yardstick: `docs/spec/ORGANIC_GROWTH_ENGINE_MASTER.md` v1.0, EXTENSION-001…004, DIRECTIVE-003.
Context documents (register, blockers, onboarding checklist, reviews, devlog, ADRs) were treated as claims to verify, not as evidence.

## 0. Snapshot, method, vocabulary

**Code snapshot.** HEAD `1f59f75` plus uncommitted changes that appeared *during* the audit (≈20:20 CET):
`apps/worker/runner.ts`, `apps/worker/handlers.ts` (untracked), `tests/integration/runner-five-brands.test.ts` (untracked),
`engines/orchestrator/tasks.ts` (modified: `claim(..., {tenantLevelOnly})`). Another process is evidently editing the tree.
These files are **not** in the register, devlog, dashboard or any `evidence/runs/` folder.
*Update at report time (≈20:30):* the runner was committed as `f305f91` ("Worker runtime …", 4 files) while this audit ran, and
further uncommitted edits are in progress (migration `0017_signer_registry_privileged`, `scripts/create-tenant.ts`,
`evidence/runs/2026-11-28-runner-cli/`, changes to prompt-lab, disclosure-verifier and several tests). Those later edits were
**not audited**. Runner references below are to `f305f91` (4 built-in handlers, listed in §20).

**Test runs (real local PostgreSQL `oge_test`, `OGE_DB=oge_test pnpm -s vitest run`):**
- 20:19 — 34 files / 462 tests, all passed (matches `evidence/runs/2026-11-28-followup/summary.json`).
- ≈20:22 (re-run after the new files appeared) — **35 files / 464 tests, all passed** (the 2 new runner tests included). This run
  was on `1f59f75` + the then-untracked runner files, i.e. *before* commit `f305f91`, migration 0017 and the later test edits.
  I deliberately did not re-run afterwards: the other process is mid-edit, so a run would describe neither snapshot.

**Method.** Read the full master spec, all extensions and the directive; read the export surface of every non-test source
file, and in full: `apps/api/*`, `apps/worker/*`, `lifecycle.ts`, `platforms.ts`, `facebook-reels.ts`, `graph.ts`, the Apify
adapter, the n8n generator; `preflight.ts` was checked by enumerating every `deny(`/`hold(` code; `delivery.ts`, `tasks.ts`,
`budgets/ledger.ts`, `shopify/orders.ts` were read at export/header level and their behaviour is cited from their tests. For each
capability I traced whether a *trigger* (runner handler/schedule, implemented REST route, n8n workflow hitting an implemented
route) reaches the function with a *real transport* (grep of all non-test callers; all `fetch(`/`node:http`/`urllib`/`requests`
sites in apps, engines, guardian, integrations, infrastructure, scripts, workers, libraries → exactly 2 HTTP clients; `dispatch(`
→ definition only, no caller). Test-file headers were read to classify oracle/transport. Per-file test counts come from
`evidence/runs/2026-11-28-followup/vitest-full.json` (apify 11, rls 23, url-redact 49 match the register; publishing is **121**
there vs. "118" in the register; ≈27 of the 121 test titles concern Facebook). Figures marked *(devlog-reported)* were not
independently re-derived.

**Verification levels (as requested).** `none` · `synthetic` (rules on fake/fixture data or a fake provider) · `local` (real
PostgreSQL / ffmpeg / tesseract / whisper on this Mac) · `integration` (real external sandbox) · `live` (production account).
Most suites are **local for database semantics but synthetic for provider behaviour** (fake Graph server, fixture webhooks,
fixture Apify items). **Nothing in this repository has integration or live verification.** No credential for any external
service is configured; `evidence/runs/*/summary.json` reports `"live_verified": []`. The register correctly marks no gate
`LIVE_VERIFIED`.

**Global structural facts (used throughout):**
- Only **two** outbound HTTP clients exist: `integrations/meta/graph.ts::fetchGraphTransport` and
  `integrations/apify/actor-runs.ts::fetchTransport`. No Higgsfield, Instagram, TikTok, YouTube, Google, Shopify Admin, Buffer,
  Ayrshare, Blotato or LLM client exists. `integrations/` contains only `apify/`, `meta/`, `shopify/`.
- REST v1 (`apps/api/server.ts`) implements **4 of the 17** spec routes: `POST /v1/brands`, `GET /v1/jobs/:id`,
  `POST /v1/jobs/:id/cancel`, `POST /v1/system/stop`. No webhook receiver endpoint, no MCP server.
- All 13 n8n workflows (`workflows/n8n/WF01–13.json`) call routes that **do not exist** (`meta.oge.api_route_implemented:false`
  in all 13; the generator's `IMPLEMENTED` set contains only `/v1/brands`, which no workflow calls). Schedule triggers use
  strings like `"every 5m"` / `"daily 07:00"` in `cronExpression`, which is not cron syntax. n8n is not installed (ADR-012).
  The only test (`tests/unit/n8n-workflows.test.ts`, 14) checks JSON shape and absence of secrets.
- No browser automation dependency (no Playwright/Puppeteer in `package.json`), no OAuth/PKCE code, no LaunchAgent/launchd,
  no Docker Compose.
- Schema: 45 tables exist (migrations 0001–0016). Spec §3.1 tables **absent**: `brand_versions`, `variants`,
  `inventory_snapshots`, `fulfillment_profiles`, `account_intents`, `browser_profiles`, `auth_connections`, `data_sources`,
  `ingestion_errors`, `social_posts`, `comments`, `research_claims`, `trend_signals`, `viral_patterns`, `hook_families`,
  `experiments`, `creative_variants`, `scripts`, `storyboards`, `shots`, `asset_library` (partly `media_assets`),
  `model_registry`, `generation_jobs`, `candidates`, `qa_reviews`, `edit_manifests`, `provider_receipts`, `remote_schedules`,
  `metric_definitions`, `metric_snapshots` (only `post_snapshots`), `store_events`, `order_transactions`, `returns`,
  `cost_entries`, `attribution_links`, `leases` (in `jobs`), `backups`, `lessons`, `capability_experiments`.
- `capability_registry` is **read** by the preflight and brief autonomy but **written by no runtime code** (no capability
  discovery exists); every route therefore resolves as not live-verified → HOLD/ASSISTED, which is the correct fail-closed result.

---

## 1. Capability-by-capability findings

### 1. Autonomous Google account + dedicated Chrome profile provisioning
1. **Files:** none. Generic account rows only: `oge.account_registry` (0001), `engines/account-lifecycle/lifecycle.ts`.
2. **Works:** nothing Google/Chrome specific. No `browser_profiles` table, no profile directory creation, no Google/YouTube
   channel code, no Workspace `users.insert` path.
3. **Missing:** dedicated Chrome `--user-data-dir` provisioner under `daten/` with separate downloads dir and domain allowlist;
   profile ↔ brand binding table; Google account/Brand Account checklist flow (assisted); existing-account discovery;
   isolation tests (no cookie copying, no access to the personal profile).
4. **Verification:** none.
5. **Dependencies:** creating a *local* profile is A1 (buildable now); any Google account creation/login is A3 (user completes
   SMS/2FA/CAPTCHA) — B4 (Google Cloud + YouTube channel). Spec §11.2.4: consumer Gmail cannot be created by API.
6. **Autonomous today:** no.
7. **Improvements / acceptance tests:** `browser-controller` module that creates `daten/browser-profiles/<brand>/<platform>` with
   `chmod 700`, refuses any path outside it, launches with an allowlist; tests: (a) profile path traversal rejected, (b) two
   brands never share a profile dir, (c) launching never references `~/Library/Application Support/Google/Chrome`, (d) intent
   reaches `WAIT_USER` with a single required human step recorded, (e) after user completion, ownership readback (channel ID)
   moves to `OWNERSHIP_READBACK`.

### 2. Instagram / TikTok / Facebook Page / YouTube onboarding via supported methods
1. **Files:** `engines/account-lifecycle/lifecycle.ts`, `engines/publishing-engine/platforms.ts` (subject-ID patterns per
   platform), migrations 0006/0012 (account status graph enforced in DB, `account_links`), docs `onboarding-checklist.md`.
2. **Works:** a platform-independent state machine matching spec §11.2 (all forward + alternate states, no blind re-creation
   from `UNKNOWN_CREATION`); `OWNERSHIP_READBACK → OAUTH_CONNECTED` requires the observed subject ID to equal the registered ID,
   matching business portfolio, same-brand PASS owner evidence about that subject, and all required permissions; loss of
   authority bumps `permission_epoch`. Proof: `tests/integration/account-lifecycle.test.ts` (9), `tests/security/audit-hardening.test.ts`.
3. **Missing:** the readback itself — `observedSubjectId`, `grantedPermissions` are **caller-supplied**; no code calls Graph
   `/me/accounts`, `debug_token`, YouTube `channels.list`, or TikTok user info. No OAuth flow (authorization URL, PKCE/state,
   loopback redirect, token exchange, Keychain write, refresh). No assisted-onboarding UI/step runner. No username/bio/asset
   preparation (`ASSETS_PREPARED` has no producer). No `account_intents` table.
4. **Verification:** local (state machine + DB constraints) / synthetic (no provider).
5. **Dependencies:** B4 (Meta app + App Review, FB Page per brand in Business Portfolio, IG professional account, Google Cloud
   OAuth client + channel, TikTok route decision), B3 (legal owner, brand identity).
6. **Autonomous today:** no.
7. **Improvements / tests:** OAuth module per provider with fake authorization servers: state/PKCE mismatch rejected; token
   written only to Keychain (`token_ref` in DB); readback with a token for a *different* Page → `subject_mismatch`; multiple
   channels → disambiguation by ID, never by display name; reconnect to another account → `CONFLICT`, never silent switch.

### 3. Profile configuration + account health management
1. **Files:** `lifecycle.ts::accountStateForError` (auth/permission → RECONNECT, policy → SUSPENDED); `integrations/meta/graph.ts`
   error classification (`classifyGraphError`, `usagePercent`).
2. **Works:** mapping of classified Graph errors to account states; rate-limit/usage header parsing. Proof: Graph classification
   is exercised in `tests/integration/publishing.test.ts` (FB adapter contract tests, fake Graph).
3. **Missing:** profile manager entirely (diff of bio/name/avatar/banner/URL/category, supported-field apply, readback,
   external-edit conflict detection, before/after audit, rollback); health monitor job (token expiry, revocation, restrictions,
   failed-post rate, profile/store-link check, label capability); recovery instructions record.
4. **Verification:** synthetic (error mapping only).
5. **Dependencies:** B4 for real fields; the diff/conflict engine itself needs none.
6. **Autonomous today:** no.
7. **Improvements / tests:** `account-manager/profile.ts` with a provider capability map of writable fields; tests: unsupported
   field → ASSISTED task, manual remote edit since last readback → conflict (no overwrite), security/password fields always
   A3; health job transitions an account to RECONNECT on a fake expired token and bumps epoch so pending releases fail.

### 4. API-first and authorized browser-based operational alternatives
1. **Files:** `engines/publishing-engine/preflight.ts` (decisions READY/ASSISTED/HOLD/DENIED), `platforms.ts`,
   `integrations/meta/facebook-reels.ts` (the only API adapter), `integrations/meta/disclosure-verifier.ts` (browser render is an
   injected function, no implementation).
2. **Works:** route order and fail-closed decision logic; ASSISTED returned when a capability is not verified; one API
   adapter (Facebook Reels) against a fake Graph. Proof: `publishing.test.ts` (121).
3. **Missing:** Instagram, YouTube, TikTok adapters; third-party publisher adapters; any browser/computer worker (Playwright
   not installed); an "assisted task" queue that hands the user a prepared package (final file, caption, labels, checklist) and
   records completion + readback.
4. **Verification:** synthetic.
5. **Dependencies:** B4; paid publisher (TikTok) needs approval.
6. **Autonomous today:** no — the ASSISTED decision has no consumer.
7. **Improvements / tests:** implement an `assisted_tasks` flow: ASSISTED manifest → package exported to `ergebnisse/` →
   user confirms with the remote URL → adapter-independent readback required before `PUBLIC_VERIFIED`; test that a confirmation
   without readback never counts as published.

### 5. Geographic market intelligence + distribution
1. **Files:** `engines/global-market/markets.ts` (US, GB, DE, FR, CH, CA), `geo.ts::shareBounds`, `schedule.ts::resolveLocal`
   (DST gap/fold policy), `engines/analytics/facebook-insights.ts::reelCountryShare`, `oge.markets`, `oge.brand_markets`.
2. **Works:** known/unknown-denominator share bounds (spec §6 example), explicit gap/fold policy, market registry checked by
   preflight and by `creative_briefs` trigger. Proof: `tests/unit/markets.test.ts` (3), `tests/unit/schedule.test.ts` (9),
   `tests/property/schedule.property.test.ts` (2), `tests/property/core-libs.property.test.ts` (26), `facebook-insights.test.ts` (6).
3. **Missing:** distribution engine (per-market posting windows learned from results, localization of caption/CTA/currency,
   per-market creative variants, market experiments); regional research via Apify proxy (no proxy parameter anywhere);
   Shopify Markets; measured effect of FB `feed_targeting`/`geo_locations` (research doc only, ADR-016 #10).
4. **Verification:** synthetic (pure functions, fixtures).
5. **Dependencies:** B1 (regional research), B4 (owned geo analytics), B5 (purchaser country).
6. **Autonomous today:** no (functions, no job uses them).
7. **Improvements / tests:** `market-distribution` job that proposes due times per market from a stated prior and later from
   `post_snapshots`; tests: never schedules into a DST gap, honours per-account 24 h cap, unknown-country views never counted as
   target, localized caption must pass claim normalization in its own language.

### 6. Autonomous Apify Actor discovery / evaluation / integration / research
1. **Files:** `integrations/apify/actor-runs.ts` (`validateLimits`, `runUrl`, `planRun`, `pollRun`, `ingestPage`,
   `normalizeInstagramReel`, `normalizeFacebookReel`), tables `actor_registry`, `actor_runs`, `raw_records`, `post_snapshots`,
   `research_inventory`.
2. **Works:** hard limits (maxItems ≤ 10k, maxTotalChargeUsd ≤ 50, timeout, memory); plan persisted only with an active budget
   reservation and known pricing model; bounded polling with `UNKNOWN_REMOTE` on errors (no resubmit); idempotent page ingest
   with null ≠ 0, invalid → quarantine, checkpoint, `inventory_complete` only when total known. Proof:
   `tests/integration/apify.test.ts` (11, fixtures, real PG), `tests/unit/fb-community-research.test.ts` (17).
3. **Missing:** **no function starts a run** (`runUrl` only builds a URL) and **no function fetches dataset pages** — the flow
   plan → start → poll → paginate → settle is not wired; no budget settlement from Apify usage; no Actor discovery (Store search),
   no evaluation harness (schema-drift detector, field coverage, cost per valid record, reliability score), no TikTok/YouTube/
   comment/Google-Trends mappings; both existing mappings are `mapping-v0-unverified`. No job/handler invokes any of this.
4. **Verification:** local (DB ingest) / synthetic (fixture items).
5. **Dependencies:** B1 (token, monthly cap, collection approval).
6. **Autonomous today:** no.
7. **Improvements / tests:** `startRun` + `fetchDatasetPage` with a fake Apify server; a `research_run` job handler that reserves
   → plans → starts → polls → paginates with checkpoint resume after SIGKILL → settles cost; Actor evaluation job writing
   `actor_registry.status/confidence`. Tests: crash between start and persist of run id → no second start (UNKNOWN_REMOTE);
   schema drift (renamed field) quarantines and flips the Actor to `degraded`; cost over reservation aborts.

### 7. Continuous competitor / viral / trend / music / audience research
1. **Files:** `engines/trend-intelligence/baseline.ts` (matched peer baseline, min sample), `outliers.ts` (`classifyOutlier`,
   `velocity`), `integrations/meta/comments.ts::classifyIntent` (regex intents), `docs/research/chase-heaven-plan.md`.
2. **Works:** deduped matched baselines that never divide by zero; outlier/underperformer/insufficient verdicts; velocity from
   comparable snapshots; regex comment intent. Proof: `core-libs.property.test.ts`, `fb-community-research.test.ts`.
3. **Missing:** anything *continuous* — no schedule, no research job, no trend sources (TikTok Creative Center, Google Trends,
   YouTube), no music trend research, no audience/psychology model, no Authenticity & Trust intelligence (§8.3), no
   `trend_signals`/`comments` tables, no held-out labelled comment set (T03). Chase Heaven: **no Reel analysed** (plan only).
4. **Verification:** synthetic.
5. **Dependencies:** B1 (data), B6 (training videos).
6. **Autonomous today:** no.
7. **Improvements / tests:** research scheduler handler (per brand, budget-bounded) that writes `trend_signals` with metric
   definition and expiry; labelled held-out comment set with measured precision/recall per intent (T03) instead of regex alone.

### 8. Timestamped multimodal video understanding
1. **Files:** `workers/media/analyze.py` (scene cuts, time-aligned OCR via tesseract, whisper.cpp + Silero VAD transcript),
   `workers/media/probe.py`, `engines/deep-research/media-segments.ts` (`analyzeFile`, `checkAnalysis`, `ingestAnalysis`),
   `engines/deep-research/coverage.ts` (interval union, FULL_AV_REVIEW rules), `oge.research_segments`.
2. **Works:** decoded duration, `[start_ms,end_ms)` segments, OCR spans, VAD-gated transcript (the test asserts the VAD gate suppresses the seed-3 "Thank you for watching" hallucination;
   "0/6 seeds" is devlog-reported), coverage status cannot be FULL without gapless AV union + reviewer, inventory item bound to file hash. Proof:
   `tests/integration/media-analysis.test.ts` (12, synthetic ground truth), `media-probe.test.ts` (6),
   `core-libs.property.test.ts` (coverage). Additionally 59/59 Ai MODA videos machine-analysed (outputs in `daten/`, not tests).
3. **Missing:** "multimodal understanding" beyond signal extraction — no vision/LLM step labels hook type, emotion, product
   reveal, payoff, CTA per segment; no audio/tempo/music analysis; accuracy on real short-form media (music under speech,
   stylized captions, fast cuts) not measured (register admits this); no real competitor Reels processed.
4. **Verification:** local (real ffmpeg/tesseract/whisper) on synthetic fixtures; Ai MODA run is local but unlabelled.
5. **Dependencies:** B1/B6 for real media; an LLM/vision model for semantic labels (local model possible; paid API needs approval).
6. **Autonomous today:** partially — the new `media_analyze` handler (f305f91) can analyse a given local file; nothing
   enqueues such jobs or acquires media.
7. **Improvements / tests:** labelled held-out set of ≥30 real permitted short clips (Ai MODA videos are available locally) with
   human cut/OCR/transcript ground truth; report WER, OCR F1, cut F1 per condition; semantic labelling stage with independent
   reviewer agreement.

### 9. Hook / retention / storytelling / commercial creative intelligence
1. **Files:** `oge.creative_briefs` + `brief_guard` trigger (0009/0010/0014: hypothesis ≥ 20 chars, ≥ 1 typed evidence ref,
   audience, product relevance, markets, hook strategy, retention strategy, conversion objective, platforms);
   `guardian/policies/brief-autonomy.ts` (staged risk-based auto-approval); `engines/creative-intelligence/visual-library.ts`.
   EXTENSION-004's header cites `engines/creative-intelligence/briefs.ts` — **that file does not exist** (doc drift).
2. **Works:** a brief cannot exist without the EXT-004 fields; publish gate HOLDs without an approved brief; low-risk briefs can
   be auto-approved with a signed decision bound to brief id + content, circuit breaker on QUARANTINED/REJECTED outcomes.
   Proof: `creative-commerce.test.ts` (6), `brief-autonomy.test.ts` (8), `publishing.test.ts`.
3. **Missing:** everything that *generates* creative: hook families library, ~20-candidate tournament → 5 finalists → 3
   variants, independent critic, script/storyboard contract (§9.2), experiment pre-registration, Viral DNA records. No LLM
   gateway. Field presence ≠ quality: the trigger checks length, not that the hypothesis is evidence-backed in substance.
4. **Verification:** local (DB constraints, autonomy rules).
5. **Dependencies:** B3 (real product), B1 (evidence), LLM access (local or approved paid).
6. **Autonomous today:** no — briefs must be inserted by a human/caller.
7. **Improvements / tests:** `hook-engine` + `storyboard-engine` producing §9.2-shaped YAML from evidence IDs; blind rubric
   evaluation (T05) by an independent reviewer; tests that a storyboard shot referencing an unverified claim is rejected and that
   promised payoff must map to a shot.

### 10. Autonomous prompt research / development / optimization
1. **Files:** `engines/creative-intelligence/prompt-compiler.ts` (SceneSpec → Veo/Runway/Higgsfield/dry-run compilers, routes
   with status), `prompt-lab.ts` (immutable versions, benchmark → canary → active, verified runs only, ledger-settled cost,
   stratified fixed-age associational comparison), `benchmarks.ts` (108 specs), `visual-library.ts` (18 groups),
   `docs/research/visual-generation-research.md`, `docs/research/ai-moda-corpus.md`, `workers/research/*`.
2. **Works:** compile is capability-gated (no route is SANDBOX/LIVE → dry-run only); unsupported params reported, negatives per
   vendor; promotion only from DB-verified runs and measured publication outcomes (caller numbers ignored). Ai MODA corpus:
   counts reproduced, 219/219 texts and 1,110/1,110 media reviewed — **by model agents, not humans**. Proof:
   `prompt-compiler.test.ts` (8), `creative-commerce.test.ts`.
3. **Missing:** the autonomous loop itself (discover → extract → develop variants → benchmark) has no runner/handler; no
   generation has ever been run, so no prompt has a measured result; library is a static TS array (versioned by a constant),
   not a searchable DB library with lineage; Higgsfield route statuses are `DESIGNED`.
4. **Verification:** synthetic (rules); research corpus = model review.
5. **Dependencies:** B2 (any benchmark), LLM for variant development.
6. **Autonomous today:** no.
7. **Improvements / tests:** move library entries to DB with lineage/rights; a lab job that, given a budget reservation, runs N
   benchmark specs on the cheapest verified route and records runs; test that a version cannot reach `canary` without ≥ k
   non-synthetic runs and that rollback restores the previous active version atomically.

### 11. Product asset preparation + reference consistency
1. **Files:** `oge.product_assets` (0009: `original_evidence` vs `synthetic_derivative`, 17 views incl. flatlay/ghost/macro,
   derived-from lineage, fidelity verdict requires matching independent QA evidence), `oge.product_claims` evidence trigger,
   `workers/media/vision_qa.py` (SIFT/RANSAC fidelity + MediaPipe anatomy heuristics).
2. **Works:** DB rules that a synthetic derivative can never be treated as evidence and must reference the same product.
   Proof: `creative-commerce.test.ts`. `vision_qa.py` has an agreement measurement vs. model review
   (`evidence/runs/2026-11-28-directive003/anatomy-heuristic-agreement.json`: precision 0.91 / recall 0.72) — **not referenced by
   any test** and its ground truth is model review, not human.
3. **Missing:** the factory — ingest of owned photos into CAS + `product_assets`, generation of flatlay/ghost/multi-reference
   sheets, placement, automated reference-vs-candidate comparison per shot wired into QA; no real product exists (B3).
4. **Verification:** local (DB rules) / none for the pipeline.
5. **Dependencies:** B3 (real product evidence), B2 (derivatives).
6. **Autonomous today:** no.
7. **Improvements / tests:** `scripts/ingest-product-assets.ts` (copy + hash verify, never move), unit tests for `vision_qa.py`
   with constructed fixtures (logo present/absent/warped), and a measured fidelity threshold on a human-labelled set.

### 12. Higgsfield model routing + realistic production
1. **Files:** route table in `prompt-compiler.ts` (`higgsfield-cinema-4.0-api`, `higgsfield-image`: status `DESIGNED`),
   `docs/research/capability-inventory.md` (MCP catalog = web account, not API), budget ledger (`guardian/budgets/ledger.ts`).
2. **Works:** nothing production-side; budget reservation/settlement machinery exists and is tested (`budget.test.ts`, 11).
3. **Missing:** Higgsfield API client (submit, status polling, cancel, signed upload without forwarding credentials, download
   with MIME/size/hash/duration verification, timeout → UNKNOWN not resubmit), model discovery into a registry, router with
   benchmark weights, `generation_jobs`/`candidates` tables, render-attempt caps, shot-level repair loop.
4. **Verification:** none.
5. **Dependencies:** B2 (API key + API credits + test cap). Web/MCP credits are not API credits (correctly noted).
6. **Autonomous today:** no.
7. **Improvements / tests:** client against a fake server implementing the documented contract; tests: network loss after
   submit → `UNKNOWN_REMOTE`, no resubmit; stop → provider cancel called and cost reconciled; download from a non-allowlisted host
   refused; `nsfw`/`failed` terminal states release reservation only when cost is final.

### 13. Automated scene repair, video editing, transitions, music, SFX, captions
1. **Files:** none. (`probe.py`/`analyze.py` analyse; nothing assembles. ffmpeg is used only for probing/analysis/fixtures.)
2. **Works:** nothing.
3. **Missing:** timeline/edit manifest, trim/xfade/crop-reframe, safe zones, burned + sidecar captions (whisper output exists to
   feed them), loudness normalisation, music/SFX mix, platform exports, music rights registry (§10.3), repair routing.
4. **Verification:** none.
5. **Dependencies:** none for the deterministic engine (pinned ffmpeg 8.1 with drawtext/libass is installed); licensed music
   requires owned/cleared tracks.
6. **Autonomous today:** no.
7. **Improvements / tests:** `editing-engine` producing an immutable `edit_manifest` (input hashes, filter graph, output hash);
   tests: output decoded duration = timeline sum ±1 frame, caption timings within ±1 frame of SRT, integrated loudness within
   ±1 LU of target, output conforms to `checkMedia()` for each platform, a track with unknown license blocks publish.

### 14. Independent visual + technical QA
1. **Files:** `workers/media/probe.py` (decode-verified probe, M-8 limits), `workers/media/visual_eval.py` (flicker, blur,
   exposure clipping, cuts, palette distance; human dimensions reported `requires_review`), `workers/media/vision_qa.py`,
   `guardian/permissions/evidence-attest.ts` + `oge.evidence_signers` (Ed25519 reviewer signatures), preflight QA binding to
   the exact asset hash.
2. **Works:** technical checks on constructed fixtures; QA evidence must be signed by a registered reviewer key and bound to the
   asset hash, so production code cannot self-attest. Proof: `visual-eval.test.ts` (4, synthetic), `media-probe.test.ts` (6),
   `evidence-signers.test.ts` (3), `publishing.test.ts`.
3. **Missing:** T07's defective held-out clip set with measured false-accept/false-reject; any real generated output; the
   reviewer key is not yet registered for real (C1b admin keychain not created); no QA job/handler.
4. **Verification:** local toolchain on synthetic fixtures.
5. **Dependencies:** C1b (operator creates admin keychain + registers reviewer); real media (B2/B3).
6. **Autonomous today:** no.
7. **Improvements / tests:** build a labelled defect corpus locally (synthetic flicker/blur/logo-warp + Ai MODA failure cases
   with rights note), measure FA/FR per check with thresholds fixed before measurement; tests for `vision_qa.py`.

### 15. Four-platform automatic publishing + reconciliation
1. **Files:** `engines/publishing-engine/{manifest,preflight,delivery,platforms}.ts`, `integrations/meta/facebook-reels.ts`,
   `integrations/meta/disclosure-verifier.ts`, migrations 0003–0015, `infrastructure/storage/cas.ts`.
2. **Works (strongest part of the codebase):** canonical signed manifest; fail-closed combined preflight (account/epoch, capability,
   real CAS bytes, QA/rights attestations, product revision/stock/fulfillment/price, claims normalization, market, brief, budget
   reservation, rate limit, crosspost duplicate guard, FB 30/24 h cap, no paid partnership on FB); outbox + fencing + heartbeat;
   `UNKNOWN_REMOTE` instead of retry; reconcile that adopts only by remote id/handle/idempotency match; FB Reels START → upload →
   FINISH with durable handle before effect, readback with Page-membership proof. Proof: `publishing.test.ts` (121, real PG,
   real bytes, **mock/fake Graph**), `tasks.test.ts` (16, incl. SIGKILL), `inbox.test.ts` (16).
3. **Missing:** Instagram, TikTok, YouTube adapters (3 of 4 platforms have zero adapter code; their `platforms.ts` facts are
   mostly `unknown`); `dispatch()` has **no non-test caller** — no publish job handler, `ADAPTERS = {}` in the new
   `handlers.ts`, no `tokenFor` implementation reading Keychain; no remote cancel; label readback for FB is request-only;
   disclosure verifier's render function is unimplemented (no Playwright).
4. **Verification:** local (gate + state machine) / synthetic (provider).
5. **Dependencies:** B4 (all four platforms), TikTok route decision (possibly paid → approval), C1b.
6. **Autonomous today:** no — nothing dispatches; the new `reconcile_publications` handler skips every row (no adapters).
7. **Improvements / tests:** publish handler (claims due publications, reserves, runs preflight immediately before effect, calls
   `dispatch`); IG container adapter + YouTube resumable adapter against fake servers; tests: crash after container creation →
   no second container; YouTube resumable session resumed only for the same intent; FB+IG crosspost on with independent FB
   publish → HOLD.

### 16. Community / comment management
1. **Files:** `integrations/meta/comments.ts` (`fetchComments`, `classifyIntent`, `replyToComment` with idempotent effect key +
   approval reference), `integrations/meta/webhook.ts` (raw-body HMAC, single header, account binding, replay window).
2. **Works:** reply is idempotent per (comment, action, revision) and returns UNKNOWN_REMOTE on ambiguity; Meta webhook
   verification + dedupe. Proof: `fb-community-research.test.ts` (17, fake), `meta-webhook.test.ts` (10).
3. **Missing:** `EffectStore` has no DB implementation (interface only); no `comments` table; no reply drafting (brand tone +
   Product Truth), no escalation queue, no moderation policy, no IG/TikTok/YouTube comments, no webhook HTTP endpoint, no job.
4. **Verification:** synthetic.
5. **Dependencies:** B4 (`pages_manage_engagement`, `pages_read_engagement`), public webhook ingress.
6. **Autonomous today:** no.
7. **Improvements / tests:** DB-backed effect store + comments table under RLS; escalation rules (refund/legal/safety/private
   data → human) tested with a labelled set; reply never contains order details or unverified claims.

### 17. Shopify attribution, sales, profit intelligence
1. **Files:** `integrations/shopify/{webhook,orders}.ts`, `engines/sales-attribution/{ledger,kpi}.ts`, `oge.orders`,
   `oge.order_reconciliations`, `oge.store_connections` (0011).
2. **Works:** per-store HMAC secret resolved by claimed domain (M-5), replay window, idempotent inbox, ordered lifecycle,
   refunds/cancellations/test orders, exact minor units, attribution only from `utm_content=oge-<publication uuid>`,
   reconciliation against a supplied authoritative list, KPIs 1d/7d/30d, profit `null` when costs unknown, contribution and
   break-even pure functions. Proof: `shopify-orders.test.ts` (7, fixtures), `creative-commerce.test.ts`,
   `core-libs.property.test.ts`.
3. **Missing:** HTTP webhook receiver (no route), public ingress (Mac loopback), Shopify Admin GraphQL client (reconcile takes
   an array from the caller), cost ingestion (COGS/shipping/fees → `cost_entries`), returns/chargebacks/disputes, FX source,
   `attribution_links`, DIRECT_VERIFIED/ASSISTED/UNKNOWN classes, fulfillment intelligence (lead time, capacity). No real store.
4. **Verification:** local (real PG) / synthetic (fixture payloads; field names unverified against a real store).
5. **Dependencies:** B5 (store, private app, webhook secret); an ingress decision (tunnel/host) is an authorization question.
6. **Autonomous today:** partially — the new `kpi_snapshot` handler computes KPIs, but no order can arrive.
7. **Improvements / tests:** Fastify raw-body webhook route + Admin client (fake); tests: header outside HMAC rejected end-to-end
   over HTTP, out-of-order refund before paid, partial refunds sum, over-refund rejected, reconcile backfills missing order.

### 18. Continuous learning from verified outcomes
1. **Files:** `prompt-lab.ts` (`decideCanary`, `decideActivation` from DB-measured publication outcomes, associational only),
   `guardian/policies/brief-autonomy.ts` (calibration + breaker).
2. **Works:** promotion cannot use caller-supplied numbers; stratified, fixed-age comparison; non-inferiority with uncertainty.
   Proof: `creative-commerce.test.ts`.
3. **Missing:** experiment registry (pre-registration, stop rules, maturity), `lessons` with expiry/applicability, automatic
   next-task generation (§15 closed loop), learning on hooks/timing/market/offer (only prompts), metrics ingestion job (FB
   insights fetch has no caller). No real outcome data exists.
4. **Verification:** local (rules on DB-seeded synthetic outcomes).
5. **Dependencies:** real publications (B4) + orders (B5) + time for maturity.
6. **Autonomous today:** no.
7. **Improvements / tests:** `experiments` + `lessons` tables; a learning job that, on maturity, writes a lesson and enqueues the
   next brief task; tests: no winner declared before maturity window, adverse result triggers stop + rollback, negative results
   recorded.

### 19. Autonomous discovery / evaluation of new tools / APIs / MCPs / techniques
1. **Files:** none (research docs only: `docs/research/*`, ADR-019 VBench evaluation).
2. **Works:** manual, documented evaluations (e.g. VBench rejected: CUDA, ~8.6 GB).
3. **Missing:** `capability_experiments` registry, discover → assess (license/terms/security/cost) → sandbox → held-out compare
   → canary → promote/rollback pipeline (§15 "Evolution"), WF12 target route.
4. **Verification:** none.
5. **Dependencies:** none for the registry and pipeline skeleton; any new paid tool or scope needs approval.
6. **Autonomous today:** no.
7. **Improvements / tests:** registry + state machine where `promoted` requires a passing regression suite run id and, for
   paid/scope-expanding candidates, a user approval record; test that self-promotion without approval is impossible.

### 20. Independent operation without Claude Code supervision
1. **Files:** `engines/orchestrator/tasks.ts` (claim with `FOR UPDATE SKIP LOCKED`, lease, heartbeat, fencing, backoff, DLQ,
   recovery, cancel); **created during this audit, committed as `f305f91`:** `apps/worker/runner.ts` (round-robin per-brand claim loop,
   concurrency caps, lease recovery each cycle, idempotent periodic scheduling, health file, SIGTERM drain) and
   `apps/worker/handlers.ts` (4 handlers: `kpi_snapshot`, `storage_health`, `reconcile_publications`, `media_analyze`);
   `workflows/n8n/*` (skeletons).
2. **Works:** task engine is solid (`tasks.test.ts` 16: 16 workers racing on 40 jobs, exactly-once claim, fencing, two real SIGKILL windows).
   The new runner passed `runner-five-brands.test.ts` (2) in my re-run — with **no-op handlers** writing audit rows.
3. **Missing:** an end-to-end job chain (research → brief → production → QA → publish → metrics → learning) — no handler exists
   for research runs, brief generation, production, editing, QA, publishing dispatch, insights, comments, commerce reconcile or
   learning; process supervision (no LaunchAgent, nothing starts the runner; spec §4.3 requires explicit permission for login
   start); n8n not installed and all its target routes missing; no cloud worker for Mac-off; WF13 recovery route missing (the
   runner's own per-cycle recovery partially substitutes).
4. **Verification:** local (task engine, runner loop) / none for real work.
5. **Dependencies:** none for the runtime; user consent to install a LaunchAgent; downstream handlers inherit B1–B5.
6. **Autonomous today:** **no.** A runner loop now exists (f305f91) but is unregistered (no register/devlog/evidence entry), unsupervised, and its handlers do no growth work
   (KPI of zero orders, disk health, reconcile with zero adapters, analysis of a caller-given file).
7. **Improvements / tests:** commit + register the runner with evidence; handler for every job kind behind feature flags; a
   LaunchAgent plist generated but installed only after consent; end-to-end dry-run test: seed brand + product + evidence →
   chain runs with fake providers to `PUBLIC_VERIFIED` on a fake Graph and enqueues the next brief, surviving a SIGKILL at each
   stage without duplicate effect.

### 21. Five-brand concurrent operation: allocation, isolation, reliability, recovery
1. **Files:** RLS + strict brand scoping (0001, 0004, 0005, 0007, 0012), budget hierarchy (`guardian/budgets/ledger.ts`, 0004,
   0008), STOP levels (`guardian/emergency-stop/stop.ts`), runner fairness (f305f91), backup drill
   (`scripts/backup-restore-drill.ts`), Storage Guardian (`infrastructure/storage/guardian.ts`).
2. **Works:** cross-tenant/brand negative tests on real PG through the unprivileged role (`rls.test.ts` 23,
   `review-closure.test.ts` 7, `fk-oracle.test.ts` 2, `audit-hardening.test.ts` 7, `schema-invariants.test.ts` 5,
   `pg-auth.test.ts` 5, `role-isolation.test.ts` 3); atomic hierarchical budget (`budget.test.ts` 11); brand STOP halts only that
   brand and per-brand fairness under a busy brand (`runner-five-brands.test.ts` 2, no-op work); restore drill with row/sequence/
   schema fingerprint match (evidence runs; manual).
3. **Missing:** five brands doing *real* work; per-brand resource quotas (CPU/disk/render budget), per-account rate limits beyond
   FB; isolation of browser profiles, storage signed URLs, caches, MCP (T04 items); C1b still open (same-uid process can read
   privileged DB passwords from the login keychain until the operator creates the admin keychain); backups manual, unencrypted
   (no encryption code found), CAS media and Keychain not backed up, no off-device copy, RPO = last manual dump.
4. **Verification:** local.
5. **Dependencies:** C1b operator action; off-device backup target (user decision); B3 × 5 brands.
6. **Autonomous today:** partially — isolation and fair scheduling primitives yes; operation no.
7. **Improvements / tests:** scheduled encrypted dump + CAS manifest backup job with measured RPO/RTO; per-brand quota table
   enforced at claim time; soak test: 5 brands × mixed job kinds with fault injection for 1 h, zero cross-brand rows, zero
   duplicate effects, bounded latency per brand.

---

## 2. Additional requirements found (not in the 21-item list)

| Requirement (source) | State | Verification |
|---|---|---|
| Mission Control Mac app (§16.1) | Absent. `ops/dashboard/` is a dev-progress tracker, not Mission Control | none |
| MCP server wrapping REST (§16.2, T18) | Absent | none |
| REST v1 completeness (§16.2) | 4/17 routes | local (16 tests) |
| Provider-agnostic LLM gateway (§2.1) | Absent | none |
| Durable task engine, inbox/outbox, leases, fencing (§3.2) | Implemented | local |
| Guardian autonomy A0–A4, signed approvals, STOP levels (§4.1) | Implemented (approval HMAC; reviewer evidence Ed25519) | local |
| Hierarchical budget ledger (§4.2) | Implemented; Apify/Higgsfield settlement from real usage absent | local |
| Secrets in Keychain, SSRF guard, redaction (§4.3) | Implemented; C1b open | local |
| Encrypted backup + PITR + RPO/RTO (§4.3, T19) | Manual drill only; no encryption, no schedule, no WAL/PITR, no CAS/Keychain backup | local |
| Data deletion lifecycle / re-import suppression (§4.3) | Absent (no purge/retention code) | none |
| Product Truth + category rule versions (§1, §5.1) | Products/claims with evidence trigger; **no category rule engine**, no catalog extraction (WF01 route missing) | local |
| Fulfillment Intelligence / HOLD_FULFILLMENT (§5.2) | Preflight HOLDs if `stock_state`/`fulfillment_state` not READY; no lead time/capacity/landed cost model | local |
| Music Registry (§10.3) | Absent | none |
| Experiment registry (§9.1, §15) | Absent | none |
| Authenticity & Trust Intelligence (§8.3) | Absent | none |
| Scheduler DST gap/fold (§3.2) | Implemented | synthetic (property tests) |
| Remote cancel / CANCEL_UNCERTAIN (§12.3) | Local cancel/stop only; FB remote scheduling deliberately unused (ADR-016) | local |
| Tenant-scoped signed URLs for storage (§3.1) | Absent (local CAS only) | none |
| Docker Compose / n8n runtime (§2.1) | Absent (ADR-012 deferral); workflows target missing routes, invalid cron strings | synthetic (shape only) |
| Regression register §18.2 carried forward | Not checked item-by-item in this audit; property/publishing suites target several (refund sign, `"false"` label, fractional timeline, bytes-not-id, country, provider-bound capability, finite expiry) | local/synthetic (unverified per item) |
| EXT-001 §2 nine Facebook components | Present: Page provisioning (lifecycle, assisted), Reels publishing adapter, Insights adapter (uncalled), community manager (partial), geographic (share bounds). **Absent:** Meta Business Portfolio integration (only an `owner_business_ref` compare), Page Profile Manager, Facebook Competitor Intelligence (only an unverified Apify FB-reel mapping), Facebook Creative Adaptation Engine (per-platform variants) | local/synthetic |
| EXT-001 FB crosspost duplicate prevention | Gate requires evidence-backed `account_links`; "off" needs PASS unexpired policy evidence | local/synthetic |
| EXT-001 FB `feed_targeting` semantics | Research doc only; not measured | none |
| EXT-001 FB Insights adapter | `facebook-insights.ts` (fixtures); no caller | synthetic |
| EXT-002 Storage Guardian | Implemented (`storage-guardian.test.ts` 5); new `storage_health` handler | local |
| EXT-002 Ai MODA corpus | Counts reproduced; 100 % model-review coverage; no human validation | local (model review) |
| EXT-002 ≥100 benchmark specs | 108 specs; 0 executed | synthetic |
| EXT-002 VBench evaluation | Evaluated, not installed (ADR-019) | documented |
| EXT-003 KPIs 1d/7d/30d, 100 orders/day milestone tracking | `kpi.ts`; no real orders | synthetic |
| EXT-004 evidence-backed brief per candidate | DB-enforced; doc cites non-existent `briefs.ts` | local |
| DIRECTIVE-003 §2 AI-disclosure verification route | Pilot/validation/suspension logic; renderer + Graph field unimplemented | local (DB) / none (render) |
| DIRECTIVE-003 §3 staged autonomy | Implemented with breaker, expiry, 10 % sampling | local |
| DIRECTIVE-003 §1 disk root cause | Non-destructive diagnosis doc (swap + update snapshots) | documented |
| DIRECTIVE-003 §7 five-brand concurrent testing | Primitive-level only (no-op handlers) | local |

**Register accuracy notes.** The register is broadly honest (no LIVE claims; blockers explicit). Points it understates:
T18 does not say only 4/17 routes exist; T27 lists "outlier/velocity" without noting nothing runs them; T19 "RTO target held"
refers to a manual drill without encryption/CAS/off-device; nothing in the register mentions that no job handler calls
`dispatch`, Apify start/paginate is unimplemented, or the n8n targets are all missing. EXTENSION-004's header references
`engines/creative-intelligence/briefs.ts`, which does not exist.

---

## 3. Missing implementations that need NO credentials, spending or user authorization (ranked)

Ranking = how much each unblocks the first pilot and real autonomy.

1. **End-to-end job chain on the worker runtime** — commit/register the runner; add handlers for every kind
   (research_run, brief_draft, production_render, edit_assemble, qa_review, publish_dispatch, insights_fetch, comments_sync,
   commerce_reconcile, learning_mature, account_health); seeded dry-run E2E test reaching `PUBLIC_VERIFIED` on the fake Graph and
   auto-enqueuing the next brief; SIGKILL at each stage without duplicate effect. Generate (do not install) a LaunchAgent plist.
2. **Publish dispatch path** — publish handler, Keychain-backed `tokenFor`, outbox polling; Instagram container adapter and
   YouTube resumable adapter against fake servers; assisted-task package flow for ASSISTED decisions (TikTok until a route exists).
3. **FFmpeg editing engine** — edit manifest, trim/xfade/reframe, safe zones, captions from whisper output, loudnorm, platform
   exports validated by `checkMedia()`; music/SFX registry with license gate. Fully local, unlocks owned-footage pilots.
4. **Missing REST routes + MCP server** — the 13 n8n targets (`/v1/research/jobs`, `/v1/publications/due`, `/v1/videos/*`,
   `/v1/accounts/intents`, `/v1/analytics`, …) + MCP wrapper over the same services; fix n8n cron expressions.
5. **Webhook ingress + commerce completion** — Fastify raw-body routes for Shopify and Meta, Shopify Admin GraphQL client (fake),
   `cost_entries`/returns/chargebacks/`attribution_links`, contribution persistence feeding KPIs.
6. **Apify run orchestration** — `startRun`, `fetchDatasetPage`, checkpointed research job with budget settle, Actor evaluation
   harness (schema drift, coverage, cost/valid record), TikTok/YouTube/comments mappings (v0-unverified until B1).
7. **Higgsfield API client against the documented contract** (fake server) + `generation_jobs`/`candidates` + router skeleton;
   live calls remain gated by B2.
8. **QA benchmark (T07)** — labelled defect corpus from local material, measured false accept/reject for `visual_eval.py` and
   `vision_qa.py`; unit tests for `vision_qa.py`; QA job that writes evidence awaiting reviewer signature.
9. **OAuth + profile/health manager** — per-provider OAuth with PKCE/state/loopback redirect against fake auth servers, provider
   readback functions (`/me/accounts`, `debug_token`, `channels.list`) feeding `transitionAccount`, profile diff/conflict engine,
   token-expiry health job.
10. **Experiment registry + lessons + closed-loop next-task generation** (§15), and **Actor/tool capability_experiments**
    pipeline (§15 Evolution) with approval gate for paid/scope-expanding candidates.
11. **Creative engines** — hook families, tournament, independent-critic interface, §9.2 storyboard contract; an LLM-gateway
    interface with a deterministic/template backend (real models are item 9 of the next list).
12. **Product Asset Factory ingest** — copy+verify ingest of owned photos into CAS/`product_assets`, reference sheets; category
    rule engine for claims/age limits.
13. **Chrome profile provisioner** — dedicated profile dirs under `daten/`, allowlist, separate downloads, isolation tests
    (local profile creation is A1; any login is not).
14. **Backups** — scheduled encrypted `pg_dump` + CAS manifest backup with measured RPO/RTO; WAL archiving config.
15. **Market distribution** — posting-window planner, localized caption variants, per-market experiments.
16. **Mission Control (read-only first)** — brands/jobs/publications/budget/alerts views on the existing loopback server.
17. **Schema migration for §3.1 gaps** (comments, experiments, lessons, edit_manifests, qa_reviews, generation_jobs, cost_entries,
    attribution_links, browser_profiles, auth_connections, trend_signals) under the existing RLS/FK conventions.

## 4. Implementations that genuinely need credentials / authorization (ranked)

1. **B4 Meta** — FB Page per brand in Business Portfolio, IG professional account, Meta app + App Review permissions → first live
   FB Reel and IG Reel, insights, comments, disclosure-route pilot (T10, T14, T21, T22).
2. **B3 brand + product truth** — legal owner, real product photos and real demo footage, prices, stock, fulfillment → everything
   commercial; without it the preflight correctly HOLDs.
3. **C1b operator action** — create the admin keychain and register the reviewer key (free, ~5 min); required before QA
   attestations mean anything.
4. **B2 Higgsfield API key + API credits + test cap** → T06/T24/T25, Prompt Lab real data.
5. **B1 Apify token + monthly cap + collection approval** → T01/T02/T03, Chase Heaven inventory.
6. **B5 Shopify store + private app + webhook secret**, plus a decision on public webhook ingress (tunnel/host) → T15/T26.
7. **YouTube** — Google Cloud OAuth client/verification + brand channel → T12.
8. **TikTok route decision** — Content Posting API audit or paid approved provider (approval) → T11; until then assisted only.
9. **LLM access** for semantic video labelling, hook/brief generation and critic — a local model needs a size/licence evaluation;
   any paid API needs approval.
10. **Consent to install a LaunchAgent** (local daemon at login) and a decision on a cloud worker for Mac-off operation.
11. **B6** training video files; **off-device backup destination**.

---

## 5. Verdicts

### (A) Technical readiness for a first single-store pilot — **NOT READY**

What must be true for spec §17's primary outcome (one brand × one product × one market × one platform, approved cost cap):
1. A supervised runtime executes the chain without Claude Code — **runner exists (f305f91, unsupervised, not started by anything) but has no growth
   handlers.**
2. Permitted research reaches the DB — **Apify start/paginate unimplemented; B1.**
3. A brief is produced from evidence and approved (human or staged autonomy) — **approval machinery yes; no generator.**
4. Media exists: rendered (Higgsfield) or owned footage edited — **no Higgsfield client (B2), no editing engine.**
5. Independent QA attestation by a registered reviewer — **mechanism yes; C1b + reviewer registration pending; no QA job.**
6. Authorized post + public readback on one platform — **FB Reels adapter + gate are the most mature code, but nothing calls
   `dispatch`, no token loading, no OAuth; B4.**
7. Performance/commerce observed — **insights fetch uncalled; no webhook endpoint or Admin client; B5.**
8. Next evidence-driven task auto-queued — **absent.**

Fastest credible pilot path: **Facebook Reels with owned footage** (avoids B1/B2): needs B3 + B4 + C1b from the user, and from
engineering items 1, 2, 3, 5, 9 (Meta part) of §3. Infrastructure underneath (gate, outbox, fencing, RLS, budget, CAS) is
genuinely strong at the local level; the gap is the missing engines and the glue between them, not the safety core.

### (B) Validated commercial production readiness — **FAR; no evidence yet**

- Gates at integration or live level: **0 of 27** (T01–T27). Real publications: 0. Real orders: 0. Real generated media: 0.
  Competitor Reels analysed: 0. Platforms with any adapter: 1 of 4 (fake-tested).
- Evidence required: T01–T22 each passed against real accounts with positive/negative/expiry/revocation/rate-limit/crash cases
  (spec §17.1); repeated single-brand cycles with mature 7d/30d metrics and reconciled orders; independent blind QA on real
  generated output with measured error rates; recovery and restore with measured RPO/RTO including media; then a controlled
  five-brand, four-platform cycle (T20) with known costs and no unresolved critical risk.
- EXT-003's 100 genuine paid orders/day and million-view reach remain unmeasured objectives; nothing in the codebase can yet
  produce a single order-attributed publication.
