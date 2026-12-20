# ADR-029 — New-account warm-up policy (publish governance + health watch)

Status: proposed (2026-12-03). **DESIGNED + REFERENCE_TESTED for the pure core only** (unit tests, no DB). The DB paths (preflight hook, planner shift, health watch,
wall read function) are written with integration tests that have **not been run** (they cannot run from a worktree). Nothing is LIVE_VERIFIED.
Numbering: requested as ADR-028, but ADR-028 is already taken by the proposal "console approve-all" (worktrees `approveall` / `approver`). This ADR is numbered 029; renumber on merge if the coordinator prefers.
Branch: `warmup2` (on top of `wp3`, which carries the planner stage `warmupStage` WARM-01 and the per-brand owner overrides). No migration.
Sources: `scalpriva/dokumente/AVRUPA_ISINMA_PLAYBOOK_2026-12-03.md` (evidence tags kept in `config/warmup-policy.json`), `code/CLAUDE.md`, ADR-023.

## Does this reverse ADR-023? No.
ADR-023 rejected "automated human-like engagement (warm-up)" as A4 / platform-terms. That stays rejected. This ADR governs **only what OGE itself publishes** on a
new account and **watches that account's health**. The word "warm-up" here means *restraint*, not activity.

## In scope
1. **Per-account phase** from the account age (the planner's own number: `floor(hours since account_registry.created_at / 24)`; account day N = age + 1):
   quiet days with no publishing (default 3), ramp caps per day (days 4-7: 1, 8-14: 2, 15-30: 3), minimum spacing (240 min), preferred posting windows in the **brand's**
   timezone (Scalpriva: CET), per platform, all in `config/warmup-policy.json` with `status` + `source` on every value.
2. **Content restrictions while warming**: no URL / bare domain, no sales or CTA phrases, no "link in bio" CTA (the manifest has no bio field, so this is a caption phrase check),
   no cure/guarantee health-claim wording, max hashtags. Enforced in preflight as HOLD codes with exact reasons (`warmup_caption_link:...`, `warmup_caption_cta:...`,
   `warmup_caption_bio_link_cta:...`, `warmup_caption_health_claim:...`, `warmup_caption_hashtags:count=6,max=5`, plus `warmup_quiet_period`, `warmup_daily_cap`,
   `warmup_min_spacing`, `warmup_outside_window`, `warmup_cooldown`, `warmup_policy_invalid`, `warmup_policy_missing_platform`). A missing/invalid policy fails closed.
3. **Planner**: the release step never plans a due time the gate would hold (`warmupAdjustDue`): preflight DENIES `stale_plan` after 6 h, so a quiet-day HOLD cannot simply wait.
4. **Health watch** (`warmup_health_watch`, every 30 min) over data OGE already collects: views per post vs the account's own median (mature 48 h snapshots, minimum sample),
   For-You / non-follower reach share (only if such snapshots exist: they do **not** today, so the rule reports `not_evaluable`, never 0), publish errors, restriction signals
   (open challenge, SUSPENDED/BLOCKED_POLICY transition, account health lost). On a breach: **slow down** (cadence x0.5 per level, phase pushed back 3 days per level, 72 h cooldown on a
   restriction signal; max 3 levels; one tightening per 72 h; tighten-only, expires with time), **raise a human task with evidence**. Never deletes, never stops the account, never changes lifecycle state.
5. **Command Wall field** "Isinma: gun N / faz / sonraki izinli paylasim / saglik" as a read function `warmupView(c, accountIds, now)` (no edit to `wall.ts`).

## Precedence with the owner override (wp3)
- An explicit owner override (`brand.owner_overrides`, wp3) **wins over the policy's default caps, spacing and slots**. Where there is no override, the policy default applies.
  Every HOLD code and every `warmup.decision` audit row names the source that applied (`src=owner_override` / `src=policy_default`).
- The owner may explicitly allow the **"Comment <KEYWORD> for the link" prompt** (override `community.keywordPromptPlatforms` + `linkKeywords`, from account day `cadence.fromAccountAgeDay`).
  The content gate removes exactly that prompt before checking and records `owner_override:comment_keyword_prompt:<KW>`; everything else in the caption (URLs, CTA, "link in bio",
  health claims, hashtags) is still held. Other brands keep the default HOLD. The DM link to commenters and the store-sellable condition stay in the community/DM layer (wp3) and are not touched here.
- The health watch never silently caps below an override: with an override, a measured warning (low views, errors, degraded health) **only alerts** (`warmup.alert` + human task).
  Only a **platform restriction/warning signal** the system can observe lowers the cadence below the override, audited as `warmup.slowdown` with `ownerOverride: true`, the breaches and the evidence.

## Explicitly rejected (and why)
- Automated likes, follows, comments, shares, scrolling, view/watch-time simulation, "human-like" browsing: A4 + platform automation rules (ADR-023). The playbook's manual-use days are a human's job, not the system's.
- Device-fingerprint, VPN, SIM or location tricks, account farms, new accounts to escape a restriction (ban evasion): A4.
- Auto-deleting or auto-editing posts on a restriction: the playbook's own protocol says stop, record, appeal (section 4.3); deletion is a human decision. The watch only slows and asks.
- Auto-appeals or any provider call from the watch: it reads OGE's own tables only.
- Loosening the gate for test fixtures: fixtures create established accounts (`created_at = now() - 120 days`) instead.

## State without a migration
Age = `account_registry.created_at` (same anchor as the planner, so both agree). Slow-down state = latest `warmup.slowdown` audit row per account (append-only, history kept);
alerts = `warmup.alert`; gate decisions = `warmup.decision`. `oge_app` has SELECT/INSERT on `audit_events` (0001). No row is ever updated or deleted.

## Relation to the planner stage (WARM-01, wp3): two layers, the lower cap wins in effect
`engines/warmup/phase.ts` is a **publish-side** calculator on the same age arithmetic; the planner's `warmupStage` (brief-side: how many BRIEFS to draft) is unchanged and still only labels the stage on the wall.
They are not one function, and their boundaries and caps differ, so the effective cadence is the lower of the two:

| account age (day N) | planner `warmupStage` (briefs/day, convert) | gate default (posts/day) | owner override (Scalpriva) |
|---|---|---|---|
| 0-2 (day 1-3) | setup: 0 | quiet: 0 | 0 |
| 3 (day 4) | early: 1 | 1 | 0 (starts at age 4 = day 5) |
| 4-6 (day 5-7) | early: 1 | 1 | 4 |
| 7 (day 8) | early: 1 (until age 7) | 2 | 4 |
| 8-14 (day 9-15) | building: 1 | 2 (to day 14) | 4 |
| 15-29 | ramp: 1 (TikTok 2), convert unlocks | 3 | 4 |
| 30+ | warm | gate day 31+: no policy limit | 4 |

Where there is no owner override the planner drafts fewer briefs than the gate would allow in some ages (and the gate is never looser than the playbook); with the override the gate uses the owner's number.
A unit test pins the shared boundary: gate phase `quiet` <=> planner stage `setup` for every age 0-40.

## One source of posting time (decision after the first DB rerun)
The planner already schedules every release in a brand-local window (brand `plan.window`, experiment arm, `defaultWindow`, or the owner slots). A second window list in the gate disagreed with it and held releases the
planner had scheduled. Now: **the planner/stagger/owner slot is the single source of posting time.** The gate keeps quiet days, cap, spacing, cooldown and the caption rules and does NOT check windows.
The policy `windows` apply only at planning time, as the default window of a warm-up account when the planner has no explicit window (`warmupAdjustDue`: `explicitWindow` false); with an explicit window or owner slots only quiet days/cap/spacing shift the due time, and the planner's own `reason` is kept.
The wall's "next allowed" uses the same rule.

## Spacing, graduation and HOLD handling (after the CI soak)
- **Graduated accounts:** past the policy's warm-up length (day 31+, shifted by a slow-down) the gate applies none of quiet days, cap, spacing or windows (unit-tested with 8 posts in a day).
- **Owner rhythm:** with a `brand.owner_overrides` document the policy spacing is not applied on dispatch times at all: the owner's slots/gap are enforced by the planner on due times and the owner cap bounds bursts. Four posts on the owner slots (day 5+) pass, a fifth is held by `warmup_daily_cap ... src=owner_override`.
- **HOLD never dead-letters:** a HOLD about WHEN (quiet period, cap, spacing, cooldown, window) DEFERS the publish job to the time the code names (clamped 1 min - 6 h, default 10 min), no attempt burned (same `defer` pattern as `not_due`). A HOLD about WHAT (caption restrictions, invalid policy) can never be cured by waiting, so the job ends FAILED_TERMINAL with the exact reason, visible to a human. The 6 h `stale_plan` DENIED still applies to a post that waited too long: it is re-planned, not published.

## Operational notes
- A HOLD from the gate is retried by the publish handler (`waitOnly`, backoff) like any HOLD; the planner shift (`warmupAdjustDue`) exists so a routine post is not planned into a HOLD. A late approval after the last window of a day can still push dispatch past the 6 h staleness limit (`stale_plan`): the post is then re-planned, not published.
- Under owner slots the gate does not enforce spacing on dispatch times (the slot allocator enforces the owner's gap on due times; dispatch jitter must not hold slot N+1).
- The `warmup.decision` ledger row is written only by the dispatch transaction (`recordWarmup`), never by the approver's read-only preflight. The hook is in `preflight`, not in wp5's `accountReadiness`, because the wall must not write.
- Windows are wall time in `brands.timezone`. For Scalpriva the playbook windows are CET: if the brand row is `Europe/London` (wp3 fixtures use it) every window is one hour off; set the brand timezone or adjust the windows (owner decision).

## Known limits
- Caption checks are lexical phrase/URL lists (UNVERIFIED lists); they cannot prove a caption is not salesy.
- Non-follower reach and For-You share are not collected; the official health signals (IG Account Status, TikTok Account check, YT Studio restrictions) are not API-readable. The watch sees only OGE-side signals.
- Windows are evaluated at dispatch time (`now`), the owner slots by the planner; there is no operator "release the brake" command yet (slow-downs expire with time).
- `created_at` is OGE row creation, not the platform account's real creation/activation.

## Wall wiring (to do after wp5 merges)
`engines/command-wall/wall.ts`, in `loadWall` after the `accounts` query: `const warm = await warmupView(c, accounts.map(a => a.id), now);` and in the card literal `warmup: warm.get(a.id) ?? null`;
add `warmup: WarmupCardField | null` to `AccountCard` (import from `../warmup/view.js`). Render `card.warmup.label` (or its parts) in `apps/console/public/app.js`.
