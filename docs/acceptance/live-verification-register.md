# Live verification register — 2026-11-28

Every capability that still needs live verification. Row IDs match `requirement-matrix-2026-11-28.md`.

Rules for every live test:
- Use only authorized brand-owned accounts.
- Stay within an approved spend cap.
- Store evidence (ids, timestamps, readback JSON, invoice/usage) under `evidence/pilots/<date>-<id>/`.
- Never paste keys into chat or git. Use Keychain refs.
- A test passes only on an authoritative readback, never on HTTP 2xx alone.

**Preconditions for all rows:**
- **OPS-KC:** the operator creates the admin keychain and moves `pg/oge_operator|owner|backup|super` and `guardian/*` into it. The role boundary
  means nothing until this is done.
- **Reviewer + approver keys:** registered in `evidence_signers`.
- **Fixes in place first:** the open H1/H2/H3/H7/H8 items from matrix §B.

## 1. Accounts and onboarding

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-ACC-01 | Chrome workspace on a real platform | Open the dedicated workspace for brand 1 × Instagram, log in (human), close, reopen | B4 brand IG login (human-entered) | Session persists in the OGE profile dir only; the personal profile is untouched; lock prevents a second session |
| LV-ACC-04 | Google / YouTube Brand Account | Run `PLANS.youtube` end to end: create/select Brand Account, consent, readback `channels.list mine=true` | B4 Google account + Cloud OAuth client | `account_registry.provider_subject_id` = real channel id (UC…); no other brand holds it; run `completed` |
| LV-ACC-05 | IG professional account | Run `PLANS.instagram`; readback the IG user id + account type + linked Page | B4 IG Professional + Meta app | Account type BUSINESS/CREATOR read back; Page link matches brand Page |
| LV-ACC-06 | TikTok account | Run `PLANS.tiktok` on the chosen route; readback open_id | B4 TikTok business account + route | Subject id bound; no duplicate account created on an ambiguous first attempt |
| LV-ACC-07/08 | FB Page + Business Portfolio | Run `PLANS.meta_business` and `PLANS.facebook`; readback `/me/accounts` tasks + owner business | B4 Business Portfolio, Page, app with `pages_show_list`, `pages_read_engagement`, `pages_manage_posts` | Page id + owner business match; tasks include CREATE_CONTENT/MODERATE/ANALYZE; ownership evidence attested |
| LV-ACC-09 | Profile configuration | Apply bio/link/avatar/cover/username per platform (API where supported, assisted otherwise); then edit one field manually outside OGE | B4 accounts | Before/after readback equals the intended diff; a manual edit is detected as a conflict, not overwritten; audit has before/after |
| LV-ACC-10 | OAuth lifecycle | Consent with least scopes; force token expiry; refresh; revoke in the provider UI | B4 per provider | Refresh rotates `token_ref`; expired/revoked → route HOLD within one health cycle; reconnect never switches account |
| LV-ACC-11 | Ownership verification | Attempt to bind brand 2 to brand 1's Page/channel | B4 two brands | Refused (subject held by another brand); preflight denies unverified ownership |
| LV-ACC-12 | Health monitoring | Trigger a restricted/warning state if possible; otherwise observe token expiry | B4 | Health job raises a HOLD on affected routes and creates an operator alert |
| LV-ACC-14 | Permission revocation | Remove `pages_manage_posts` from the app | B4 | Next dispatch is `not_sent:auth`; account → RECONNECT; no write attempted |
| LV-ACC-15 | Regional research | One Apify run with a country proxy for a target market | B1 + proxy cost approval | Run cost settled ≤ cap; country parameter recorded; no account-access traffic through a proxy |

