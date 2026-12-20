# Live verification register — 2026-11-29

This register supersedes nothing: the 11-28 register stays unchanged. Row IDs match `requirement-matrix-2026-11-29.md`. Nothing is
LIVE_VERIFIED yet. Every row below still needs live evidence. Simulated accounts, posts, comments and orders (five-brand acceptance, soak) do
not count.

**Rules for every live test** (carried over from 11-28):
- Use authorized, brand-owned accounts only, under an approved spend cap.
- Store evidence under `evidence/pilots/<date>-<id>/`: ids, timestamps, readback JSON, usage or invoice.
- Use Keychain refs only.
- A row passes only on an **authoritative readback**, never on an HTTP 2xx alone.
- Stop at the first failed safety criterion.

## 0. Gate before any live row (in this order)

| Step | What | Who | Pass criteria |
|---|---|---|---|
| G-0.1 | **OPS-KC:** create the admin keychain, run `admin-keychain-migrate.ts` and `c1b-isolation-check.ts` | user (~5 min) | `pg/oge_operator`, `pg/oge_guardian`, `pg/oge_owner`, `guardian/decision-signer` are absent from the login keychain. The isolation check passes on the real keychain. |
| G-0.2 | Fix **H-NEW-1**: no operator pool in the worker | build | The worker process cannot open an `oge_operator` connection. The test asserts the role is refused. |
| G-0.3 | Fix **H-NEW-4**: Guardian daemon with real provider readbacks, in its own LaunchAgent or OS user | build + user | `guardian-signerd` attests a fake-provider account from a separate process. The worker holds no Guardian secret. |
| G-0.4 | Fix **H-NEW-2**: approver, reviewer and operator tooling | build | A release is signed and a QA attestation is issued from a CLI outside the worker. A quarantine is resolved through the CLI or API. |
| G-0.5 | Register the Guardian, the QA reviewer and the release approver per tenant | user | `evidence_signers` rows exist with the correct purposes. The private keys are in the admin keychain only. |
| G-0.6 | Fix **G5** (park human-needed HOLDs) | build | A HOLD never reaches DEAD_LETTER in a regression test. |

## 1. Order of live verification (single brand first)

