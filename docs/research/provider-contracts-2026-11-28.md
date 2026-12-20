# Provider contracts — official documentation snapshot (fetched 2026-11-28)

Purpose: exact, officially documented request/response contracts for adapter implementation and contract tests.
Method: WebFetch/WebSearch of official vendor documentation only. No API was called, no account created, nothing spent.
All "Fetched" dates below are **2026-11-28**. Text marked **[inference]** is our design note, NOT vendor documentation.
Anything not confirmed on an official page is listed in **UNVERIFIED** at the end of each section and in the global list (§7).

Caveat on method: pages were read through a summarising fetch tool; field names / enums were requested verbatim, but before
freezing a contract test, re-open the cited URL and copy the literal value.

---

## 1. Instagram Graph API — Reels publishing + comments

### 1.1 Login variants, hosts, tokens, permissions

| Variant | Host | Token | Login product | Publish permissions | Comment permissions |
|---|---|---|---|---|---|
| Instagram API with **Instagram Login** | `graph.instagram.com` | Instagram User token | Business Login for Instagram | `instagram_business_basic`, `instagram_business_content_publish` | `instagram_business_basic`, `instagram_business_manage_comments` |
| Instagram API with **Facebook Login** | `graph.facebook.com`, `rupload.facebook.com` | Facebook User / Page token | Facebook Login for Business | `instagram_basic`, `instagram_content_publish`, `pages_read_engagement` (+ `ads_management` or `ads_read` if user's Page role is via Business Manager) | `instagram_basic`, `instagram_manage_comments`, `pages_read_engagement` (+ same ads_* rule) |
| **Unified Login** | `graph.facebook.com`, `rupload.facebook.com` | Business Integration System User token | Facebook Login for Business | `instagram_basic`, `instagram_content_publish` | `instagram_basic`, `instagram_manage_comments` |

- App user needs an Instagram **professional** account (Business or Creator). Instagram Login does **not** need a linked Facebook Page; Facebook Login needs the IG account linked to a Page and the user able to perform admin-equivalent tasks (`MANAGE` or `CREATE_CONTENT`) on it.
- Access levels: Standard Access (default; only people with roles on the app) vs Advanced Access (needed to serve accounts you don't own/manage). **Advanced Access requires Meta App Review**; **Business Verification** required if Advanced Access is needed.
- If the linked Page requires **Page Publishing Authorization (PPA)** or 2FA, publishing fails until completed (UI action by the user).
- API version: guide examples use **`v27.0`** (placeholders `<LATEST_API_VERSION>`). Docs have moved to `developers.facebook.com/documentation/instagram-platform/...` (old `/docs/...` URLs still serve).
- Permission naming: old Instagram Login scopes `business_basic`, `business_content_publish`, `business_manage_comments`, `business_manage_messages` deprecated **2025-01-27**; use `instagram_business_*`.
- New (changelog 2025-12-03): media delete requires `instagram_manage_contents` (Facebook Login only).

### 1.2 OAuth (Instagram Login)
- Authorize: `GET https://www.instagram.com/oauth/authorize?client_id&redirect_uri&response_type=code&scope=<comma list>&state` (+ `enable_fb_login` default true, `force_reauth`). Code valid **1 hour, single use**; strip trailing `#_`.
- Short-lived token: `POST https://api.instagram.com/oauth/access_token` form: `client_id, client_secret, grant_type=authorization_code, redirect_uri, code` → `data[]{access_token, user_id, permissions}`. Short-lived = 1 hour.
- Long-lived: `GET https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret&access_token` → `{access_token, token_type:"bearer", expires_in}` (sample 5183944 s ≈ 60 days).
- Refresh: `GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token` — token must be long-lived, **≥24 h old, not expired**, user granted `instagram_business_basic`. New token valid 60 days. A token not refreshed within 60 days expires and cannot be refreshed (→ re-auth).

### 1.3 Reels flow

**Step A — create container** `POST /{ig-user-id}/media`

| Param | Rule |
|---|---|
| `media_type` | `REELS` (required) |
| `video_url` | public URL Meta fetches (required unless `upload_type=resumable`) |
| `upload_type` | `resumable` → omit `video_url`; response returns `id` (container) and `uri` |
| `caption` | ≤2,200 chars, ≤30 hashtags, ≤20 @mentions |
| `share_to_feed` | bool; true = Feed + Reels tab, false = Reels tab only (placement not guaranteed) |
| `cover_url` | public JPEG cover; overrides `thumb_offset` |
| `thumb_offset` | ms; default 0 |
| `audio_name` | rename audio (only once) |
| `collaborators` | ≤3 usernames |
| `location_id` | Page ID with location data (else `INSTAGRAM_PLATFORM_API__INVALID_LOCATION_ID`) |
| `user_tags` | usernames only for reels (no x/y) |
| `trial_params` | `{graduation_strategy: MANUAL | SS_PERFORMANCE}` (REELS only; added 2025-12-03) |
| `is_ai_generated` | `true` applies "AI info" label (added 2026-06-22; Facebook Login and Instagram Login). For carousels only on parent container — on children it errors. Readable via `GET /{ig-media-id}?fields=is_ai_generated` |
| `branded_content_sponsor_ids` / `is_paid_partnership` | ≤2 sponsors; Facebook Login only (2026-04-22) |
| `access_token` | required |

List/dict params must be percent-encoded.

**Step B — resumable upload (rupload)**
`POST https://rupload.facebook.com/ig-api-upload/<API_VERSION>/<IG_CONTAINER_ID>`
- Headers (local file): `Authorization: OAuth <ACCESS_TOKEN>`, `offset: 0`, `file_size: <bytes>`; body = bytes.
- Headers (hosted file): `Authorization: OAuth <ACCESS_TOKEN>`, `file_url: <public URL>`.
- Success: `{"success":true,"message":"Upload successful."}`. Failure: `debug_info{retriable, type (e.g. ProcessingFailedError), message}`.
- **Restriction:** the Content Publishing guide states `upload_type=resumable` is *"Only for apps that have implemented Facebook Login for Business"* and lists `rupload.facebook.com` only for FB-Login/Unified variants. → For Instagram Login, use `video_url` (public URL). **[inference]** treat resumable as unavailable on `graph.instagram.com` until tested.
- Upload is async; confirm via container `status_code`.

**Step C — poll container** `GET /{ig-container-id}?fields=status_code,status`
- `status_code`: `IN_PROGRESS` | `FINISHED` (ready) | `PUBLISHED` | `ERROR` (see `status` for error subcode) | `EXPIRED` (not published within 24 h).
- Also `copyright_check_status{matches_found, status: completed|error|in_progress|not_started}`.
- Guidance: poll ~once per minute, ≤5 minutes.

**Step D — publish** `POST /{ig-user-id}/media_publish?creation_id=<container id>` → `{id: <ig-media-id>}`.

**Step E — readback** `GET /{ig-media-id}?fields=...`
Fields: `id, media_type (reel → VIDEO), media_product_type (FB Login only; REELS), permalink, shortcode, timestamp, owner, username, media_url, thumbnail_url, caption (listed as FB Login only on reference page), like_count, comments_count, is_comment_enabled, is_shared_to_feed (reels), media_audio_type (MUSIC|ORIGINAL_SOUND), is_ai_generated, copyright_check_information.status, legacy_instagram_media_id`; FB Login only: `total_like_count, total_comments_count, total_views_count, reposts_count, saved_count, shares_count, boost_*`.
- `media_url` omitted (200 still returned) for videos with copyrighted/licensed audio, copyright-flagged, or reels with downloads disabled → fall back to `permalink`/`thumbnail_url` (changelog 2026-07-30).
- Update: `POST /{ig-media-id}?comment_enabled=true|false`. Delete: FB Login only, `instagram_manage_contents`.

**Listing** `GET /{ig-user-id}/media` — time-based pagination `since`/`until` (Unix), up to 10K most recent; stories excluded.

**Publishing limit** `GET /{ig-user-id}/content_publishing_limit?fields=quota_usage,config&since=<unix ≤24h>`
→ `data[]{quota_usage, config{quota_total, quota_duration}}`. Reference sample/limits: **quota_total 50, quota_duration 86400**.
**CONFLICT:** content-publishing guide says **100** API-published posts / 24 h moving window (carousel = 1), enforced at `media_publish`; its carousel section and the `content_publishing_limit` reference say **50**. → Adapter must read `config.quota_total` at runtime, never hard-code.
Other caps: ≤**400 containers** created per account per rolling 24 h; containers expire after 24 h.

### 1.4 Media constraints (Reels)
Container MOV/MP4 (MPEG-4 Part 14), no edit lists, moov atom at front · video HEVC or H.264, progressive, closed GOP, 4:2:0 · audio AAC ≤48 kHz, mono/stereo, 128 kbps · 23–60 FPS · max 1920 px horizontal · aspect 0.01:1–10:1 (9:16 recommended) · VBR ≤25 Mbps · **3 s – 15 min** · **≤300 MB**.
Cover: JPEG ≤8 MB, sRGB, 9:16 recommended (center 9:16 used; center 1:1 for feed). Media must be publicly reachable at publish time.

### 1.5 Errors
Envelope: `{"error":{"message","type","code","error_subcode","is_transient","error_user_title","error_user_msg","fbtrace_id"}}`.

Publishing-relevant codes (Instagram error-codes reference):

| HTTP | code | subcode | Meaning | Class |
|---|---|---|---|---|
| 400 | -2 | 2207003 | media download timed out | transient |
| 400 | -2 | 2207020 | media expired | new container |
| 400 | -1 | 2207001 | IG server error | transient |
| 400 | -1 | 2207032 | media creation failed | transient |
| 400 | -1 | 2207053 | unknown upload error | new container + retry |
| 400 | 1 | 2207057 | thumb_offset out of range | invalid media/param |
| 400 | 4 | 2207051 | activity restricted (spam suspicion) | policy |
| 400 | 9 | 2207042 | **daily publishing limit reached** | quota (retry next day) |
| 400 | 24 | 2207006 | media not found (perm/expired token) | auth/permission |
| 400 | 24 | 2207008 | container doesn't exist/expired | retry 1–2× over 30 s–2 min, then new container |
| 400 | 25 | 2207050 | IG account restricted | policy (user action in app) |
| 400 | 100 | 2207023 | unknown media type | invalid |
| 400 | 100 | 2207040 | >20 @ tags | invalid |
| 400 | 352 | 2207026 | unsupported video format | invalid media |
| 400 | 9004 | 2207052 | media could not be fetched from URI | invalid media / hosting |
| 400 | 9007 | 2207027 | media not ready for publishing | poll then retry |
| 400 | 36000–36004 | 2207004/5/9/10 | image size/format/aspect, caption too long | invalid |
| 403 | 200 | — | missing permission (ads_management) | permission |

Graph-wide throttling (rate-limiting page): `4` app limit, `17` user limit, `32` Page limit, `613` custom limit, **`80002` Instagram BUC limit**. Auth `190` (invalid OAuth token) appears in Page reference error tables. Instagram Platform BUC: calls/24 h = **4800 × impressions** of the professional account, per app+user pair; header `X-Business-Use-Case-Usage` (`call_count, total_cputime, total_time, estimated_time_to_regain_access` minutes, `type`). Platform header `X-App-Usage`. **No Retry-After documented** — use `estimated_time_to_regain_access`.

### 1.6 Comments
- `GET /{ig-media-id}/comments` — ≤50 per query, reverse-chronological, top-level only unless `fields=replies{...}`; cannot filter by timestamp. Fields: `id,text,timestamp` (+ `from{id,username}`, `hidden`, `like_count`, `parent_id`, `username`, `media{id,media_product_type}` on IG Comment).
- `POST /{ig-media-id}/comments?message=...` → `{id}`; not on live video.
- `GET|POST /{ig-comment-id}/replies` (`message` required) → `{id}`. Only top-level comments can be replied to; hidden comments cannot be replied to.
- Hide: `POST /{ig-comment-id}?hide=true|false` (media owner token) → `{"success":true}`; owner's own comments always display.
- Delete: `DELETE /{ig-comment-id}` → `{"success":true}` (doc inconsistent on creator vs media owner token).
- Since 2024-08-27 commenter `username` requires comments permission.

### 1.7 Idempotency / duplicate detection
- **No idempotency key** documented anywhere in the publishing flow.
- **[inference]** Ambiguous `media_publish` (timeout/5xx): (1) `GET /{container}?fields=status_code` — `PUBLISHED` means it went live; do NOT republish; (2) `GET /{ig-user-id}/media?since=<attempt ts>&fields=id,caption,timestamp,permalink` and match an embedded caption token; (3) compare `content_publishing_limit.quota_usage` before/after. Container IDs are single-use and expire 24 h.

### Sources (all fetched 2026-11-28)
- https://developers.facebook.com/docs/instagram-platform/content-publishing
- https://developers.facebook.com/documentation/instagram-platform/content-publishing.md
- https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media
- https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-container
- https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit
- https://developers.facebook.com/docs/instagram-platform/reference/instagram-media
- https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/error-codes.md
- https://developers.facebook.com/documentation/instagram-platform/changelog/
- https://developers.facebook.com/docs/graph-api/overview/rate-limiting
- https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/comments
- https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-comment
- https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-comment/replies
- https://developers.facebook.com/documentation/instagram-platform/reference/refresh_access_token
- https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/business-login.md
- https://developers.facebook.com/documentation/instagram-platform/overview
- (404) https://developers.facebook.com/docs/instagram-platform/error-codes

### UNVERIFIED (Instagram)
- Full parameter list for the resumable session-start request (guide truncated); whether rupload works with Instagram Login tokens.
- Which of 100 vs 50 posts/24 h is authoritative (docs conflict).
- Meaning of the numeric `status` subcode returned on `status_code=ERROR` beyond the table above; newer publishing errors announced 2026-09-28 (restricted accounts, caption length, hashtag/user-tag limits) — not read.
- Exact `instagram_business_*` permissions for `/replies` under Instagram Login (replies page lists FB-Login permissions only, incl. a typo `page_read_engagement`).
- Whether `is_ai_generated` is accepted on `media_type=REELS` specifically (documented generically for container creation).
- Instagram-Login-specific rate limits (rate-limit page doesn't cover them).

---

## 2. TikTok Content Posting API (Direct Post) + Display API

Base: `https://open.tiktokapis.com`. Auth: `Authorization: Bearer <user access token>`; `Content-Type: application/json; charset=UTF-8`.
Response envelope: `{"data":{...},"error":{"code":"ok"|<code>,"message","log_id"}}` — any `error.code` ≠ `ok` is failure.

### 2.1 OAuth
- Token: `POST https://open.tiktokapis.com/v2/oauth/token/` (`application/x-www-form-urlencoded`)
  - authorization_code: `client_key, client_secret, code (URL-decoded), grant_type=authorization_code, redirect_uri (exact match), code_verifier` (PKCE "required for mobile and desktop apps").
  - refresh: `client_key, client_secret, grant_type=refresh_token, refresh_token`.
  - Response: `access_token, expires_in, refresh_token, refresh_expires_in, open_id, scope (comma list), token_type: "Bearer"`.
- Lifetimes: **access token 2 hours**, **refresh token 180 days**. **Refresh tokens rotate** — always persist the newest; reusing a replaced one fails.
- OAuth error envelope: `{error, error_description, log_id}`; `error` ∈ `access_denied, invalid_client, invalid_grant (expired/revoked refresh), invalid_request, invalid_scope, unauthorized_client, unsupported_grant_type, unsupported_response_type, server_error, temporarily_unavailable`.
- Scopes: `video.publish` (Direct Post, creator_info), `video.upload` (inbox upload), `video.list` (Display API list).

### 2.2 Creator info — `POST /v2/post/publish/creator_info/query/`
Scope `video.publish`; **20 req/min per user token**.
`data`: `creator_avatar_url` (valid 2 h), `creator_username`, `creator_nickname`, `privacy_level_options[]`, `comment_disabled`, `duet_disabled`, `stitch_disabled`, `max_video_post_duration_sec`.
Errors: `spam_risk_too_many_posts`, `spam_risk_user_banned_from_posting`, `reached_active_user_cap` (returned with HTTP 200 + error.code), 401 `access_token_invalid`, 401 `scope_not_authorized`, 429 `rate_limit_exceeded`, 5xx.

### 2.3 Init — `POST /v2/post/publish/video/init/`
Scope `video.publish`; **6 req/min per user token**.
```
post_info: { title (≤2200 UTF-16 runes), privacy_level (required; one of creator_info options:
  PUBLIC_TO_EVERYONE | MUTUAL_FOLLOW_FRIENDS | FOLLOWER_OF_CREATOR | SELF_ONLY),
  disable_duet, disable_stitch, disable_comment (bool), video_cover_timestamp_ms (int32),
  brand_content_toggle (bool, paid partnership), brand_organic_toggle (bool, own business),
  is_aigc (bool, default false → "AI-generated" label) }
source_info: { source: FILE_UPLOAD | PULL_FROM_URL, video_url (PULL), video_size, chunk_size, total_chunk_count (FILE) }
```
Response: `data.publish_id` (≤64 chars), `data.upload_url` (FILE_UPLOAD only, ≤256 chars, **valid 1 hour**).

| HTTP | error.code | Class |
|---|---|---|
| 400 | `invalid_param` | invalid |
| 403 | `spam_risk_too_many_posts` | quota (per-creator daily cap) |
| 403 | `spam_risk_user_banned_from_posting` | policy, do not retry |
| 403 | `reached_active_user_cap` | quota (client daily active publishers) |
| 403 | `unaudited_client_can_only_post_to_private_accounts` | audit/permission |
| 403 | `url_ownership_unverified` | config (PULL_FROM_URL domain) |
| 403 | `privacy_level_option_mismatch` | invalid |
| 401 | `access_token_invalid` | auth expired → refresh |
| 401 | `scope_not_authorized` | permission → re-consent |
| 429 | `rate_limit_exceeded` | rate limit |
| 5xx | — | transient |

### 2.4 Upload (FILE_UPLOAD) — `PUT <upload_url>` (full URL incl. query)
Headers: `Content-Type: video/mp4|video/quicktime|video/webm`, `Content-Length: <chunk bytes>`, `Content-Range: bytes {first}-{last}/{total}`.
Chunk rules: chunk 5 MB–64 MB; final chunk may be up to 128 MB (absorbs remainder); `total_chunk_count = floor(video_size / chunk_size)`; files <5 MB → single chunk with `chunk_size = video_size`; files >64 MB must be chunked; 1–1000 chunks; **sequential order**.
Responses: **206** chunk accepted · **201** all received · 400 malformed/size mismatch · 403 upload_url expired · 404 no upload task · 416 Content-Range mismatch · 5xx retry chunk.
PULL_FROM_URL: URL must be HTTPS, no redirects, under a verified domain (DNS) or URL prefix; download times out 1 h after start.

### 2.5 Status — `POST /v2/post/publish/status/fetch/` body `{"publish_id": "..."}`
Scope `video.upload` or `video.publish`; **30 req/min per user token**.
`data`: `status`, `fail_reason`, `publicaly_available_post_id` (sic; int64 list; only when public and moderated), `uploaded_bytes`, `downloaded_bytes`.
Status: `PROCESSING_UPLOAD` · `PROCESSING_DOWNLOAD` · `SEND_TO_USER_INBOX` (upload/inbox mode) · `PUBLISH_COMPLETE` · `FAILED`.
fail_reason: `file_format_check_failed`, `duration_check_failed`, `frame_rate_check_failed`, `picture_size_check_failed` (invalid media) · `internal` (retryable) · `video_pull_failed`, `photo_pull_failed` (retry if URL valid) · `publish_cancelled` · `auth_removed` (revoked, no retry) · `spam_risk_too_many_posts` (quota) · `spam_risk_user_banned_from_posting`, `spam_risk_text`, `spam_risk` (policy, no retry).
Errors: 400 `invalid_publish_id`, 400 `token_not_authorized_for_specified_publish_id`, 401, 429, 5xx `internal_error`. Cancel errors include 400 `publish_not_cancellable` (cancel is best-effort).

### 2.6 Media constraints
MP4 (recommended)/WebM/MOV · H.264 (recommended)/H.265/VP8/VP9 · 23–60 FPS · 360–4096 px both dimensions · **≤10 min** via API (creator limit from `max_video_post_duration_sec`) · **≤4 GB**. Photos: WebP/JPEG, ≤1080p, ≤20 MB (photo init `POST /v2/post/publish/content/init/`).

### 2.7 Audit & UX requirements (Content Sharing Guidelines)
- **Unaudited clients:** all content `SELF_ONLY` (private); **up to 5 users per 24 h**; posting accounts must be private at posting time. Public posting requires passing TikTok's audit.
- All clients: 24-h active-creator cap (from audit application estimates) and per-creator cap **~15 posts/day** shared across all Direct Post clients.
- Mandatory UX: show creator nickname; re-fetch creator_info on render; privacy dropdown with **no default**; Comment/Duet/Stitch toggles off by default and greyed when disabled; commercial-content toggle off by default with "Your Brand" (→ "Promotional content") / "Branded Content" (→ "Paid partnership"); branded content cannot be `SELF_ONLY`; consent text (Music Usage Confirmation / Branded Content Policy) before publish button; content preview; **no promotional watermarks**; user may edit preset title/hashtags; **nothing sent before explicit user consent**; tell users processing may take minutes. → Fully unattended posting conflicts with these rules.

### 2.8 Readback (Display API)
- `POST /v2/video/list/?fields=...` scope `video.list`; body `{cursor (ms ts), max_count ≤20 (default 10)}` → `data{videos[], cursor, has_more}`; **public videos only**, newest first.
- Video object fields: `id, create_time, cover_image_url, share_url, video_description, duration, height, width, title, embed_html, embed_link, like_count, comment_count, share_count, view_count, is_aigc`.
- Rate limit: `/v2/video/list/`, `/v2/video/query/`, `/v2/user/info/` each **600 req/min** sliding window; 429 `rate_limit_exceeded`; no rate-limit headers documented.

### 2.9 Webhooks
- Generic: 200 required promptly, HTTPS, retries up to **72 h** exponential backoff, at-least-once (dedupe).
- Events page lists `authorization.removed` (content.reason 0–5: unknown, user disconnect, account deleted, age changed, banned, developer revoked), `video.upload.failed`, `video.publish.completed` (Video Kit), `portability.download.ready`. Common body: `client_key, event, create_time, user_openid, content (JSON string)`.

### 2.10 Idempotency / duplicates
- No idempotency key. `publish_id` is the handle; on ambiguous init (timeout) there is no documented lookup by client ref.
- **[inference]** Persist intent before init; after ambiguous init, do not re-init blindly — the creator's daily cap is small. Public readback via `video/list` only works for public posts (unaudited = private → invisible), so reconciliation for private posts is not possible via Display API.

### Sources (fetched 2026-11-28)
- https://developers.tiktok.com/doc/content-posting-api-reference-direct-post
- https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide
- https://developers.tiktok.com/doc/content-posting-api-reference-query-creator-info
- https://developers.tiktok.com/doc/content-posting-api-reference-get-video-status
- https://developers.tiktok.com/doc/content-posting-api-get-started
- https://developers.tiktok.com/doc/content-sharing-guidelines
- https://developers.tiktok.com/doc/oauth-user-access-token-management
- https://developers.tiktok.com/doc/oauth-get-a-user-access-token
- https://developers.tiktok.com/doc/oauth-refresh-a-user-access-token
- https://developers.tiktok.com/doc/oauth-error-handling
- https://developers.tiktok.com/doc/tiktok-api-v2-video-list
- https://developers.tiktok.com/doc/tiktok-api-v2-video-object
- https://developers.tiktok.com/doc/tiktok-api-v2-rate-limit
- https://developers.tiktok.com/doc/webhooks-events , https://developers.tiktok.com/docs/en/webhooks-overview

### UNVERIFIED (TikTok)
- Content-Posting webhooks `post.publish.complete`, `post.publish.publicly_available`, `post.publish.failed`, `post.publish.inbox_delivered`, etc.: only seen in a search-result snippet; payload schema not fetched.
- Webhook signature header/algorithm (`TikTok-Signature`) — not on fetched pages.
- Revoke endpoint (`/v2/oauth/revoke/`) URL/params — not fetched.
- Cancel endpoint path for in-progress publishes — not fetched.
- Whether brand_content_toggle/brand_organic_toggle are required vs optional (page shows no "optional" marker).
- Whether PKCE is required for server-side web apps.

---

## 3. YouTube Data API v3

Base: `https://www.googleapis.com/youtube/v3`; upload base `https://www.googleapis.com/upload/youtube/v3/videos`.

### 3.1 Auth
- OAuth 2.0 user consent (service accounts NOT supported → `401 youtubeSignupRequired`).
- `videos.insert` scopes (any): `youtube.upload`, `youtube`, `youtubepartner`, `youtube.force-ssl` (prefix `https://www.googleapis.com/auth/`). Comments insert/moderation: `youtube.force-ssl`.
- Refresh tokens become invalid when: user revokes; unused **6 months**; password change (Gmail scopes only); >**100 refresh tokens per Google Account per client ID** (oldest silently invalidated); time-limited grant ends; **project in "Testing" with External user type → refresh tokens expire in 7 days** (unless only name/email/profile scopes). Access token lifetime not stated on fetched page.

### 3.2 Quota (determine_quota_cost + videos.insert page)
- Default: **10,000 units/day** for most methods + separate buckets: **100 `videos.insert` calls/day** and **100 `search.list` calls/day**. Reset midnight Pacific Time.
- videos.insert page: *"Quota impact: 100 calls per day. A call to this method has a quota cost of 1 unit in the Video Uploads quota bucket."* (Revision history: 2025-12-04 cost ~1600 → ~100 units; 2026-06-01 videos.insert and search.list moved to own buckets.)
- Costs: videos.list 1 · channels.list 1 · commentThreads.list 1 · comments.list 1 · playlistItems.list 1 · videos.update 50 · commentThreads.insert 50 (page also notes snippet part +2) · comments.insert 50 · comments.setModerationStatus 50 · thumbnails.set 50.
- More quota requires the **YouTube API Services Audit & Quota Extension** form (compliance audit vs Terms of Service).
- Per-channel upload allowance separate from project quota → `400 uploadLimitExceeded`.

### 3.3 Unverified-project restriction — CHANGED
- Revision history **2026-11-02**: videos uploaded via `videos.insert` from unverified projects *"are no longer restricted to private viewing mode"* (reverses 2020-07-28 policy). videos.insert page and audit page: *"Videos uploaded from unverified API projects are not restricted to private viewing mode."* Default `privacyStatus` = `public` if unspecified (some creator settings default to private). → **Always set privacyStatus explicitly.**

### 3.4 Resumable upload
1. `POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status` with headers `Authorization: Bearer`, `Content-Length` (body), `Content-Type: application/json; charset=UTF-8`, `X-Upload-Content-Length: <file bytes>`, `X-Upload-Content-Type: video/*|application/octet-stream`; body = video resource JSON.
2. `200 OK` + `Location:` session URI (limited lifetime — start promptly).
3. `PUT <session URI>` with file bytes (Content-Length/Type matching).
4. `201 Created` + video resource = done. Resumable failures: no response / 500 / 502 / 503 / 504 → check status, backoff. 404 = session expired → new session from byte 0. Other 4xx = permanent.
- Status check: `PUT <session URI>`, `Content-Length: 0`, `Content-Range: bytes */TOTAL` → `308 Resume Incomplete` with `Range: bytes=0-N` (absent = nothing received); honour `Retry-After` if present. Resume: `Content-Range: bytes (N+1)-(TOTAL-1)/TOTAL`. Bytes must be contiguous.
- Chunked: every chunk except last a multiple of **256 KB** and same size; intermediate → 308; final → 201.
- Limits: **max 256 GB**, MIME `video/*`, `application/octet-stream`.

### 3.5 videos.insert body (writable)
`snippet.title` (≤100 chars), `snippet.description` (≤5000 bytes), `snippet.tags[]` (≤500 chars total incl. commas; tags with spaces count quotes), `snippet.categoryId`, `snippet.defaultLanguage`, `localizations.*`, `status.privacyStatus` (`private|public|unlisted`), `status.publishAt` (only when private), `status.selfDeclaredMadeForKids`, **`status.containsSyntheticMedia`** (realistic altered/synthetic disclosure; added 2024-10-30), `status.embeddable`, `status.license`, `status.publicStatsViewable`, `recordingDetails.recordingDate`, `paidProductPlacementDetails.hasPaidProductPlacement` (since 2026-11-16 no default false — set explicitly), `brandPartner` part (2026-07-07). Query: `part` (required), `notifySubscribers` (default true).
Errors: 400 `defaultLanguageNotSet, invalidCategoryId, invalidDescription, invalidFilename, invalidPublishAt, invalidRecordingDetails, invalidTags, invalidTitle, invalidVideoMetadata, mediaBodyRequired, uploadLimitExceeded`; 403 `forbidden, forbiddenLicenseSetting, forbiddenPrivacySetting`.

### 3.6 Readback
- `videos.list?part=status,processingDetails,snippet&id=<ids>` (1 unit). Owner-only parts: `fileDetails, processingDetails, suggestions`.
  - `status.uploadStatus`: `deleted|failed|processed|rejected|uploaded`; `status.failureReason`: `codec|conversion|emptyFile|invalidFile|tooSmall|uploadAborted`; `status.rejectionReason`: `claim|copyright|duplicate|inappropriate|legal|length|termsOfUse|trademark|uploaderAccountClosed|uploaderAccountSuspended`.
  - `processingDetails.processingStatus`: `processing|succeeded|failed|terminated`.
- `channels.list?part=id,snippet,contentDetails&mine=true` (1 unit; exactly one filter; `maxResults` 0–50). Errors 400 `invalidCriteria`, 403 `channelForbidden`, 404 `channelNotFound`.

### 3.7 Comments
- `commentThreads.list` (1): one of `allThreadsRelatedToChannelId | id | videoId`; `maxResults` 1–100 (default 20); `moderationStatus` `heldForReview|likelySpam|published`; `order` `time|relevance`; `pageToken`; `searchTerms`; `textFormat` `html|plainText`. Errors 403 `commentsDisabled`, 403 `forbidden`, 404 `videoNotFound`, …
- `commentThreads.insert` (50): `POST /commentThreads?part=snippet`, body `snippet.channelId, snippet.videoId, snippet.topLevelComment.snippet.textOriginal`. Errors 400 `commentTextTooLong`, 403 `ineligibleAccount`, …
- Reply: `comments.insert` (50) body `snippet.parentId, snippet.textOriginal`.
- `comments.setModerationStatus` (50): query `id` (≤50 ids), `moderationStatus` `heldForReview|published|rejected`, `banAuthor` (only with rejected) → **204**. Rejected cannot be set back to published.

### 3.8 Errors / classification
General: 403 `quotaExceeded` (quota), 403 `insufficientPermissions` (scope), 401 `authorizationRequired`, 401 `youtubeSignupRequired` (no channel), 403 `authenticatedUserAccountSuspended|Closed`, `channelSuspended` (policy), 400 `uploadLimitExceeded` (channel upload cap), 5xx (transient). Duplicate content surfaces post-upload as `rejectionReason=duplicate`.

### 3.9 Idempotency
- No idempotency key. **[inference]** Persist session URI; on ambiguity query status (PUT `bytes */TOTAL`) — a completed session returns the original 201 + video resource, which is the strongest dedupe signal. Fallback: list recent uploads (uploads playlist via `contentDetails.relatedPlaylists.uploads` + `playlistItems.list`) and match a title/description token.

### Sources (fetched 2026-11-28)
- https://developers.google.com/youtube/v3/docs/videos/insert
- https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol
- https://developers.google.com/youtube/v3/determine_quota_cost
- https://developers.google.com/youtube/v3/revision_history (first 100k chars)
- https://developers.google.com/youtube/v3/docs/videos
- https://developers.google.com/youtube/v3/docs/videos/list
- https://developers.google.com/youtube/v3/docs/channels/list
- https://developers.google.com/youtube/v3/docs/commentThreads/list
- https://developers.google.com/youtube/v3/docs/commentThreads/insert
- https://developers.google.com/youtube/v3/docs/comments/insert
- https://developers.google.com/youtube/v3/docs/comments/setModerationStatus
- https://developers.google.com/youtube/v3/docs/errors
- https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits
- https://developers.google.com/identity/protocols/oauth2

### UNVERIFIED (YouTube)
- JSON error envelope format (errors page does not define it); `rateLimitExceeded`/`userRateLimitExceeded`/`backendError` as videos.insert errors.
- `contentDetails.relatedPlaylists.uploads` field name (not spelled out on channels.list page).
- Access-token lifetime; Google OAuth app verification requirements for `youtube.upload` (sensitive-scope verification) — not fetched.
- Unit-cost discrepancy: videos.insert page says "1 unit in Video Uploads bucket"; Dec-2025 revision note says ~100 units. Treat the 100-calls/day bucket as binding.
- Shorts-specific constraints (duration/aspect) — not fetched.

---

## 4. Higgsfield API (developer API)

Official docs: **https://docs.higgsfield.ai** (index `https://docs.higgsfield.ai/docs/llms.txt`; console `https://console.higgsfield.ai`). Base URL: **`https://api.higgsfield.ai`**. (Third-party pages mention `platform.higgsfield.ai` — not present in current official docs. The Higgsfield MCP/web app is a separate product, not covered here.)

### 4.1 Auth
`Authorization: Key <KEY_ID>:<KEY_SECRET>` (not Bearer; server-side only). Legacy headers `hf-api-key` / `hf-secret` still accepted. Env names in examples: `HF_API_KEY_ID`, `HF_API_KEY_SECRET`. Invalid → `401 {"detail":"Invalid credentials"}`; disabled/expired key → 403 with `Cache-Control: no-store`.

### 4.2 Request lifecycle
- Submit: `POST https://api.higgsfield.ai/<endpoint-id>` (JSON body per model; headers `Content-Type: application/json`, optional `Idempotency-Key`, optional `Hf-Expires-After`; optional query `hf_webhook=<url-encoded https url>`).
- Submit response: `{status:"queued", request_id (uuid), status_url, cancel_url, expires_after}` — use returned URLs.
- Status: `GET /requests/{request_id}/status` → `RequestStatus{status (required), request_id (required), status_url, cancel_url, error (string|null), images[]{url}, video{url}, audio{url}, audios[]{url}, expires_at (date-time|null)}`; some ops also `zip/mov/jsx/fbx/ply`. 200 / 401 / 404.
- Status values: `queued` (cancelable) · `in_progress` · terminal `completed` · `failed` · `nsfw` (moderation) · `canceled`.
- Polling: start 2 s, ×1.5 with 0–0.5 s jitter, cap 10 s; per-model timeout (timed-out request → failed, not charged).
- Cancel: `POST /requests/{request_id}/cancel` → **202** empty (only while queued); **400** if started; 401; 404.
- Delete data: `DELETE /requests/{request_id}` → `200 {request_id, status:"deleted"}`; 409 if still running; 503 retry.

### 4.3 Models / capability discovery
- **No model-list API endpoint** documented (OpenAPI spec has none). Catalog is documentation (`/docs/models.md`: 84 entries, 17 image / 67 video) + console; availability is per account (unavailable model → 404/423/503).
- Documented schemas (verbatim from pages):
  - `POST /higgsfield-ai/soul/v2/standard` (image): `prompt` (req), `aspect_ratio` (`9:16|16:9|4:3|3:4|1:1|2:3|3:2`, default `1:1`), `resolution` (`720p|1080p`, default 720p), `enhance_prompt` (false), `custom_reference_id` (uuid of trained Soul ID), `custom_reference_strength` (0–1, default 1.0), `style_id` (uuid), `style_strength`, **`seed` (1–1000000; null invalid; random if omitted)**, `batch_size` (`1|4`).
  - `POST /bytedance/seedance-2.5/reference-to-video`: `prompt`, `image_urls[]` (1–30), `video_urls[]` (1–10), `audio_urls[]` (1–10) (≥1 reference array required; ≤50 total), `duration` (4–30, default 5), `aspect_ratio` (`16:9` default, `4:3|1:1|3:4|9:16|21:9`), `resolution` (`480p|720p` default `|1080p`), `bitrate_mode` (`high|standard`), `generate_audio` (default true). **No seed.** Public URLs only; `asset://` rejected. additionalProperties false.
  - `POST /wan/v2.6/image-to-video`: `prompt` (req), `image_url` (req), `seed` (−1…10000000), `duration` (`5|10|15`), `audio_url`, `resolution` (`480p|720p|1080p`), `multi_shots`, `prompt_extend`, `negative_prompt`. Input images may be resized to 1440 px max; last frame unsupported.
  - Supplementary OpenAPI (`/docs/openapi.json`, appears older): `/higgsfield-ai/soul/standard`, `/kling-video/v2.5-turbo/{pro|standard}/{image|text}-to-video` (`prompt, image_url, duration 5|10, cfg_scale 0–1, negative_prompt`), `/minimax/hailuo-2.3/standard/{image|text}-to-video` (`duration 6|10, prompt_optimizer`).
- Reference images: upload via `POST /files/generate-upload-url {content_type}` → `{public_url, upload_url, content_type, upload_headers}`; `PUT upload_url` with all `upload_headers` (no HF credentials); upload URL valid 1 h; types image/jpeg|jpg|png|webp|gif, audio/wav, video/mp4. Then pass `public_url` as `image_url`/`image_urls`.

### 4.4 Idempotency (documented!)
`Idempotency-Key`: 1–255 visible ASCII, UUID recommended. Same key + same endpoint/body/webhook/`Hf-Expires-After` → original `request_id`, no new charge (replay may say `queued`; read `status_url`). Same key + different params → **422**. Rejected-before-acceptance requests don't consume the key. Applies only to generation submissions. Retention window of keys not stated.

### 4.5 Webhooks
`hf_webhook` query param; endpoint HTTPS, respond 2xx within 10 s. Payload: `request_id, status (completed|failed|nsfw), error, expires_at, payload{images[]{url,content_type} | video{url,content_type} | audio}` (null on failure). Retries on network/5xx for up to **2 h**; 4xx not retried. Signing = **Standard Webhooks**: headers `webhook-id`, `webhook-timestamp`, `webhook-signature` (`v1,<base64>` list); HMAC-SHA256 over `{id}.{timestamp}.{raw body}` with base64-decoded secret (strip `whsec_`); reject >5 min skew; dedupe by `webhook-id`. Legacy `X-Webhook-Secret-Key` being retired.

### 4.6 Errors / limits / billing
- Envelope: FastAPI `{"detail": "<string>"}` (validation may return list). Every response has `X-Correlation-ID`.
- 400 invalid input · 401 creds · **403 insufficient balance** (no 402) · 404 not found/no access · 409 still running · 422 validation / idempotency conflict / bad `Hf-Expires-After` · 423 model temporarily blocked · **429** `account_queue_full` (body `code, retryable:true, limit, retry_after_seconds`) or endpoint limit, with **`Retry-After`** · 500 · 503 `admission_control_unavailable` / model not ready.
- Concurrency per account/model (console); over-limit requests queue; queue size = multiple of concurrency; full queue → 429, nothing charged. No remaining-capacity headers.
- Billing: pay-as-you-go balance; only successful generations charged; `failed`/`nsfw`/canceled-while-queued refunded; balance expires 1 year after top-up. **Cost**: `POST /estimate/{model}` (same params) → `{usd: "0.094"}`; **no cost field in status responses**.
- Retention: files 7 days after finish (`expires_at`), shorten via `Hf-Expires-After` ≥3600 s → download outputs immediately.

### Sources (fetched 2026-11-28)
- https://docs.higgsfield.ai/docs/llms.txt
- https://docs.higgsfield.ai/docs/api-reference/overview.md
- https://docs.higgsfield.ai/docs/authentication.md
- https://docs.higgsfield.ai/docs/quickstart.md
- https://docs.higgsfield.ai/docs/how-to/introduction.md
- https://docs.higgsfield.ai/docs/concepts/requests.md
- https://docs.higgsfield.ai/docs/concepts/polling.md
- https://docs.higgsfield.ai/docs/concepts/errors.md
- https://docs.higgsfield.ai/docs/concepts/rate-limits.md
- https://docs.higgsfield.ai/docs/concepts/billing-and-retention.md
- https://docs.higgsfield.ai/docs/concepts/file-uploads.md
- https://docs.higgsfield.ai/docs/concepts/idempotency
- https://docs.higgsfield.ai/docs/how-to/webhooks.md
- https://docs.higgsfield.ai/docs/api-reference/headers.md
- https://docs.higgsfield.ai/docs/api-reference/requests/get-request-status.md
- https://docs.higgsfield.ai/docs/help/faq.md
- https://docs.higgsfield.ai/docs/openapi.json
- https://docs.higgsfield.ai/docs/models.md , /docs/models/video-generation.md , /docs/models/image-generation.md
- https://docs.higgsfield.ai/docs/models/soul-2.md , /docs/models/soul-2/generate.md
- https://docs.higgsfield.ai/docs/models/seedance-2-5/reference-to-video.md
- https://docs.higgsfield.ai/docs/models/wan-2-6/image-to-video.md

### UNVERIFIED (Higgsfield)
- Exact `/estimate/{model}` path form for multi-segment endpoint IDs; estimate request/response beyond `usd`.
- Per-model schemas for Kling 3.0, Seedance 2.5 text/image-to-video, Soul ID training, etc. (only pages listed above were read).
- Idempotency-key retention window; concurrent same-key behaviour.
- Numeric rate/concurrency limits (account-specific, console only).
- Any content-provenance / AI-label metadata in outputs (none documented).

---

## 5. Apify API v2

Base `https://api.apify.com/v2/`. `/v2/acts/...` is **deprecated alias** of `/v2/actors/...` (still works). Auth: `Authorization: Bearer <token>` (recommended) or `?token=` (discouraged).

### 5.1 Run actor — `POST /v2/actors/{actorId}/runs`
`actorId` = ID or `username~actor-name`. Body = actor INPUT (Content-Type preserved).
Query: `timeout` (s), `memory` (MB, power of 2, ≥128), `maxItems` (caps pay-per-result charged items; doesn't limit output), `maxTotalChargeUsd` (cost cap), `restartOnError`, `build` (tag or number), `waitForFinish` (0–60 s), `webhooks` (base64 JSON array, ad-hoc), `forcePermissionLevel` (`LIMITED_PERMISSIONS|FULL_PERMISSIONS`).
Response **201** `data`: `id, actId, userId, actorTaskId, startedAt, finishedAt, status, statusMessage, buildId, defaultDatasetId, defaultKeyValueStoreId, defaultRequestQueueId, storageIds, options{build,timeoutSecs,memoryMbytes,diskMbytes,restartOnError,maxItems,maxTotalChargeUsd}, stats, usage, usageUsd, usageTotalUsd, pricingInfo, chargedEventCounts, accountedChargedEventCounts, eventUsage`.

### 5.2 Run status — `GET /v2/actor-runs/{runId}?waitForFinish=0..60`
Statuses: `READY` (initial) · `RUNNING`, `TIMING-OUT`, `ABORTING` (transitional) · terminal `SUCCEEDED`, `FAILED`, `TIMED-OUT`, `ABORTED`. Terminal runs can be **resurrected** (`maxTotalChargeUsd` must cover whole run).
Cost fields: `usageTotalUsd` (needs token; non-owners see event costs only for PPE actors), `usageUsd` (owner), `pricingInfo.pricingModel` ∈ `PAY_PER_EVENT|PRICE_PER_DATASET_ITEM|FLAT_PRICE_PER_MONTH|FREE`, `pricingInfo.pricingPerEvent.actorChargeEvents{eventTitle,eventDescription,eventPriceUsd|eventTieredPricingUsd}`, `chargedEventCounts`, `eventUsage`. First post-completion read may be preliminary — re-read after ~10 s.

### 5.3 Abort — `POST /v2/actor-runs/{runId}/abort?gracefully=true|false`
Graceful: sends `aborting` + `persistState`, force-stop after 30 s. No-op for already-terminal/aborting runs. Returns run object.

### 5.4 Dataset items — `GET /v2/datasets/{datasetId}/items`
Params: `format` (json default, jsonl, csv, html, xlsx, xml, rss), `clean` (= skipHidden+skipEmpty), `offset` (0), `limit` (no limit by default), `fields`, `omit`, `unwind`, `flatten`, `desc`, `attachment`, `view`, `skipHidden`, `skipEmpty`, `simplified`, `skipFailedPages`, … Response headers: `X-Apify-Pagination-Offset`, `X-Apify-Pagination-Limit`, `X-Apify-Pagination-Count`, `X-Apify-Pagination-Total`, `X-Apify-Pagination-Desc`. Other list endpoints paginate in body: `data{total,offset,limit,count,desc,items}`.

### 5.5 Store search — `GET /v2/store`
`limit` (default/max 1000; 100 with search), `offset` (ignored with search), `search`, `sortBy` (deprecated, ignored), `category` (comma list; unknown → 400), `username`, `pricingModel` (`FREE|PRICE_PER_DATASET_ITEM|PAY_PER_EVENT`), `allowsAgenticUsers`, `includeUnrunnableActors` (default false), `responseFormat` (`full|agent`), `includeInputSchema` (caps limit 10).
Items: `id, title, name, username, userFullName, description, categories, notice, badge, readmeSummary, pictureUrl, url, stats{totalUsers,totalRuns,totalUsers7/30/90Days,actorReviewRating,actorReviewCount}, currentPricingInfo{pricingModel, pricePerUnitUsd, unitName, tieredPricing…}, isVerified, isWhiteListedForAgenticPayments, inputSchema?`.

### 5.6 Actor detail — `GET /v2/actors/{actorId}`
`id, name, username, title, isPublic, isDeprecated, stats{…, publicActorRunStats30Days{ABORTED,FAILED,SUCCEEDED,TIMED-OUT,TOTAL}}, versions[], pricingInfos[] (current + historical; fields pricingModel, startedAt, apifyMarginPercentage, minimalMaxTotalChargeUsd, isPPEPlatformUsagePaidByUser, pricingPerEvent…), defaultRunOptions{build,timeoutSecs,memoryMbytes,restartOnError,maxItems,maxTotalChargeUsd,…}, taggedBuilds{latest:{buildId,buildNumber,finishedAt}}, exampleRunInput, actorStandby…`.
Input schema: `GET /v2/actor-builds/{buildId}` → `actorDefinition.input` (top-level `inputSchema`, `readme` deprecated). Build ID from `taggedBuilds.latest.buildId`.

### 5.7 Rate limits & errors
Global 250,000 req/min (per user / per IP). Per-resource default **60 req/s**; Run Actor / sync runs / dataset push **400/s**; KV record ops 200/s; queue ops 350/s; batch queue ops 35/s. Header `X-RateLimit-Limit`. 429 `error.type = rate-limit-exceeded`; backoff: start 500 ms, random in [D, 2D], double. Envelope `{"error":{"type","message","data?"}}`; types: `invalid-request`/`invalid-input`/`invalid-value` (400), `token-not-provided`/`invalid-token` (401), `insufficient-permissions` (403), `record-not-found` (404), `method-not-allowed` (405), `rate-limit-exceeded` (429). No idempotency key documented.

### 5.8 Webhooks
Events `ACTOR.RUN.CREATED|SUCCEEDED|FAILED|ABORTED|TIMED_OUT|RESURRECTED`, `ACTOR.BUILD.*`. Default payload `{userId, createdAt, eventType, eventData{actorId, actorRunId, actorTaskId?}, resource}`. Non-2xx → retry with exponential backoff (~1 min, 2, 4 … up to ~32 h, 11 retries); 2-min request timeout. Headers `X-Apify-Webhook`, `X-Apify-Webhook-Dispatch-Id`, `X-Apify-Request-Origin`. **No signature** — put a secret token in the webhook URL. May fire more than once → idempotent handler.

### 5.9 Pricing visibility
PPE: creator-defined events (e.g. `apify-default-dataset-item` per result); pay-per-result legacy; pay-per-usage = platform usage only. User spending cap `maxTotalChargeUsd` — never charged above it; actors may set `minimalMaxTotalChargeUsd`. Retention: 10 most recent runs kept indefinitely; older runs + default storages deleted per plan retention.

### Sources (fetched 2026-11-28)
- https://docs.apify.com/api/v2
- https://docs.apify.com/api/v2/act-runs-post
- https://docs.apify.com/api/v2/actor-run-get
- https://docs.apify.com/api/v2/actor-run-abort-post
- https://docs.apify.com/api/v2/dataset-items-get
- https://docs.apify.com/api/v2/store-get
- https://docs.apify.com/api/v2/act-get
- https://docs.apify.com/api/v2/actor-build-get
- https://docs.apify.com/platform/integrations/webhooks/events
- https://docs.apify.com/platform/integrations/webhooks/actions
- https://docs.apify.com/platform/actors/running/runs-and-builds
- Search-result excerpts (not full fetch): https://docs.apify.com/platform/actors/publishing/monetize/pay-per-event , https://docs.apify.com/actors/store
- (404) https://docs.apify.com/platform/actors/running/actors-in-store

### UNVERIFIED (Apify)
- Whether `X-Apify-Pagination-Total` is eventually consistent; max `limit` for dataset items.
- 403/404/402-style error statuses on run endpoint (page truncated at 100k chars).
- Auth requirement for `GET /v2/store`.
- Dedicated "default build" endpoint for input schema.
- Pricing-model details came from search snippets, not full page fetch.

---

## 6. Account onboarding — what is API vs UI-only

| Item | Finding | Source |
|---|---|---|
| Create Facebook Page via API | **Not generally available.** `/{user}/accounts` POST: *"You can only create a Page as a test user or if your app has been allowlisted by your Facebook representative."* Page reference: *"This is only available to select developers."* → **UI-only** for us. | graph-api/reference/user/accounts, graph-api/reference/page |
| Assign Page to business / system user | API: `POST /{page-id}/assigned_users` (`user`, `tasks` e.g. MANAGE, CREATE_CONTENT, MODERATE, ADVERTISE, ANALYZE); `POST /{business-id}/client_pages` (`page_id`, `permitted_tasks`) for another business's Page; business can claim Page via `owned_pages` (must already be Page admin). (From search excerpts of official pages — see UNVERIFIED.) | business-management-apis docs (search) |
| System users | Created by admin (system) user; Standard Access: 1 system user + 1 admin; Advanced: 10 + 1. Requires business-owned app, App Review for needed permissions, Standard Access to Marketing API to generate tokens. Tokens for Standard-access Marketing API apps "do not expire based on time". | marketing-api/system-users/overview, facebook-login/guides/access-tokens |
| Token lifetimes (Meta) | User short-lived ~1–2 h; long-lived ~60 days (`grant_type=fb_exchange_token`, server-side; expired cannot be exchanged); Page token from long-lived user token via `/{user-id}/accounts` has no expiry date (invalidated on conditions); IG Login tokens 1 h → 60 days, refreshable ≥24 h old. | get-long-lived, access-tokens, IG business-login |
| Instagram professional account conversion | No API documented; docs link to business.instagram.com/getting-started → **UI-only** (in-app). Linking IG to a Page, PPA and 2FA also user actions. | instagram-platform/overview |
| Create YouTube channel / Brand Account | **No API**: channels resource has only list/update; official guide sends user to WebView `https://m.youtube.com/create_channel?chromeless=1&next=/channel_creation_done`. Brand Account channel creation via YouTube UI (Help Center). Service accounts unsupported. → **UI-only / assisted.** | youtube/create-channel, YouTube Help 1646861 (search) |
| TikTok Business account | Switching is in-app (Settings and privacy → Account → Business/verification). No developer API found. → **UI-only.** | support.tiktok.com, ads.tiktok.com help (search only) |
| TikTok public posting | Requires TikTok app **audit**; before audit SELF_ONLY, ≤5 users/24 h. | content-sharing-guidelines |
| Meta Advanced Access | App Review + Business Verification required. | instagram-platform/overview |
| YouTube higher quota | Audit & Quota Extension form. | quota_and_compliance_audits |

**[inference] Assisted-workflow design:** human performs: Page creation, IG→professional conversion + Page link + PPA/2FA, YouTube channel / Brand Account creation, TikTok business switch, every OAuth consent; TikTok post confirmation UX (consent, privacy choice) must be shown to a human. System automates: token exchange/refresh, asset assignment via Business Management API (once Page exists and user is admin), publishing, readback, comments.

### Sources (fetched 2026-11-28)
- https://developers.facebook.com/docs/graph-api/reference/page/
- https://developers.facebook.com/docs/graph-api/reference/user/accounts/
- https://developers.facebook.com/docs/marketing-api/system-users/overview
- https://developers.facebook.com/docs/facebook-login/guides/access-tokens
- https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived
- https://developers.facebook.com/documentation/instagram-platform/overview
- https://developers.google.com/youtube/create-channel
- Search excerpts only: https://developers.facebook.com/docs/graph-api/reference/page/assigned_users/ , https://developers.facebook.com/docs/business-management-apis/business-manager/guides/on-behalf-of/ , https://support.google.com/youtube/answer/1646861 , https://support.tiktok.com/en/using-tiktok/growing-your-audience/switching-to-a-creator-or-business-account , https://ads.tiktok.com/help/article/switch-to-tiktok-business-account

### UNVERIFIED (onboarding)
- Business Management API asset-assignment params (`assigned_users`, `client_pages`, `owned_pages`) — from search excerpts, pages not fully fetched.
- System-user token expiry options (never vs 60-day) — not on fetched page.
- Meta 90-day data-access expiration — not on fetched page.
- Google Brand Account / TikTok Business switch steps — search excerpts only.

---

## 7. Global UNVERIFIED / could-not-fetch list
1. `https://developers.facebook.com/docs/instagram-platform/error-codes` → 404 (used `/documentation/.../reference/error-codes.md` instead).
2. `https://docs.apify.com/platform/actors/running/actors-in-store` → 404.
3. Instagram: resumable session params; rupload with Instagram Login; 100 vs 50 publish cap conflict; `is_ai_generated` on REELS specifically; 2026-09-28 new publishing errors; IG-Login rate limits.
4. TikTok: `post.publish.*` webhook payloads; webhook signature; revoke + cancel endpoints; PKCE for web apps; brand toggles required-ness.
5. YouTube: error JSON envelope; `relatedPlaylists.uploads` name; access-token lifetime; OAuth sensitive-scope verification; insert unit-cost discrepancy; Shorts constraints.
6. Higgsfield: estimate path for multi-segment IDs; most per-model schemas; idempotency retention; numeric limits; AI-provenance metadata.
7. Apify: pagination total consistency; full error-status list; store auth; pricing docs (snippets only).
8. Meta Business Management asset assignment, system-user token expiry, 90-day data access; Google Brand Account and TikTok business-switch steps (search only).
