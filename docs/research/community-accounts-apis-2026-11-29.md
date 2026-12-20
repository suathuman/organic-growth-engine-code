# Community & Account APIs — official-doc research (2026-11-29)

Scope: what OGE can do officially for comments, DMs, publishing, profile, page/account creation and OAuth on Meta (Facebook Pages, Instagram), YouTube, and TikTok.
Method: read-only reading of official docs only. No APIs were called, no accounts were created, no money was spent.
Every claim cites a source ID `[Sx]`. All sources were fetched **2026-11-29**. Anything not found in a fetched page is marked **UNVERIFIED**.
Note: TikTok `business-api.tiktok.com/portal/docs/*` pages are rendered client-side. WebFetch returned only the title, so they were read as rendered text in a browser tab (read-only, no login).

Verdict legend: **USABLE_WITH_STANDARD_APP_REVIEW** · **NEEDS_ALLOWLIST_OR_PARTNER** · **NOT_AVAILABLE** · **UNVERIFIED**

---

## 0. The three explicit answers

1. **Can OGE create a Facebook Page via API?** In practice, **no**. `POST /{user-id}/accounts` exists (params: `name` required, `category_enum`, `about`, `picture`, `cover_photo`). It needs a User token with `pages_manage_metadata` + `pages_show_list`. But a Page can only be created **"as a test user"** or **"if your app has been allowlisted by your Facebook representative."** [S20] → **NEEDS_ALLOWLIST_OR_PARTNER**. Test-user Pages are sandbox-only. Real Pages must be created by a human in the Facebook UI, then connected through OAuth.
2. **Can TikTok Business accounts be published to without the Direct Post audit restriction?** **Yes, through the TikTok API for Business Accounts API.** `POST https://business-api.tiktok.com/open_api/v1.3/business/video/publish/` "publish[es] a **public** video post to an owned TikTok Account" [S3]. Photos go through `/business/photo/publish/` [S6]. This is a separate product from the developers.tiktok.com Content Posting API, where unaudited clients are limited to `SELF_ONLY` and 5 users per 24h [S11]. It has its own gates:
   - Since 2026-03-20, an **Accounts API Access Application Form** is required for a new app or a scope increase that includes "TikTok Accounts" [S1].
   - Only permitted uses are allowed ("owned accounts" of brands/creators) [S1].
   - Video URLs must be on a **verified URL property** [S3].
   - Limits: 6 posts/min and 15/day per account [S3].
   - Not available through standard Social MCP auth (publishing tools are excluded) [S5][S6].

   Verdict: **NEEDS_ALLOWLIST_OR_PARTNER** (application/review gate). It is not an audit of the Content Posting type.
3. **Allowed comment/message automations** (details in §5):
   - **IG:** public reply/hide/delete via API. **Private reply** = 1 DM per comment, within **7 days** of the comment. Follow-ups only if the user answers, then within 24h [S30][S31]. IG Live private replies are possible only during the broadcast [S30].
   - **FB Page:** public comment reply (`pages_manage_engagement`) [S21]. **Private reply** = 1 Messenger message within **7 days** of the post/comment. Further messages only after the user replies, inside the 24h window [S22].
   - **Messenger/IG DM:** 24h standard window, or up to 7 days for Click-to-Messenger/Direct-ad conversations. `HUMAN_AGENT` tag gives 7 days for manual replies only [S23][S24]. Bots must disclose automation where the law requires it and must answer within 30s [S23].
   - **YouTube:**
     - Replies (`comments.insert`, 50 units) and top-level comments (`commentThreads.insert`, 50 units) are allowed [S40][S41].
     - Automating comments needs the user's "prior, specific, and express consent". Spam is banned [S45].
     - Links in **Shorts** comments are not clickable. Clickable links in long-form content need advanced-features access [S46].
   - **TikTok:**
     - Public comment reply/hide/like/delete on owned videos (Accounts API) [S4].
     - DMs: up to **10 messages per 48h** after each user message [S7].
     - "Comment-to-Message" direct reply to a high-intent comment is allowed within **48h**, only for accounts registered in **US/VN/ID/TH** [S7].
     - DMs are not available for accounts signed up in the **EEA/CH/UK** [S9].
   - **Links in replies:** no explicit link rule was found for Meta/TikTok comment endpoints → **UNVERIFIED**.

---

## 1. Meta — Facebook Pages