| # | ID (matrix) | Capability | Exact live test | Credential / account / approval | Pass criteria |
|---|---|---|---|---|---|
| 1 | COMM-01..05, COMM-16 | Shopify orders lifecycle + Admin reconcile | Shopify test-mode order → partial refund → full refund → cancel. Re-deliver one webhook. Run `commerce_reconcile` over 7 days. | B5 store, custom app (`read_orders/products/inventory`), webhook secret, public-ingress decision | Each order is counted once. Refunds and cancels are reflected. The duplicate is ignored. Admin totals match the ledger with zero unexplained mismatch. Test orders are excluded from KPIs. |
| 2 | COMM-08, COMM-06 | Fees, FX | Read transaction fees. Place one order in a second currency. | B5 (+ Shopify Payments) | Fee fields are present or explicitly UNKNOWN. FX uses the rate valid at order time, with the source recorded. |
| 3 | RES-01, RES-03 | Apify client + paid-Actor gate | One `instagram-reel-scraper` run (≤50 items) with `maxTotalChargeUsd`. Then have a paid candidate approved through the operator role only. | B1 token + monthly cap; G-0.1 | Run id, build and input hash are stored. The ledger settles to Apify usage within 1 cent. A worker session cannot approve a paid Actor. |
| 4 | OAU-11, ACC-10, OAU-01..05 | OAuth apps + full lifecycle (Meta FB, Instagram Login, Google) | Register the apps with the exact redirect `http://127.0.0.1:55471/oauth/callback/<p>`. Consent with least scopes. Replay the state (must be refused). Force a refresh, then revoke in the provider UI. | B4 apps + client id/secret in Keychain | Tokens are in Keychain only, and the DB holds refs. Replayed state → `invalid_state`. Refresh writes a new version. Revoke → RECONNECT within one cycle. Reauth with a different identity → `subject_mismatch`, nothing stored. |
| 5 | OAU-06, ACC-04/05/07, ACC-11 | Discovery + Guardian-attested ownership | After consent, run `account_discovery`. The Guardian daemon reads `/me/accounts`, `channels?mine` and the IG user back. | B4 brand Page, IG Professional account, YouTube Brand Account channel; G-0.3 | Subject ids equal the real ids (Page id, IG user id, `UC…`). Owner evidence carries a Guardian attestation. A second brand binding the same subject is refused. |
| 6 | ACC-09, ACC-12 | Profile sync + health | Apply about/website/avatar/cover (FB) and description/keywords (YT). Edit one field manually outside OGE. Trigger a token-expiry window. | B4; B3 avatar/cover assets | The readback diff equals the intent. A manual edit is reported as drift and not overwritten. The health job (once scheduled) moves an expired or restricted account to HOLD/RECONNECT and opens a human task. |
| 7 | PUB-19, PUB-11 | Instagram Reel | Publish one Reel with `is_ai_generated=true` through the full chain: brief, operator approval, edit/QC, QA attestation, signed release, publish, reconcile. | B4 (`instagram_business_content_publish`); G-0.4/0.5 | Container → media id. The `is_ai_generated`, permalink and owner readback match. PUBLIC_VERIFIED. A second dispatch is impossible. The ledger and outbox each record exactly one effect. |
| 8 | PUB-10 | IG ambiguous reconcile | Kill the worker right after `media_publish`. | B4 | Same media id, no duplicate. If it is unresolvable it is quarantined and the operator resolves it with evidence. |
| 9 | PUB-21, PUB-07 | Facebook Reel + AI-disclosure route | 5 pilot Reels. The operator checks the label and confirms through the quarantine tool. | B4 Page (`pages_manage_posts`, `publish_video`) | The post id and permalink are on our Page. The observed disclosure is the expected one 5/5, and the route is VALIDATED. One disagreement suspends the route. Withdraw removes nothing automatically. |
| 10 | PUB-12 | IG→FB crosspost | Prove auto-share OFF with Guardian-attested `policy` evidence. Publish the same asset to IG and FB. | B4 (Accounts Center) | No duplicate on FB. Without the attestation, preflight HOLDs. |
| 11 | PUB-20, PUB-15 | YouTube Short | Set `OGE_YT_MADE_FOR_KIDS`/`OGE_YT_CATEGORY_ID`. Do a resumable upload with an interruption; `containsSyntheticMedia=true`. | B4 Google Cloud app (production status, not Testing), channel | The upload resumes in the same session. `videos.list` shows the channel, privacy and label. The watch URL is public. |
| 12 | PUB-13, PUB-14, PUB-17 | Rate limits, token expiry, stop in flight | Observe `x-app-usage` / BUC, the IG daily limit and YT quota. Publish with an expired token. Issue a brand STOP during an upload. | B4 | Local counters stay at or under the provider limits. An expired token gives `not_sent:auth` with no ambiguous state. No new effect after the stop epoch. |
| 13 | COM-01, CCE-01 | Comment ingestion IG/FB/YT | Webhook + poll on 3 own posts. One comment arrives by both routes. | B4 (`instagram_business_manage_comments`, `pages_read_engagement`, YT `youtube.force-ssl`) | Each comment is ingested once. The webhook signature is verified. A comment on a post of another account is QUARANTINED. |
| 14 | COM-05, CCE-02, PLR-01..04, PLR-06 | Fact-verified reply + product link | Answer one price question and one purchase-intent question with a link. Escalate a complaint. Attempt an injection comment. | B4 (`pages_manage_engagement`), B5 product truth, Anthropic key if the LLM path is on, plus YouTube users' express consent policy | The reply price equals the store price. The link host is the brand store and opens the right product. Injection gets no reply. The complaint goes to escalation, and criticism is never hidden. Link cooldown is honoured. An order with the link token is attributed to that publication only. |
| 15 | CCE-03 | Private reply window | One IG/FB private reply within 7 days, and one attempt outside the window. | B4 (`pages_messaging` / IG messages) | Inside the window: sent once. Outside: refused locally. |
| 16 | PLT-14, PLT-12 | Owned analytics, fixed age | `analytics_collect` at 1 h, 24 h, 48 h, 7 d for the pilot posts (IG, FB, YT). | B4 insights scopes (IG insights scope name UNVERIFIED) | Metric names are confirmed and the UNVERIFIED tags removed. Null stays null. Missed windows are recorded. |
| 17 | CRE-15, CRE-14, ACPT-04 | LLM gateway + semantic judge | Re-enter the Anthropic key. Run one `brief_draft` under a $1 cap. Measure the judge once on the still-blind v3 set. | Anthropic key + budget account + spend approval | Output is schema-valid. Cost settles from reported usage. Critic and judge reach S ≥ 0.70 on v3 without tuning, or the failure is recorded. |
| 18 | HF-01/04/06/07/09 | Higgsfield generation | Prime estimates. Run 3 image jobs and 2 i2v jobs with references. Cancel one queued job. Replay an ambiguous submit. Receive a signed webhook (once it is mounted). | B2 API key + credits + test cap; production adapter wired | `request_id` is persisted before the response. Outputs go to CAS as `ai_generated`. Settlement equals credits. The replay causes no second charge. |
| 19 | VIS-03/13/16/17, EDT-09 | Fidelity, benchmarks, QC on real renders | 10 benchmark specs × 2 models. 10 real renders plus 10 defective held-out clips. | B2, B3 | Fidelity agrees with a human on at least 90 % of shots. Defective clips are rejected. The false-reject rate is measured. |
| 20 | EDT-03/05/08 | Platform specs, loudness, music rights | One private upload per platform. One licensed track per platform. | B4, music licence decision | The platform accepts the upload. Safe-zone and loudness observations are recorded. No rights claim appears. |
| 21 | PUB-22, OAU-10, CCE-06 | TikTok via Business API | After the TikTok Business OAuth is built: Accounts API access approved, URL property verified. Publish one public video, reply to one comment. | TT-ACC, TikTok Business app, verified media host, Guardian-attested eligibility | The `share_id` → video id swap is verified. Own-brand and AI labels are observed publicly. At most 15 posts/day are enforced. The comment reply is visible. |
| 22 | OAU-08 | Facebook Page creation via API | Only if Meta allowlists the app. | META-AL | A Page is created and bound. Otherwise it stays assisted (expected). |
| 23 | CRE-09, LRN-05 | Experiment on real posts | A pre-registered two-arm experiment over at least 2 weeks. | B4 (+B5) | Decided only at maturity. A lesson is recorded. An adverse result rolls back. |
| 24 | LRN-08, ACPT-05, RT-03 | Unattended operation | Install the LaunchAgent (worker and Guardian, separately). Run 72 h on one brand. | OPS-LA + all of the above | No Claude Code prompts. The health file stays fresh. All stages run. Zero duplicate effects. Heap and connections stay flat. |
| 25 | MB-01, ACPT-01 | Five-brand live cycle | Five brands × at least 2 platforms for 7 days, after #24 succeeds. | All B items per brand | Isolation, budgets, exactly-once and fairness hold on real providers. Costs and results are reported. |
| 26 | SEC-08, SEC-09 | Backup/restore, real webhooks | Encrypted backup to an off-device target plus a restore drill. Real signed Shopify and Meta deliveries. | OPS-KC, a destination, public ingress | RPO and RTO are measured. Signatures are verified and replays rejected. |
| 27 | PLT-13 | FB `feed_targeting` effect | Paired posts with and without targeting. | B4 | The measured country-share difference is reported with its uncertainty. No guarantee is claimed. |
| 28 | RES-06..12, RES-16, RES-19, RES-09/10 | Research on real data | 7-day pilot. Chase Heaven inventory at a fixed cutoff. 300 human-labelled comments. 20 real reels analysed. | B1, B6 | Mappings are upgraded from `v0-unverified`. Precision and recall per intent are reported against a recall floor set beforehand. The inventory has a missing-list. |

