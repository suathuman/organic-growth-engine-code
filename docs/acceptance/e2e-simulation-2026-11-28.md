# Five-brand end-to-end simulation + local capacity — 2026-11-28

Status of everything below: **SYNTHETIC / REFERENCE_TESTED at most** (real PostgreSQL, real Runner, real ffmpeg editing, real HMAC/Ed25519/RLS; every provider is a fake).
Nothing here is SANDBOX_VERIFIED or LIVE_VERIFIED. No network, credentials or spending.

## What ran
- `tests/e2e/five-brand-cycle.test.ts` (17 tests, all pass; ~1 min wall). Fixtures: `tests/fixtures/sim-{profiles,world,stages}.ts`, `sim-crash-worker.ts`.
  `OGE_DB=oge_test pnpm -s vitest run tests/e2e/five-brand-cycle.test.ts`
- `tests/e2e/publish-path.test.ts` (2-brand publish-path spike, kept), `tests/e2e/capacity-sim.test.ts` (tiny smoke), `scripts/capacity-sim.ts`.
- Evidence (timestamped, never overwritten): `evidence/runs/2026-11-28-e2e/` (`*-e2e-summary.json`, `*-edit-<brand>.json`, `media/*.mp4`, `capacity-*-{1,10,20}brands.json`).

One tenant, five brands: streetwear US/New_York (USD), fragrance-free skincare GB/London (GBP), kitchen tool DE/Berlin (EUR, German copy), dog harness CA/Toronto (CAD), camping stove brand-tz Australia/Sydney (AUD) with market **US** (see gap 1). Per brand: IG + YouTube accounts.
Chain (all through 2 parallel Runners): onboarding (30 assisted steps confirmed by the operator DB role, readback-verified) -> Apify research (fake) -> active insight -> brief (cites insight) + critic -> operator approval -> generation (fake provider, budget reserved/settled) -> ONE real 8 s edit per brand on local corpus clips + measured QC -> signed release -> publish -> reconcile PUBLIC_VERIFIED -> fixed-age snapshots -> Shopify webhooks (HTTP route, HMAC) incl. refund -> KPIs -> experiment -> lesson / insufficient data -> next-cycle plan + brief citing the result.

## Results per assertion group
| Group | Result | Notes |
|---|---|---|
| Pipeline S0–S8 | PASS | 43 publications (IG 38 incl. experiment wave, YT 5); 42 PUBLIC_VERIFIED, 1 held (gap 3) |
| A1 brand isolation | PASS | every `brand_id` table queried with each brand scope (>20 touched tables), FK/relation cross-checks, snapshots map to one brand, captions/prompts on every fake contain only own-brand marks |
| A2 differentiation | PASS | max cross-brand 3-gram similarity 0.074 (prompts) vs critic threshold 0.25; oracle shown able to fail (cloned draft -> `undifferentiated_across_brands`) |
| A3 budgets | PASS | reserved+settled <= limit on every account; probe brand (limit 40) accepted exactly 3 of 6 plans, the 3 refused never reached the provider |
| A4 exactly-once | PASS | remote IG medias / publish calls / YT videos / gen jobs == OGE records on every fake; outbox VERIFIED counts match; no duplicate publish job |
| A5 fairness | PASS | with a 400-job backlog on brand 1, the other brands were first served while 379 backlog jobs were still queued; per-brand p95 sim-job latency 0.29/0.74/0.29 s for brands 1-3 but ~42 s for brands 4 and 5 (their edits queued behind the 5 parallel renders; not starvation by the backlog, but a latency spread worth watching) |
| R1 recovery | PASS (with a finding) | 429 x3 absorbed + retried (8 POSTs, 5 remote jobs); ambiguous publish (lost response after effect) resolved inside `publish()` with one post; killed worker: see gap 3; stop: see R2 |
| R2 emergency stop | PASS | stopping one brand: its plan job stays QUEUED (0 attempts), its planned generation job is never submitted, zero new requests on its fakes, other brands completed; probe brand refused by budget |
| G next-cycle | PASS | plan numbers equal an independent DB re-measurement; job payload carries only `{cycle, planDay}`; brief cites `experiment` + `post_snapshot` + `research_insight`; family follows the measured result (better -> treatment, worse -> control); due time resolved per brand zone (offsets -300/0/60/-300/660) |

Ground truth recovered from the planted audience model: brand 1 +98 % (planted +100 %, `treatment_better`, established), brand 2 -46 % (planted -45 %, `treatment_worse`, refuted), brand 3 no detectable difference, brands 4/5 `insufficient_data` (recorded as hypothesis lessons).
DST checks (`resolveLocal`): NY 2027-03-14 02:30 gap -> shifted_forward -240; London/Berlin 2027-03-28 gaps; Toronto 2027-11-07 01:30 fold; Sydney 2027-04-04 02:30 fold (+660). One instant (2026-11-27T13:30Z) lands on 2026-11-28 only for Sydney in `commerceReport`.

## Wall-clock per stage (ms, last run)
onboarding 644 · research 153 · brief 159 · generation 5618 (includes 3 injected 429 + 2 s Retry-After) · edit 42361 (5 parallel real renders, 2 runners) · release+publish 5530 (43 publications) · snapshots 175 · orders 112 · learn 154 · next-cycle plan 151.