| Capability | Endpoint / method / key params | Permissions & token | Review / eligibility | Limits | Verdict |
|---|---|---|---|---|---|
| **Create Page** | `POST /{user-id}/accounts`: `name` (req), `category_enum`, `about`, `picture` (URL), `cover_photo` [S20] | User token + `pages_manage_metadata`, `pages_show_list` [S20] | Only test users, or apps "allowlisted by your Facebook representative" [S20] | — | **NEEDS_ALLOWLIST_OR_PARTNER** |
| **List managed Pages / get Page token** | `GET /{user-id}/accounts`. A long-lived Page token comes from a long-lived User token (`{app-scoped-user-id}?accounts`) [S25] | `pages_show_list` (UNVERIFIED for read; the read section was not explicit [S20]) | Requester needs a role on the Page [S25] | — | USABLE_WITH_STANDARD_APP_REVIEW |
| **Reply / comment** | `POST /{object-id}/comments`: `message`, `attachment_url` / `attachment_id` / `attachment_share_url` / `source` [S21] | `pages_manage_engagement`. Page token from someone who can do the MODERATE task [S21] | App Review (use case + screencast) [S27]. `@[page-id]` mentions need separate review [S21] | Pages BUC: 4800 × engaged users per 24h [S28] | **USABLE_WITH_STANDARD_APP_REVIEW** |
| **Read comments** | `GET /{object-id}/comments` (`filter=stream`, `order`). Returns empty data with a User token on Post/Photo/Video nodes. Commenter info is limited [S21] | Same as reading the parent object [S21] | — | as above | USABLE_WITH_STANDARD_APP_REVIEW |
| **Hide/delete comments** | UNVERIFIED (not on the fetched pages) | `pages_manage_engagement` covers "create, edit and delete comments" [S27] | — | — | UNVERIFIED (endpoint detail) |
| **Comment webhooks** | Page webhook field `feed`. Payload includes `comment_id`, `parent_id`, `message`, `from`, `item`, `verb`. Comments on Ad Posts are included, Ad Posts themselves are not [S26]. Other fields: `mention`, `messages`, `message_echoes` … [S26] | `pages_manage_metadata`, granted by an admin with MODERATE [S26] | — | Like notifications only for Pages with fewer than 10K likes [S26] | USABLE_WITH_STANDARD_APP_REVIEW |
| **Private reply (Messenger)** | `POST /{page-id}/messages` with `recipient: {comment_id}` (or `post_id`) + `message` [S22] | `pages_messaging`. Page token with the MESSAGING task [S22] | App Review [S27]. Standard Access reaches only app-role users [S22] | Within 7 days. 1 message only. Continue only after the user replies (24h window) [S22] | **USABLE_WITH_STANDARD_APP_REVIEW** |
| **Messenger send window** | Send API | `pages_messaging` | — | 24h standard window. Up to 7 days for Click-to-Messenger ads. `HUMAN_AGENT` = 7 days, manual only [S23][S24]. Messenger BUC: 200 × active users per 24h [S28] | USABLE_WITH_STANDARD_APP_REVIEW (HUMAN_AGENT needs its own permission request [S24]) |
| **Message tags list** | — | — | — | Only `HUMAN_AGENT` was confirmed. The full list and any deprecations were not readable (page rendered empty) | **UNVERIFIED** |
| **Update Page profile** | `POST /{page-id}`: `about` (maps to Description), `description`, `website`, `phone`, `emails`, `hours`, `cover` (Admin/Editor with EDIT_PROFILE) [S29] | Page token. Exact permission not stated on the page (`pages_manage_metadata` "update settings on the Page" [S27]) | App Review | — | USABLE_WITH_STANDARD_APP_REVIEW (permission mapping partly UNVERIFIED) |
| **Profile picture** | `POST /{page-id}/picture`: `picture` (URL). `photo` id is deprecated. Crop params available [S32] | `pages_read_engagement`, `pages_show_list`. MANAGE task [S32] | App Review | — | USABLE_WITH_STANDARD_APP_REVIEW |

**Webhook signature (Meta-wide, documented on the IG setup page):**
- Verification uses GET `hub.mode` / `hub.verify_token` / `hub.challenge`, and the endpoint echoes back the challenge.
- Payloads are signed in `X-Hub-Signature-256: sha256=<HMAC-SHA256(payload, App Secret)>`.
- Failed updates are retried for up to 36h, so the receiver should handle duplicates [S33].

**Review/verification:** Business Verification is required for all Advanced Access requests. App Review applies to data you don't own or manage [S27].

## 2. Meta — Instagram (professional accounts)

There are two API flavours:
- **Instagram API with Instagram Login**: `graph.instagram.com`, no FB Page needed, launched 2024-06-23 [S34].
- **Instagram API with Facebook Login**: needs a linked Page.

