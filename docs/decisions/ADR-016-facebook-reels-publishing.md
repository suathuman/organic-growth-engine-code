# ADR-016 — Facebook Page Reels publishing (Extension 001 §3)

Status: accepted (2026-11-28) · Evidence level: REFERENCE_TESTED against a fake Graph (contract), **not live**.
Source facts: `docs/research/facebook-graph-api.md` (DOC_VERIFIED, developers.facebook.com, 2026-11-28).

## Decisions
1. **One gate, one delivery path.** `FacebookReelsAdapter` implements the shared `PublishAdapter`; Facebook gets no parallel
   security path. Platform facts live in `engines/publishing-engine/platforms.ts` (media rules, disclosures, caps, permissions).
2. **Graph v27.0 pinned** (latest 2026-11-04; ≥2-year support). Token only in `Authorization: OAuth …`, never in URLs;
   allowlisted hosts `graph.facebook.com`, `rupload.facebook.com`; redirects refused; Meta token formats redacted.
3. **Effect boundary = FINISH.** START + byte upload create only an unpublished container → any failure there is `not_sent`
   (provably nothing published; effect released for a later attempt under the same logical key). The container `video_id` is
   recorded durably (`outbox.remote_handle`) BEFORE upload/FINISH; a lost lease aborts before FINISH (fencing at the boundary).
4. **FINISH classification:** rate limit → not_sent(retryable, Retry-After/BUC honoured); auth/permission → not_sent(non-retryable,
   account → RECONNECT); invalid/policy/duplicate → REJECTED; network/5xx/unknown/2xx-without-success → **ambiguous → UNKNOWN_REMOTE,
   never retried**. Reconcile reads `GET /{video_id}?fields=status` by the recorded handle; a container that exists but was never
   published → UNRESOLVED (re-FINISH of the same container is plausible-safe but undocumented → not automated).
5. **Account proof on readback:** the reel must be listed in `GET /{page-id}/video_reels`; otherwise QUARANTINED.
6. **AI disclosure:** `is_ai_generated` is sent on FINISH. It is a self-claim that cannot be read back → a synthetic reel ends
   QUARANTINED for a human label check (never auto-"verified"). Non-synthetic reels verify automatically.
7. **Branded content:** `video_reels` has no `sponsor_id` → a paid-partnership manifest is DENIED on Facebook Reels.
8. **30 API-published reels / Page / rolling 24 h** enforced locally (preflight, account row locked FOR UPDATE).
9. **Scheduling is local.** Remote SCHEDULED exists (10 min–29 days) but cancel/reschedule of a scheduled reel is undocumented,
   so OGE dispatches at due time; cancellation before dispatch is always possible.
10. **No targeting by default.** `feed_targeting` is documented as a preference ("more likely to see") and `targeting` as a
    viewing restriction, both only on `/page/videos`; their effect on Reels is undocumented. They are not sent until an
    experiment (ADR-017) measures an effect via country breakdowns.
11. **IG → FB auto-share** is not readable via API → duplicate prevention relies on evidence-backed `account_links`; unknown = ON.

## Open (needs live evidence, B4)
App Review / Advanced Access for `pages_manage_posts`, `pages_read_engagement`, `pages_show_list` (+ possibly `publish_video`);
whether FINISH returns `post_id`; permalink retrieval; actual `is_ai_generated` UI effect; rupload behaviour on resume.
