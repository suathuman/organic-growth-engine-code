# Instagram API with Instagram Login — Reels publishing contract (fetched 2026-12-02)

Scope: publish a Reel to an Instagram professional account that has **no linked Facebook Page** (host `graph.instagram.com`, Instagram User token,
permissions `instagram_business_basic` + `instagram_business_content_publish`). Complements `provider-contracts-2026-11-28.md` §1 (Facebook Login).
Adapter: `integrations/instagram/reels-iglogin.ts` (provider `instagram_login`, platform `instagram`), DEFAULT OFF.
Method: official Meta `.md` renderings fetched with plain HTTP GET (no browser, no login). Pages that returned only the JS app shell are listed as UNVERIFIED.

## 1. Sources actually read
| URL | Result |
|---|---|
| https://developers.facebook.com/documentation/instagram-platform/content-publishing.md | read (guide) |
| https://developers.facebook.com/documentation/instagram-platform/content-publishing/resumable-uploads.md | read |
| https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media.md | read (container create + list) |
| https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media_publish.md | read |
| https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-container.md | read |
| https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit.md | read |
| https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media.md | read (readback fields) |
| https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/error-codes.md | read |
| https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/get-started.md | read (`/me`, `/{ig}/media` on graph.instagram.com) |
| https://developers.facebook.com/documentation/instagram-platform/llms.txt | read (index) |
| https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/upload-media.md | **returned only the JS shell → UNVERIFIED** |
| `.../instagram-api-with-instagram-login/content-publishing(.md)`, `.../reference/...` under that folder | not served as text (shell) → not used |

## 2. Verified contract points (what the adapter relies on)
1. **Hosts/tokens/permissions** (guide + every reference page requirements table): Instagram Login = host `graph.instagram.com`, Instagram User access token, Business Login for Instagram, `instagram_business_basic` + `instagram_business_content_publish`. No Page needed (Page/PPA language applies to the linked-Page variants).
2. **Standard upload for Reels**: `POST /{ig-id}/media` with `media_type=REELS`, `video_url` (public URL; "We cURL the video using the passed-in URL, so it must be on a public server"), optional `caption` (≤2200 chars, ≤30 hashtags, ≤20 @tags), `share_to_feed`, `is_ai_generated`. The guide's example for `graph.instagram.com/v27.0/{id}/media` is a JSON body with `Content-Type: application/json`; host-generic examples use `Authorization: Bearer <ACCESS_TOKEN>`. Response `{"id":"<IG_CONTAINER_ID>"}`.
3. **Resumable upload is NOT available** on this login: guide ("`upload_type=resumable` … Only for apps that have implemented Facebook Login for Business") and resumable-uploads page ("available only for apps that have implemented Facebook Login for Business", hosts `graph.facebook.com` + `rupload.facebook.com`). → the adapter never sends `upload_type`/rupload; bytes reach Meta only via `video_url`.
4. **Container status**: `GET /{container}?fields=status_code,status` → `EXPIRED|ERROR|FINISHED|IN_PROGRESS|PUBLISHED`; when `ERROR`, `status` is an error subcode. Poll ≈1/min for ≤5 min. Container valid 24 h; ≤400 containers / 24 h.
5. **Publish**: `POST /{ig-id}/media_publish` with `creation_id` (JSON body example in guide) → `{"id":"<IG_MEDIA_ID>"}`. The response may also carry `config_issue` (`CAPTION_NOT_ATTACHED`, `USER_TAGGING_FAILURE`) = published with part of the request dropped ("treat them as a signal to reconcile rather than as an error").
6. **Publishing limit**: `GET /{ig-id}/content_publishing_limit?fields=quota_usage,config&since=<unix ≤24 h>` → `data[]{quota_usage, config{quota_total, quota_duration}}`; the page lists `graph.instagram.com` for Instagram Login. Docs conflict 100 vs 50 posts/24 h → adapter reads `config.quota_total` at runtime.
7. **AI label**: `is_ai_generated=true` at container creation, "available to both Instagram API with Facebook Login and Instagram Login"; readable as `is_ai_generated` on the media node ("Indicates if the media has an AI label").
8. **Partnership label** (`is_paid_partnership`, `branded_content_sponsor_ids`): Facebook Login only → a paid-partnership manifest is `not_sent`.
9. **Readback fields on IG Media** (Instagram Login column present): `id, media_type (reel → VIDEO), permalink, timestamp, owner, username, is_ai_generated, is_shared_to_feed`. `owner` = "Instagram user ID who created the media. Only returned if the app user making the query also created the media; otherwise `username` is returned instead".
10. **Not available on Instagram Login (reference text)**: `media_product_type` and `caption` are marked "Available for Instagram API with Facebook Login only" → the adapter never requests them in readback (an unavailable field could make every reconcile throw) and cannot prove "this is a Reel" or read the caption back.
11. **Listing**: `GET /{ig-id}/media` on `graph.instagram.com` (get-started); response `data[]{id}` + `paging.cursors` (no `next` shown). Time-based `since/until` is documented in the media reference (listed requirements there name Facebook-Login permissions only).
12. **Error codes** (error-codes page, subcode-first table identical to §1.5 of the 2026-11-28 contract). In a `video_url` flow `2207052` (media could not be fetched from URI) and `2207003` (download timed out) describe OUR hosting → the adapter returns `not_sent` (retryable), never `rejected`.
13. **Media specs** (Reels): MP4/MOV, H.264/HEVC, AAC, 23–60 fps, ≤1920 px wide, ≤15 min / ≥3 s, ≤300 MB, aspect 0.01:1–10:1.