| Capability | Endpoint | Permissions (IG Login / FB Login) | Review / eligibility | Limits | Verdict |
|---|---|---|---|---|---|
| **Read comments** | `GET /{ig-media-id}/comments`, `GET /{ig-comment-id}/replies`. `ordered_comments` only with FB Login [S31] | `instagram_business_basic` + `instagram_business_manage_comments` / `instagram_basic` + `instagram_manage_comments` + `pages_read_engagement` (+ `ads_management`, `ads_read` if the user has a Business Manager role on the Page) [S31] | Advanced Access for accounts you don't own/manage [S31] | IG BUC: 4800 × impressions per 24h [S28] | **USABLE_WITH_STANDARD_APP_REVIEW** |
| **Public reply** | `POST /{ig-comment-id}/replies` with `message` [S31] | same | same | same | **USABLE_WITH_STANDARD_APP_REVIEW** |
| **Hide/unhide, delete, disable comments** | `POST /{ig-comment-id}` (hide/unhide). `DELETE /{ig-comment-id}`. `POST /{ig-media-id}` (enable/disable comments) [S31]. The exact `hide` param name is not shown on the fetched page → UNVERIFIED | same | same | — | USABLE_WITH_STANDARD_APP_REVIEW |
| **Private reply** | `POST /{ig-id}/messages` with `recipient: {comment_id}` [S30] | IG Login: `instagram_business_basic` + `instagram_business_manage_comments` [S30]. FB Login: `instagram_basic`, `instagram_manage_comments`, `pages_read_engagement` (+ ads perms) [S30]. Unified Login also needs `instagram_manage_messages` [S31] | Covers posts, reels, stories, Live, ad posts [S30]. Private replies stopped needing the HUMAN_AGENT tag after 2021-09-13 [S34] | Within **7 days** of the comment. Live: only during the broadcast. **1 message**. Follow-ups only if the user responds, then within 24h [S30] | **USABLE_WITH_STANDARD_APP_REVIEW** |
| **DMs** | Send API (`/messages`) | `instagram_business_manage_messages` [S35] | App Review | 24h window, up to 7 days for Click-to-Direct ads (2026-09-28) [S34]. Send API 300 calls/s per account for text, links, reactions and stickers (2024-10-08) [S34]. Conversations API 2 calls/s [S28] | USABLE_WITH_STANDARD_APP_REVIEW |
| **Webhooks** | Fields: `comments`, `live_comments`, `mentions` (included in `comments` for IG Login), `messages`, `message_reactions`, `messaging_postbacks`, `messaging_seen`, `messaging_referral`, `standby`, `story_insights` … [S35]. Subscribe via `POST /{ig-account-id}/subscribed_apps` with `subscribed_fields` [S33] | `comments`/`live_comments`: IG Login `instagram_business_basic` + `instagram_business_manage_comments`. FB Login adds `pages_manage_metadata`, `pages_read_engagement`, `pages_show_list` [S35] | App must be **Live**. `comments`/`live_comments` need **Advanced Access**. Media owner must be **public** [S33] | Retries up to 36h [S33] | **USABLE_WITH_STANDARD_APP_REVIEW** |
| **Profile/bio update** | No endpoint found in the fetched IG docs | — | — | — | **NOT_AVAILABLE** per fetched docs (absence not proven → treat as UNVERIFIED-absent) |

## 3. YouTube Data API v3

| Capability | Endpoint | Scope | Quota cost | Verdict |
|---|---|---|---|---|
| **Poll comments** | `GET /youtube/v3/commentThreads`, filtered by exactly one of `allThreadsRelatedToChannelId` / `videoId` / `id`. `moderationStatus` = `heldForReview` / `likelySpam` / `published` (needs an authorized request). `maxResults` 1–100. `order` = time / relevance [S42] | not stated on page (UNVERIFIED) | 1 [S43] | **USABLE_WITH_STANDARD_APP_REVIEW** (OAuth consent verification) |
| **Reply** | `POST /youtube/v3/comments` (`part=snippet`, `snippet.parentId`, `snippet.textOriginal`). Replies only [S40] | `youtube.force-ssl` [S40] | 50 [S40] | USABLE |
| **Top-level comment** | `commentThreads.insert` [S40] | — | 50 [S43] | USABLE |
| **Moderate** | `POST /comments/setModerationStatus` (`id` up to 50, `moderationStatus` heldForReview/published/rejected, `banAuthor`). A rejected comment cannot go back to published. Must be the channel/video owner [S44] | `youtube.force-ssl` [S44] | 50 [S44] | USABLE |
| **Delete / update comment** | `comments.delete`, `comments.update` | — | 50 each [S43] | USABLE |
| **Channel profile** | `PUT /youtube/v3/channels`, one part per call (`brandingSettings`, `invideoPromotion`, `localizations`). `brandingSettings.channel`: `description`, `keywords`, `country`, `defaultLanguage`, `unsubscribedTrailer`… **The title cannot be changed** (`channelTitleUpdateForbidden`). Handle not mentioned [S47] | `youtube` / `youtube.force-ssl` / `youtubepartner` [S47] | 50 [S47] | USABLE (handle: UNVERIFIED) |
| **Banner** | `POST /upload/youtube/v3/channelBanners/insert` (16:9, ≥2048×1152, ≤6MB), then `channels.update` `brandingSettings.image.bannerExternalUrl` [S48] | `youtube.upload` / `youtube` / `youtube.force-ssl` [S48] | 50 [S48] | USABLE |
| **Push for comments** | None mentioned. commentThreads is poll-only [S42] | — | — | NOT_AVAILABLE per fetched docs |