## 2. Further rows needing live evidence (scheduled alongside the step named in "With")

| ID | Capability | Exact live test | Credential / approval | Pass criteria | With |
|---|---|---|---|---|---|
| ACC-01, ACC-13 | Chrome workspace + session recovery | Open the brand×platform workspace, log in, crash the browser, reopen | B4 login (human) | Session persists in the OGE profile only; personal profile untouched; lock blocks a second session | #5 |
| ACC-03 | Onboarding engine end to end | Run each plan on a real brand until `completed` | B4, G-0.3 | Fact steps completed only by the Guardian; assisted steps by the operator; resume after an interruption | #5 |
| ACC-06 | TikTok account connect (Business token) | Business OAuth consent + user readback | TT-ACC, OAU-10 built | Subject bound; token drives Business endpoints | #21 |
| ACC-07, ACC-08 | Page + Business Portfolio ownership | Read `/me/accounts` tasks + owner business | B4 Business Portfolio | Page id + owner business match; tasks CREATE_CONTENT/MODERATE/ANALYZE | #5 |
| ACC-14 | Provider-side revocation | Remove one permission in the provider UI | B4 | Next use → `not_sent:auth`, account RECONNECT, no write | #4 |
| ACC-15 | Regional research | One Apify run with a country proxy | B1 + proxy cost approval | Cost ≤ cap; country recorded; no account traffic through a proxy | #28 |
| RES-02, RES-05, RES-13 | Actor discovery, competitor discovery, scheduled research | Real store search; competitor set for brand 1; 7-day schedule | B1 | Candidates evaluated with measured null/dup/cost; competitor set reviewed by a human; schedules run unattended | #3, #28 |
| CRE-01, CRE-12 | Product truth + CTA→store visit | Real product claims with evidence; CTA click to store | B3, B5 | Only verified claims drafted; visit attributed | #14 |
| CRE-06, CRE-08 | Retention readback; one real LLM storyboard | Retention metric for pilot posts; one budgeted draft | B4; Anthropic key | Retention stored with definition; storyboard schema-valid, cost settled | #16, #17 |
| CRE-16 | Staged brief autonomy | 10 operator approvals → first Guardian auto approval with an attested review | G-0.1..0.5 | Auto approval verifies at preflight; forged row denied | #17 |
| VIS-01, VIS-05, VIS-11, VIS-14, VIS-16, VIS-17 | Compile→real model, library benchmarks, repair job, visual eval, benchmark specs, prompt-lab canary | Per-route compile on Higgsfield; 10 specs × 2 models; one repair job on a defective render; blind human rating | B2 + test budget | Cost per usable second, defect rate, rating recorded; canary only on measured improvement | #18, #19 |
| HF-05, HF-06, HF-07, HF-09 | Ledger vs invoice, cancel, replay, webhook | As in #18 | B2 | Ledger = invoice; 202→CANCELLED; no second charge; signed callback verified | #18 |
| EDT-07 | Watermark detection | Held-out labelled set (≥50 clips) | none (human labels) | False-accept / false-reject reported | #19 |
| EDT-08 | Music rights | One licensed track per platform | Licence decision | Licence bound to hash; no rights claim | #20 |
| PUB-05 | Media preparation | Real upload acceptance per platform | B4 | Accepted; specs marked verified | #20 |
| COMM-12 | Attribution | Order via an OGE code/UTM from a published post | B4 + B5 | DIRECT_VERIFIED for that publication only | #14 |
| COMM-14 | Store conversion | Connect a sessions source | B5 analytics scope | Conversion only for days with full session data, else UNKNOWN | #1 |
| VAL-03 | Contract fakes vs real fixtures | Capture real responses (with consent) and diff against every fake | B4, B5, B2, B1 | Every UNVERIFIED field confirmed or the adapter fixed | each step |
| PLT-04 | MCP external scoped caller | Connect an external MCP client with a tenant token | none | Only scoped read tools + stop reachable | #24 |
| CCE-04 | Ambiguous reply reconcile | Drop the response after a reply | B4 | Exactly one reply after readback | #14 |
| RSH-01 | Research UNVERIFIED items | Re-check each UNVERIFIED item during app review | B4 | Each item resolved in the research doc | #4 |
| PLR-05 | Destination health | Break a store URL | B5 | Destination FAIL; no link issued | #14 |
| RT-05, AUD-02 | Guardian attestation on a real account; real admin-keychain isolation | As G-0.1/G-0.3 | OPS-KC, B4 | Isolation check passes; attestation verifies | §0 |

## 3. Not testable live by design
- Username availability (OAU-09): no official API exists on any platform.
- Remote schedule cancel (PUB-23): only if provider scheduling is enabled.