## 2. Research (Apify)

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-RES-01 | Apify client + budget | One `apify/instagram-reel-scraper` run (≤50 items) with `maxTotalChargeUsd` | B1 token + monthly cap | Run id, pinned build and input hash stored; all pages fetched with checkpoints; ledger settle = Apify usage ±1 cent |
| LV-RES-02/03 | Actor discovery + evaluation | Discover → evaluate 3 free candidates for TikTok/YT/FB reels with sample runs | B1 | Measured null-vs-zero, duplicate rate, cost/valid record; paid candidate stays `needs_approval` (operator role) |
| LV-RES-06..12 | Outliers, velocity, sounds, geo, success/failure, competitor discovery | 7-day pilot over 10 IG / 10 TikTok / 5 YT competitors | B1 + collection approval | Same-definition snapshots ≥2; insights cite stored rows; field mappings upgraded from `v0-unverified` after a sample check against native pages |
| LV-RES-09 | Timestamped multimodal analysis | Analyse 20 real competitor reels (permitted media) | B1 / B6 | Segments cover full decoded duration; human spot-check of 5 reels: scene cuts ±100 ms, OCR/transcript word error measured and reported |
| LV-RES-10 | Comment intent | Label 300 real comments (human) and compare | B1 | Precision/recall per intent reported; recall floor set beforehand (current held-out recall 0.27) |
| LV-RES-16 | Chase Heaven inventory + 7 videos | Fixed-cutoff inventory of all discoverable Reels; user-supplied files for the 7 videos | B1, B6 | Inventory count + missing list; FULL_AV only with decoded coverage without gaps + reviewer |
| LV-RES-19 | FB competitor intelligence | FB reels/posts/comments Actor sample | B1 | Mapping verified against native page; schema drift alarm tested |

## 3. Creative and LLM

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-CRE-15 | LLM gateway | One `brief_draft` with real insights on the real API under a $1 cap | `anthropic/api-key` (present) + spend approval | Schema-valid output; cost settled from reported usage; refusal path → human |
| LV-CRE-14 | Independent creative evaluation | Fresh blind v3 set (new author) + blind human rubric on 20 real drafts | none / human reviewer | Critic precision/recall/specificity on the blind set reported before any tuning |
| LV-CRE-16 | Staged brief autonomy | 10 operator approvals → first auto-approval with an attested independent review | OPS-KC, reviewer key | Auto approval verifies at preflight; a forged auto row is denied |

## 4. Production (Higgsfield)

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-HF-01 | Model catalog + estimate | Prime estimates for 3 documented models | B2 API key + credits | `/estimate/{model}` path/body confirmed; table updated |
| LV-HF-04 | Async generation | 3 image + 2 short i2v jobs with a reference image | B2 + test cap | request_id persisted before response; status polled to `completed`; outputs CAS-ingested as `ai_generated`; settle = credit usage |
| LV-HF-06 | Cancel | Submit then cancel while queued; cancel after start | B2 | 202 → CANCELLED, 400 after start → job continues and is settled |
| LV-HF-07 | Ambiguous submit | Drop the response after the POST (proxy) and replay with the same Idempotency-Key | B2 | Replay returns the same request_id, no second charge |
| LV-HF-09 | Webhook | Mount `/v1/webhooks/higgsfield`; receive a signed callback | B2 + public ingress | Signature verified; status monotonic |
| LV-VIS-16/17 | Benchmarks + Prompt Lab | 10 of the 108 specs × 2 models, blind human rating | B2 approved test budget | Cost per usable second, defect rate and human rating recorded; canary only on measured improvement |
| LV-VIS-03/13 | Product fidelity | Render a real product with reference-first routing; compare with `vision_qa.py` + a human | B2, B3 | Fidelity verdicts agree with the human on ≥90 % of shots or the threshold is recalibrated |

## 5. Editing and music

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-EDT-03/05 | Platform specs / loudness | Upload one edit per platform as private/draft | B4 | Platform accepts; observed safe-zone overlap and loudness normalisation recorded; specs marked verified |
| LV-EDT-07 | Watermark detection | Held-out labelled set (≥50 clips) | none | Measured false-accept/false-reject reported |
| LV-EDT-08 | Music rights | One licensed track per platform (Commercial Music Library / Sound Collection / YT Audio Library) | Licensing decision + account access | Licence record bound to file hash; platform shows no rights claim after publishing |
| LV-EDT-09 | Final QC on real generated media | QC on 10 real renders + 10 defective held-out clips | B2 | Defective clips rejected; measured false reject on good renders |