**Quota and policy:**
- Default quota is 10,000 units/day plus 100 `search.list` and 100 `videos.insert` calls/day. It resets at midnight Pacific. More quota requires the quota extension form [S43][S49].
- Policy: no automated comments/likes without the user's "prior, specific, and express consent" (I.5). No spam (I.11). Writes need express consent before execution (III.E.3.d). YouTube may audit (III.H). Stored data must be deleted or refreshed after 30 days (III.E.4) [S45].
- Links: links in Shorts comments are not clickable. Long-form clickable links need advanced features. Up to 14 channel links [S46].

## 4. TikTok

### 4a. TikTok API for Business — Accounts API (organic, owned accounts)
- **What it covers:** three services, Insights, Comment Moderation and Video Publishing [S1].
- **Authorized uses:** publishing video/photo, moderating comments, insights, ad authorization for owned brand/creator accounts [S1].
- **Prohibited uses:** building creator-discovery/ranking from aggregated data; downloading or migrating content [S1].
- **Access gate:** from 2026-03-20, the **Accounts API Access Application Form** is required before submitting an app or a scope increase with "TikTok Accounts" [S1].
- **Account levels:** General (Personal), Advanced Access (linked to TikTok for Business or Business Center), Verified Business Account [S1].

| Capability | Endpoint (`https://business-api.tiktok.com/open_api/v1.3`) | Scope | Limits | Verdict |
|---|---|---|---|---|
| **Publish video (public)** | `POST /business/video/publish/`: `business_id` (= `open_id`), `video_url` (verified URL property, mp4/mov/webm, ≤1GB, 3–600s), `post_info` {caption ≤2200, `is_brand_organic`, `is_branded_content`, `is_ai_generated`, `disable_comment`/`duet`/`stitch`, `upload_to_draft`, `is_ads_only`, music, location}. Returns `share_id`. Status via `/business/publish/status/` or webhook [S3] | `video.publish` (`video.upload` for drafts) [S3][S2] | **6/min, 15/day per account** [S3] | **NEEDS_ALLOWLIST_OR_PARTNER** (access form) |
| **Publish photo** | `/business/photo/publish/` [S6] | — | UNVERIFIED | same |
| **Comments** | `/business/comment/list/` (`comment_ids`, `include_replies`), `/business/comment/reply/list/`, `/business/comment/create/`, `/business/comment/reply/create/`, `/business/comment/like/` (LIKE/UNLIKE), `/business/comment/hide/` (HIDE/UNHIDE), `/business/comment/delete/` [S4] | `comment.list`, `comment.list.manage` [S2] | 40 QPM per account per endpoint. App-wide 600 (Basic) – 1,000 QPM [S8] | **NEEDS_ALLOWLIST_OR_PARTNER** (same access form) |
| **Pin comment** | Not in any fetched endpoint list [S4][S6] | — | — | **NOT_AVAILABLE** per fetched docs |
| **Comment webhook** | `comment.update` within 5 min of create/delete/visibility change on public videos. Subscribe via `/business/webhook/update/` with `event_type=COMMENT` [S4] | — | — | USABLE once access is granted. **Signature scheme for Business API webhooks: UNVERIFIED** |
| **Profile update** | No endpoint in the fetched lists. `/business/get/` is read-only [S6] | — | — | **NOT_AVAILABLE** per fetched docs |