## 3. UNVERIFIED (each FAILS CLOSED in the adapter)
| # | Point | Adapter behaviour |
|---|---|---|
| U1 | `is_ai_generated` accepted on `media_type=REELS` specifically (documented generically for container creation) | option `aiLabel:false` ⇒ synthetic manifest `not_sent`; label read back via `is_ai_generated`; missing echo ⇒ `synthetic:null` ⇒ reconcile QUARANTINED |
| U2 | `caption` field readable on Instagram Login (reference: Facebook Login only) | not requested in readback; ambiguous-publish resolution by caption is OFF (`captionResolutionUnverified`, env `OGE_IGLOGIN_CAPTION_RESOLVE=1`); even when ON a media without a returned caption never matches; no timestamp-only fallback ⇒ ambiguous publish THROWS ⇒ UNKNOWN_REMOTE |
| U3 | `media_product_type` (REELS) on Instagram Login | not requested; "is a reel" is not provable on readback (only `media_type=VIDEO`) |
| U4 | Which id `owner` carries under Instagram Login (`user_id` vs app-scoped `id`) | present-but-different owner = "not ours"; membership in `GET /{ig}/media` is required in every case |
| U5 | `limit` on `/{ig}/media`, and form of `paging.next` | `limit` not sent; `next` followed only on https `graph.instagram.com`, `access_token` stripped |
| U6 | JSON vs form body, `Bearer` vs `OAuth` for POSTs on this host | follows the guide's Instagram-Login JSON/Bearer examples; if Meta rejects the request (HTTP 400 / code 100 = class `invalid`) the outcome is a terminal REJECTED with nothing published (container/quota stage) — a wrong guess here costs a human look, never a post |
| U7 | Instagram-Login resumable upload page (`.../instagram-api-with-instagram-login/upload-media`) | page unreadable (JS shell); the Facebook-Login-only statements in §2.3 are what we rely on; adapter never uploads bytes |
| U8 | Meaning of numeric `status` subcode when `status_code=ERROR` | `not_sent container_error` non-retryable → human |
| U9 | Rate limits specific to Instagram Login | `quota_total` read at runtime; BUC header honoured via shared classifier |
| U10 | `content_publishing_limit` host for Instagram Login is listed on the page, but the sample request there uses graph.facebook.com | adapter uses graph.instagram.com; an `invalid` (code 100 / HTTP 400) answer ⇒ terminal REJECTED `quota_check:invalid:*`, auth/5xx/network ⇒ `not_sent`; either way nothing is published and no container exists |
| U11 | Whether Meta fetch honours our `<sha>.mp4` URL exactly once / not through redirects | requires immutable content-addressed hosting; probe before container (`media_url_content_mismatch`), TOCTOU after the probe is NOT closable from our side |

## 4. Deployment / plumbing findings (not changed by this work)
- Route key `instagram_login/instagram`, adapter `provider='instagram_login'`. `dispatch` throws unless `manifest.provider === adapter.provider`, and preflight requires a capability row with exactly that provider (`capability_binding_mismatch`). Nothing in code inserts capability rows → the operator/evidence step must create `capability_registry.provider='instagram_login'` (`capability_registry.provider` is plain `text NOT NULL` in 0001_core; the manifest schema requires `^[a-z0-9_-]{2,32}$`, `engines/publishing-engine/manifest.ts:52`, which `instagram_login` satisfies). The manifest's `provider` is copied from the capability row (`apps/worker/production-handlers.ts:242,260`), so the route is reachable once that row exists — there is no platform→provider map for the Scalpriva account and sign a scope whose `allowed_providers` contains it.
- The OAuth provider id for the connection stays `meta_instagram` (`defaultProviderFor('instagram')`); that id is NOT the publish route provider. OAuth tokens (stored under `token_ref`) are Instagram-Login tokens; the existing `meta/instagram` route sends them to graph.facebook.com and would fail with 190 — so a Scalpriva account must NOT get a `meta` capability.
- Still graph.facebook.com-only (not touched): `engines/analytics/instagram-insights.ts`, `integrations/instagram/comments.ts` / `community-graph` (insights, comment moderation). They need their own Instagram-Login variants before the account can be read back for analytics/community.
- Enabling: `OGE_IGLOGIN_PUBLISH=1`, `OGE_IGLOGIN_MEDIA_BASE=https://<operator media host>/<prefix>` (files must be served as `<sha256>.mp4`, public, immutable, no redirects), optional `OGE_IGLOGIN_CAPTION_RESOLVE=1` (U2).

## 5. Residual risks (not closable inside the adapter)
- **`config_issue` is remembered in process memory only** (`InstagramLoginReelsAdapter.issues`). Within one process a caption-less reel is read back as `failed` → QUARANTINED; after a worker restart between publish and reconcile the same reel reconciles as PUBLIC_VERIFIED (the caption cannot be read back on this login, U2). A durable fix needs `PublishAck` (delivery.ts) to carry a warning that reconcile persists — a cross-cutting change left to the owner of the delivery contract.
- **Account health side effect**: insights (`engines/analytics/instagram-insights.ts`) and community (`integrations/meta/community-graph.ts`) still send this account's Instagram-Login token to graph.facebook.com → error 190. `apps/worker/diagnosis.ts` classifies `190`/`:auth:` job failures as `auth` and moves the account to RECONNECT (bumps `permission_epoch`, pending approvals die); `publish-routing` then denies with `account_not_active`/`account_epoch_stale`. Not traced end to end whether those two paths surface as failed jobs; treat as a blocker until they are made Instagram-Login-aware or not scheduled for this account.
- The adapter cannot prove that what Meta fetches from the media URL equals what we probed (U11).