## 6. Publishing (four platforms)

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-PUB-19 | Instagram Reel | Publish one Reel with `is_ai_generated=true` | B4 IG app (`instagram_business_content_publish`) | Container → media id; `GET media?fields=is_ai_generated,permalink,owner` matches; PUBLIC_VERIFIED; second dispatch impossible |
| LV-PUB-10 | IG ambiguous reconcile | Kill the worker after `media_publish` | B4 | Fix e2e gap 3 first; reconcile resolves to the same media id without an operator |
| LV-PUB-20 | YouTube Short | Resumable upload with an interruption mid-file; `containsSyntheticMedia=true`, explicit privacy | B4 Google OAuth + channel | Upload resumes in the same session; `videos.list` shows channel id, privacy, processing, label; watch URL public |
| LV-PUB-21 | Facebook Reel + disclosure route (D3 §2) | 5 pilot Reels with the AI label, checked by an operator | B4 Page + app (`pages_manage_posts`, `publish_video`) | post_id/permalink on our Page listing; disclosure observed = expected 5/5 → route validated; a disagreement suspends it |
| LV-PUB-12 | IG→FB crosspost | Prove Accounts Center auto-share OFF (attested policy evidence), then publish the same asset to IG + FB | B4 | No duplicate on FB; HOLD when evidence is missing |
| LV-PUB-22 | TikTok | Decide the route (TikTok audit or approved paid provider); publish one post with own-brand + AI labels | B4 + paid-provider approval if chosen | Remote post id; labels observed publicly; native assisted fallback documented |
| LV-PUB-13 | Rate limits | Observe BUC / `x-app-usage`, IG daily limit and YT quota during the pilot | B4 | Local counters ≤ provider limits; Retry-After honoured |
| LV-PUB-14 | Token expiry during publish | Publish with an expired token | B4 | `not_sent:auth`, no ambiguous state |
| LV-PUB-17 | Emergency stop in flight | Brand STOP during an upload | B4 | No new effect after the stop epoch; in-flight effect reconciled and reported separately |
| LV-PUB-23 | Remote schedule cancel | Only if provider scheduling is enabled | B4 | CANCELED_CONFIRMED by readback or CANCEL_UNCERTAIN reported |

## 7. Community

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-COM-01 | Comment read IG/YT/FB | Sync own comments for 3 posts | B4 (`instagram_business_manage_comments`, `pages_read_engagement`, YT `force-ssl`) | All comments ingested once; webhooks verified |
| LV-COM-05 | Authorized reply + escalation | Reply to one product question; route one complaint/refund mention to escalation | B4 (`pages_manage_engagement`) | Reply idempotent and visible; escalation created; no private data in the reply |

## 8. Commerce

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-COMM-01..05 | Orders lifecycle | Real (or Shopify test-mode) order → partial refund → full refund → cancel; re-deliver a webhook | B5 store + custom app + webhook secret + public ingress | Order counted once; refunds/cancel reflected; duplicates ignored; test orders excluded |
| LV-COMM-08 | Fees / shipping | Read transaction fees from the Admin API | B5 | Fee fields present or explicitly UNKNOWN |
| LV-COMM-12 | Attribution | Order via an OGE attribution code/UTM from a published post | B4 + B5 | DIRECT_VERIFIED for that publication only |
| LV-COMM-14 | Store conversion | Sessions source connected | B5 analytics scope | Conversion computed for days with full session data, else UNKNOWN |
| LV-COMM-16 | Reconciliation | Admin backfill vs store totals over 7 days | B5 | Zero unexplained mismatch |
| LV-COMM-06 | FX | Multi-currency order | B5 | Converted at the rate valid at order time; rate source recorded |

## 9. Learning, analytics, operations

| ID | Capability | Exact live test | Credential / account | Pass criteria |
|---|---|---|---|---|
| LV-PLT-12/14 | Owned analytics + geography | Fetch FB Reel insights (and IG/YT once adapters exist) at 24 h/72 h/7 d | B4 (`read_insights`, YT Analytics scope) | Snapshots stored with metric definition; known/unknown country denominators |
| LV-PLT-13 | FB `feed_targeting` effect | Paired posts with/without targeting | B4 | Measured country share difference with uncertainty; no guarantee claimed |
| LV-CRE-09 / LV-LRN-05 | Experiment on real posts | Pre-registered 2-arm experiment over ≥2 weeks | B4 (+B5 for sales metric) | Decision only at maturity; lesson recorded; rollback on an adverse result |
| LV-LRN-08 | Unattended operation | LaunchAgent-installed runner for 72 h on one brand | OPS-LA + B-items | No Claude Code prompts; health file fresh; all stages run; zero duplicate effects |
| LV-MB-01 | Five-brand live cycle (T20) | After single-brand success, 5 brands × ≥2 platforms for 7 days | All B-items | Isolation, budget adherence, exactly-once, fairness on real providers; costs and results reported |
| LV-SEC-08 | Backup / restore | Encrypted backup to an off-device target; restore drill | OPS-KC + destination | RPO/RTO measured; manifest/AAD binding verified |
| LV-SEC-09 | Webhooks per provider | Real signed Shopify/Meta deliveries via public ingress | B4, B5 | Signatures verified; replay rejected |