**Auth (Accounts API) [S10][S2]:**
- The authorization URL is shown in the app console ("TikTok account holder authorization URL", form `https://www.tiktok.com/v2/auth/authorize?...`). Use `state` for CSRF and `disable_auto_auth=1` to force the consent screen.
- Redirect URI must be https, end with `/`, and have no port/query/fragment. Up to 10 per app.
- `auth_code` is valid 10 min, single use.
- Token: `POST /tt_user/oauth2/token/` (client_id, client_secret, grant_type=authorization_code, auth_code, redirect_uri). The **access token lasts 1 day**, the **refresh token 1 year**.
- Refresh: `POST /tt_user/oauth2/refresh_token/`.
- Revoke: `POST /tt_user/oauth2/revoke/`.
- Scope inspection: `/tt_user/token_info/get/`.
- No PKCE is mentioned for this flow.
- Scopes seen in the docs' example token: `video.publish`, `video.upload`, `video.list`, `video.insights`, `comment.list`, `comment.list.manage`, `user.info.*`, `user.insights`, `message.list.read/send/manage`, `biz.*`.

### 4b. Business Messaging API (DMs)
- **Send:** `POST /business/message/send/` [S7].
  - Types: TEXT (≤6,000 chars), IMAGE, SHARE_POST (own posts only), TEMPLATE (Q&A cards), SENDER_ACTION (typing/read).
  - `referenced_message_info` sends a quoted reply.
  - **Limit: 10 messages within 48h after each user message** [S7].
- **Account requirements:** TikTok Account with Advanced Access or a Verified Business Account (`has_advanced_access` via `/business/get/`). The account owner must be 18+ [S7].
- **Direct reply to a comment** (`direct_reply.comment_reply.comment_id`, high-intent comment from webhook `im_receive_high_intent_comment`). Conditions [S7]:
  - Comment-to-Message must be enabled. Only for accounts registered in **US, VN, ID, TH**.
  - The comment must be first-level, and the reply must go out within **48h**.
  - The comment must not already have been answered by DM.
  - The commenter must have had no DM with the account in the past 24h, and must be 18+.
- **Regions:** Open Beta in APAC, LATAM, METAP, North America [S9]. **Not available for EEA, Switzerland, UK** sign-ups [S9]. US accounts additionally need the US Data Security review + USDS Addendum [S9].
- **Review:** a Data Security & Privacy Review (DDQ) is required. Processing starts within 10 working days [S9].
- Verdict: **NEEDS_ALLOWLIST_OR_PARTNER**.

### 4c. TikTok Social MCP Server
- **What it is:** MCP bridge to about 30–40 Organic API tools: account/post/benchmark reads, comment list/create/reply/like/hide/delete, publish status, hashtag suggestion, post ad authorization, Discovery (trends, CML music), Mentions, Spark Ads recommendation [S5][S6]. **No DM tools** appear in the tool list [S6].
- **Server URL:** `https://business-api.tiktok.com/open_mcp/tt-ads-mcp-organic-social` [S5].
- **Auth:** OAuth 2.0 with **Dynamic Client Registration + PKCE S256** [S12].
  - Endpoints: `/oauth/tiktok/register`, `/oauth/tiktok/authorize`, `/oauth/tiktok/token`, `/oauth/tiktok/revoke`. `token_endpoint_auth_methods_supported: none`.
  - MCP access token lasts 1 day, refresh token 1 year. Authorization is valid 1 year, then the user re-authorizes [S5][S12].
  - Alternative: a Marketing API access token, where API rate limits apply [S12].
  - "No developer credential, API key management … required for core tools" [S5].