## Capacity (LOCAL orchestration on fakes — NOT provider capacity)
`tsx scripts/capacity-sim.ts --jobs 40 --runners 3` (3 runners x 4 concurrency, per-brand in-flight 2, budget limit = 80 % of demand; handler `cap_job` is defined in the script: reserve -> HTTP call to fake gen provider -> settle). Fresh tenant per scenario.

| Brands | Jobs | Throughput | p50 / p95 latency | Brand completion spread (max/min) | PG connections peak | Budget adherence | Failures/retries |
|---|---|---|---|---|---|---|---|
| 1 | 40 | 194 jobs/s | 134 / 163 ms | 1.0 | not sampled (run < 250 ms) | yes | 0 |
| 10 | 400 | 331 jobs/s | 695 / 1149 ms | 1.2 | 14 (pool 30) | yes | 0 |
| 20 | 800 | 249 jobs/s | 1883 / 3121 ms | 1.22 | 15 (pool 30) | yes | 0 |
Latency here is queue wait + trivial handler; the 1-brand figure is bounded by per-brand in-flight 2. Real generation instead goes through ONE tenant-level `generation_tick` with `LIMIT 200` and serial HTTP per job (`apps/worker/handlers.ts:78`) — a ceiling this script does not measure.

## Gaps / defects found (not patched; outside owned files)
1. **AU is not a market**: closed registry (`engines/global-market/markets.ts:4`, seed `migrations/0001_core.up.sql:30`); `brand_markets` FK and preflight `market_unknown` refuse it. Brand 5 therefore sells in US with brand/manifest zone Australia/Sydney (asserted: AU insert is rejected).
2. **No Runner handlers** for onboarding, briefs/critic, editing, release/approval, analytics ingest, commerce, learning, planning. Only research, generation_tick, publish (factory), reconcile, KPI snapshot exist (`apps/worker/handlers.ts`, `research-handlers.ts`); the sim supplies test-side handlers.
3. **Killed worker after an IG `media_publish` effect is not auto-resolved**: lease recovery correctly parks the job UNKNOWN_REMOTE (no re-dispatch, one remote post), but `reconcile` stays UNRESOLVED because `readbackByContainer` returns `found:false` for a PUBLISHED container (`integrations/instagram/reels.ts:183`); `resolveAmbiguous` (line ~141) is only used inside `publish()`. Operator reconciliation required. Safe, but the "ambiguous publish resolved by reconcile" claim holds only for the in-process timeout path.
4. **Adapter registries keyed by provider only** (`ADAPTERS` `handlers.ts:19`, used by `reconcile_publications` `:68`): five accounts need a routing wrapper (sim `RoutingAdapter`).
5. **Onboarding never produces an account**: `onboarding_runs.account_id` exists but `engines/account-lifecycle/onboarding.ts` never sets it nor creates `account_registry`/capability/scope rows; the sim bridge does it (`activateAccount`).
6. **`experiment` evidence refs are not validated** by `brief_guard` (`0023_research_pipeline.up.sql` ~192 validates only `research_insight`): a brief citing a non-existent experiment id was accepted (`facts.experimentRefUnvalidated=true`). No `lesson` kind exists.
7. **`post_snapshots` has no brand column** and a tenant-wide read policy (`0001_core.up.sql:485`); brand isolation holds only via external id -> publication mapping. `experiments.outcomes()` joins on `external_id` alone, so provider-id collisions across brands would mix outcomes.
8. **Fake fixtures not multi-account**: `fake-youtube.ts` has one constant channel id (`CHANNEL_ID`), `fake-instagram.ts` media ids start at the same counter per instance (`seq`) -> sim rewrites channel ids and advances counters.
9. **TikTok cannot be the second platform**: `preflight.ts:137` denies provider tiktok. FB as second platform needs evidenced-off `account_links` (crosspost) and its synthetic label is request-only; not exercised.
10. Insights from the fake Apify are **identical in mechanism** across brands (same planted "POV" pattern per handle); differentiation is asserted on briefs/prompts/hooks/creatives/plans only.
11. **Editing**: with 10 source clips Voltcoat's fast-hook edit failed the hard `cut_to_beat` QC (0.727 < 0.8, measured); with 14 sources all five passed. Edit QC is source-set sensitive.
12. Insights/KPIs `1d` window empty at maturity time; the plan reads the 30d window.

## Simulated vs real
Real: PostgreSQL + RLS + roles (operator/app/owner), Runner leasing/fencing/recovery, budget ledger, preflight/dispatch/reconcile gate with Ed25519 approvals/attestations, HMAC webhook ingress via Fastify, critic similarity, experiments statistics, resolveLocal, ffmpeg edit + QC on real clips (input only), a real SIGKILLed child worker.
Simulated: all provider endpoints (IG, YouTube, Apify, generation, Shopify payloads); capability status LIVE_VERIFIED, rights evidence and "independent" QA reviewer attestation (test key; no human reviewer; corpus clips are NOT cleared for publication); briefs/copy are **test-authored** (no generator exists); the fake generation PNG never feeds the edit (edit uses local clips); analytics values come from a deterministic planted model (no insights adapter for IG/YT); operator/human steps are scripted; research data are the fake's planted truth; orders are synthetic and dated relative to `verified_at`.