- **Limits:**
  - 6 QPS per tool per TikTok user [S5].
  - Publishing tools (`account_user_post_publish`, `account_user_photo_publish`) are **not supported via standard MCP auth**. An existing Organic API user token is needed [S5][S6].
  - Tool availability varies by region and account [S5].
  - Launch date 2026-11-06 (from a search snippet of What's New, not page-verified → UNVERIFIED).
- **Commercial-use terms / pricing for the MCP server:** none stated on the fetched pages → **UNVERIFIED**.
- Verdict: **USABLE_WITH_STANDARD_APP_REVIEW** for comments and insights, since no app review is described. Publishing via MCP is NOT_AVAILABLE.

### 4d. developers.tiktok.com — Login Kit v2 + Content Posting API
- **Login Kit (web):** authorize URL `https://www.tiktok.com/v2/auth/authorize/` with `client_key`, `scope` (comma-separated), `redirect_uri`, `state`, `response_type=code`, `disable_auto_auth` [S13].
- **PKCE:** required for **desktop** apps. Uses S256, with the challenge as **hex-encoded** SHA256 (non-standard) [S14]. Not mentioned for web [S13].
- **Tokens:** the access token lasts **2h**, the refresh token **180 days**. **Refresh tokens rotate** (store the new one) [S15]. The token/revoke endpoint URLs are on linked pages → UNVERIFIED.
- **Direct Post:** `/v2/post/publish/creator_info/query/`, `/v2/post/publish/video/init/`, `/v2/post/publish/content/init/` (photo), `/v2/post/publish/status/fetch/`, with scope `video.publish` [S16].
  - **Unaudited apps: SELF_ONLY, at most 5 users per 24h, and accounts must be private** [S11].
  - About 15 posts/day per creator, shared across all Direct Post clients [S11].
  - **"A utility for uploading to accounts your team manages" is "not acceptable"** [S11].
  - UX rules: no default privacy, commercial-content disclosure toggles, no watermarks [S11].
- **Upload (draft/inbox):** `/v2/post/publish/inbox/video/init/` with scope `video.upload`. The user must finish the post in the TikTok app [S17].
- **Webhook signature:** header `TikTok-Signature: t=<ts>,s=<sig>`. `HMAC-SHA256(client_secret, "<ts>.<raw body>")`. Timestamp tolerance is the app's choice [S18].
- Verdict: Content Posting for OGE-managed accounts is a **poor fit**. The policy explicitly rejects team-managed-account utilities [S11]. Prefer 4a.

## 5. Automation rules summary

| Platform | Public auto-reply | Private reply from comment | DM window | Links in replies |
|---|---|---|---|---|
| Facebook Page | Yes, `POST /{object-id}/comments` [S21] | 1 msg, ≤7 days. Continue only after the user replies [S22] | 24h (7 days for ad-started). HUMAN_AGENT 7 days, manual [S23][S24] | UNVERIFIED |
| Instagram | Yes, `POST /{comment-id}/replies` [S31] | 1 msg, ≤7 days (Live: during broadcast). Follow-up only after a response, within 24h [S30] | 24h (7 days for ad-started) [S34] | UNVERIFIED |
| YouTube | Yes, with express user consent. No spam [S40][S45] | N/A (no DM API) | N/A | Shorts comment links are not clickable [S46] |
| TikTok | Yes, `/business/comment/reply/create/` (owned videos) [S4] | Comment-to-Message: ≤48h, first-level only, US/VN/ID/TH only [S7] | 10 msgs per 48h after each user message. Not in EEA/CH/UK [S7][S9] | UNVERIFIED |

Bot rules (Messenger policy): disclose automation where the law requires it, respond to all input, respond within 30s [S23].

## 6. Username availability checks
None of the fetched official docs (Meta, Instagram, YouTube, TikTok) describe an endpoint to check whether a username, handle or Page name is **available**. **No official availability-check API was found on any platform.** OGE should have a human check each handle in the platform's own sign-up/edit UI. Scraping profile URLs would be unofficial. (Status: absence observed, not proven → UNVERIFIED-absent.)

## 7. OAuth summary

| Provider | Authorize URL | PKCE | Token endpoint | Token lifetimes | Revoke | Key scopes |
|---|---|---|---|---|---|---|
| Meta — Facebook Login for Business | `config_id` replaces `scope`. Dialog URL not on the fetched page (UNVERIFIED) [S36] | not mentioned (UNVERIFIED) | `GET oauth/access_token` with `grant_type=fb_exchange_token` → long-lived user token (~60 days) [S25] | Long-lived Page tokens have no expiry date [S25]. Business Integration System User tokens default to never expiring (optional 60 days) [S36] | User/business removes the app in settings [S36] | `pages_manage_engagement`, `pages_manage_posts`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `pages_show_list` [S27] |
| Instagram Login | `https://www.instagram.com/oauth/authorize` [S37] | not mentioned | `POST https://api.instagram.com/oauth/access_token`. Code valid 1h. Exchange via `GET graph.instagram.com/access_token` (`ig_exchange_token`) → 60 days [S37] | Refresh with `graph.instagram.com/refresh_access_token` (`ig_refresh_token`). The token must be ≥24h old [S37] | UNVERIFIED | `instagram_business_basic`, `instagram_business_content_publish`, `instagram_business_manage_comments`, `instagram_business_manage_messages` [S37] |
| Google | `https://accounts.google.com/o/oauth2/v2/auth`. `access_type=offline`, `include_granted_scopes` (incremental), `prompt=consent` [S50] | Yes, S256/plain (always for native/desktop) [S51] | `https://oauth2.googleapis.com/token` [S50] | Refresh tokens expire if unused 6 months. Only 7 days for external apps in "Testing". Max 100 per account per client [S52] | `https://oauth2.googleapis.com/revoke` (also revokes the linked refresh token) [S51] | `youtube.force-ssl` (comments) [S40][S44], `youtube.upload`, `youtube` [S48] |
| TikTok Business API (Accounts) | Console-provided `https://www.tiktok.com/v2/auth/authorize?...` [S10] | not mentioned | `/open_api/v1.3/tt_user/oauth2/token/` [S2] | Access 1 day, refresh 1 year [S2] | `/tt_user/oauth2/revoke/` [S2] | see §4a |
| TikTok Social MCP | `/open_mcp/tt-ads-mcp-organic-social/oauth/tiktok/authorize` [S12] | **Required**, S256 [S12] | `.../oauth/tiktok/token` [S12] | Access 1 day, refresh 1 year [S12] | `.../oauth/tiktok/revoke` [S12] | `comment.list(.manage)`, `video.*`, `user.*`, `biz.spark.auth`, `discovery.search.words` [S12] |
| TikTok Login Kit v2 | `https://www.tiktok.com/v2/auth/authorize/` [S13] | Desktop: required (hex S256) [S14] | UNVERIFIED (linked page) | Access 2h, refresh 180 days, rotating [S15] | UNVERIFIED | `video.publish`, `video.upload` [S16][S17] |

Insights scopes: IG `instagram_business_manage_insights` was **not** listed on the Business Login page → UNVERIFIED. TikTok: `video.insights`, `user.insights` [S2]. YouTube Analytics was not researched → UNVERIFIED.

## 8. Capability table (summary)

| Capability | FB Page | Instagram | YouTube | TikTok |
|---|---|---|---|---|
| Create account/Page via API | NEEDS_ALLOWLIST_OR_PARTNER [S20] | NOT_AVAILABLE (none found) | NOT_AVAILABLE (none found) | NOT_AVAILABLE (none found) |
| Publish (business) | UNVERIFIED (not researched here) | UNVERIFIED (scope exists [S37]) | UNVERIFIED (videos.insert quota only [S43]) | NEEDS_ALLOWLIST_OR_PARTNER [S1][S3] |
| Read comments | USABLE_WITH_STANDARD_APP_REVIEW | USABLE_WITH_STANDARD_APP_REVIEW | USABLE_WITH_STANDARD_APP_REVIEW (poll) | NEEDS_ALLOWLIST_OR_PARTNER (or Social MCP) |
| Public reply | USABLE_WITH_STANDARD_APP_REVIEW | USABLE_WITH_STANDARD_APP_REVIEW | USABLE_WITH_STANDARD_APP_REVIEW | NEEDS_ALLOWLIST_OR_PARTNER / Social MCP |
| Hide / moderate | UNVERIFIED (endpoint) | USABLE_WITH_STANDARD_APP_REVIEW | USABLE_WITH_STANDARD_APP_REVIEW | NEEDS_ALLOWLIST_OR_PARTNER / Social MCP |
| Pin comment | UNVERIFIED | UNVERIFIED | UNVERIFIED | NOT_AVAILABLE (none found) |
| Private reply from comment | USABLE_WITH_STANDARD_APP_REVIEW (7 days, 1 msg) | USABLE_WITH_STANDARD_APP_REVIEW (7 days, 1 msg) | NOT_AVAILABLE | NEEDS_ALLOWLIST_OR_PARTNER (48h, 4 countries) |
| DMs | USABLE_WITH_STANDARD_APP_REVIEW (24h) | USABLE_WITH_STANDARD_APP_REVIEW (24h) | NOT_AVAILABLE | NEEDS_ALLOWLIST_OR_PARTNER (not EEA/CH/UK) |
| Comment webhooks | USABLE (`feed`) | USABLE (`comments`, `live_comments`; Advanced Access) | NOT_AVAILABLE (poll) | USABLE after access (`comment.update`) |
| Profile update | USABLE (about/website/cover/picture) | NOT_AVAILABLE (none found) | USABLE (description/keywords/banner; title locked) | NOT_AVAILABLE (none found) |
| Username availability | NOT_AVAILABLE | NOT_AVAILABLE | NOT_AVAILABLE | NOT_AVAILABLE |
| Pricing | none stated | none stated | free quota 10k/day | none stated (UNVERIFIED) |

---

## UNVERIFIED / could not fetch
- Messenger **message tags** full list and deprecations: the page rendered empty in WebFetch and the browser. Only `HUMAN_AGENT` was confirmed.
- FB Page comment **hide/delete** endpoint details; FB Login for Business **dialog URL and PKCE**; Instagram Login **PKCE** and **revoke** endpoint; IG `hide` parameter name.
- Whether IG has any **profile/bio update** API (none found). The same applies to TikTok **business profile update** and **comment pin**.
- **Username availability** API on any platform (none found).
- TikTok **Business API webhook signature** scheme. Only the developers.tiktok.com `TikTok-Signature` scheme was verified.
- TikTok Login Kit **token/revoke endpoint URLs**; TikTok photo publish limits.
- TikTok Social MCP **commercial-use terms/pricing**; launch date (2026-11-06 came from a search snippet only).
- Links-in-replies rules for Meta and TikTok comment endpoints.
- Instagram insights scope name; YouTube Analytics scopes; YouTube commentThreads.list scope.
- Publishing details for FB Page posts, IG content publishing and YouTube uploads (out of focus, not researched).

## Sources (all fetched 2026-11-29)
- S1 https://business-api.tiktok.com/portal/docs/accounts-api-overview/v1.3
- S2 https://business-api.tiktok.com/portal/docs/accounts-api-authentication/v1.3
- S3 https://business-api.tiktok.com/portal/docs/publish-a-public-video-post-to-an-owned-account/v1.3
- S4 https://business-api.tiktok.com/portal/docs/manage-comments-on-owned-tiktok-videos/v1.3
- S5 https://business-api.tiktok.com/portal/docs/tiktok-social-mcp-server/v1.3
- S6 https://business-api.tiktok.com/portal/docs/available-tools-in-tiktok-social-mcp-server/v1.3
- S7 https://business-api.tiktok.com/portal/docs/send-a-message-to-a-conversation/v1.3
- S8 https://business-api.tiktok.com/portal/docs/accounts-api-rate-limits/v1.3
- S9 https://business-api.tiktok.com/portal/docs/access-to-business-messaging-api/v1.3 (+ overview https://business-api.tiktok.com/portal/docs/business-messaging-api/v1.3)
- S10 https://business-api.tiktok.com/portal/docs/accounts-api-authorization/v1.3
- S11 https://developers.tiktok.com/docs/en/content-sharing-guidelines
- S12 https://business-api.tiktok.com/portal/docs/how-to-connect-a-custom-agent-to-tiktok-social-mcp-server-as-a-developer/v1.3
- S13 https://developers.tiktok.com/doc/login-kit-web
- S14 https://developers.tiktok.com/doc/login-kit-desktop
- S15 https://developers.tiktok.com/doc/oauth-user-access-token-management
- S16 https://developers.tiktok.com/doc/content-posting-api-get-started
- S17 https://developers.tiktok.com/doc/content-posting-api-get-started-upload-content
- S18 https://developers.tiktok.com/doc/webhooks-verification
- S20 https://developers.facebook.com/docs/graph-api/reference/user/accounts/
- S21 https://developers.facebook.com/docs/graph-api/reference/object/comments/
- S22 https://developers.facebook.com/docs/messenger-platform/discovery/private-replies/
- S23 https://developers.facebook.com/docs/messenger-platform/policy/policy-overview/
- S24 Human Agent tag (7 days, separate permission request) as stated in S34, entry of Jun 2, 2021
- S25 https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived/
- S26 https://developers.facebook.com/docs/graph-api/webhooks/reference/page/
- S27 https://developers.facebook.com/docs/permissions/
- S28 https://developers.facebook.com/docs/graph-api/overview/rate-limiting/
- S29 https://developers.facebook.com/docs/graph-api/reference/page/
- S30 https://developers.facebook.com/docs/instagram-platform/private-replies/
- S31 https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/comment-moderation/
- S32 https://developers.facebook.com/docs/graph-api/reference/page/picture/
- S33 https://developers.facebook.com/documentation/instagram-platform/webhooks/setup
- S34 https://developers.facebook.com/documentation/business-messaging/instagram-messaging/changelog/ (updated Oct 28, 2026)
- S35 https://developers.facebook.com/documentation/instagram-platform/webhooks/fields
- S36 https://developers.facebook.com/docs/facebook-login/facebook-login-for-business/
- S37 https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/business-login
- S40 https://developers.google.com/youtube/v3/docs/comments/insert
- S41 commentThreads.insert, referenced in S40, with its cost in S43
- S42 https://developers.google.com/youtube/v3/docs/commentThreads/list
- S43 https://developers.google.com/youtube/v3/determine_quota_cost
- S44 https://developers.google.com/youtube/v3/docs/comments/setModerationStatus
- S45 https://developers.google.com/youtube/terms/developer-policies
- S46 https://support.google.com/youtube/answer/13748639
- S47 https://developers.google.com/youtube/v3/docs/channels/update
- S48 https://developers.google.com/youtube/v3/docs/channelBanners/insert
- S49 https://developers.google.com/youtube/v3/getting-started
- S50 https://developers.google.com/identity/protocols/oauth2/web-server
- S51 https://developers.google.com/identity/protocols/oauth2/native-app
- S52 https://developers.google.com/identity/protocols/oauth2
