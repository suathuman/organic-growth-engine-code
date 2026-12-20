<!-- Research record F.1. Produced by a research subagent on 2026-11-28 from developers.facebook.com + apify.com; every fact carries its URL. Status: DOC_VERIFIED unless marked; NOT live-verified. -->

# Facebook Page Reels publishing adapter: what Meta's docs say (checked 2026-11-28)

Every fact below is DOC_VERIFIED from developers.facebook.com unless marked UNVERIFIED. Several reference pages load in German even when `?locale=en_US` is set, so some quotes are translations. **The Video node reference (`/docs/graph-api/reference/video`, in English, `de_DE` and under the `v27.0` path) is broken.** It shows v27.0 but carries a notice that the feature was "removed after v3.2". It has no Updating or Deleting section and no `permalink_url`, `post_id` or `status` fields. Where I needed those, I used other official pages.

## 1. Graph API versions
- **Latest version is v27.0, released 2026-11-04.** Its expiry is TBD; v26.0 (2026-07-29) is also TBD.
  - v25.0 is available until 2028-07-29.
  - v24.0 until 2028-02-18.
  - v23.0 until 2027-10-08.
  - v22.0 until 2027-05-20.
  - Source: https://developers.facebook.com/docs/graph-api/changelog
- **Each version is guaranteed to work for at least two years** ("garantierte Funktionszeit von mindestens zwei Jahren"). A call to an expired version is redirected by default to the next older available version. Source: https://developers.facebook.com/docs/graph-api/guides/versioning

## 2. Page Reels publishing
Sources: https://developers.facebook.com/docs/video-api/guides/reels-publishing (also as `.md` at https://developers.facebook.com/documentation/video-api/guides/reels-publishing.md) and https://developers.facebook.com/docs/graph-api/reference/page/video_reels/

**Step 1, start the session.** `POST graph.facebook.com/{page-id}/video_reels` with `upload_phase=start`. It returns `video_id` and `upload_url`.

**Step 2, upload the file.** `POST rupload.facebook.com/video-upload/{video-id}` with these headers:
- `Authorization: OAuth {access-token}`
- `offset`: byte offset of the first byte in this request, normally 0. To resume, use `bytes_transfered` from the status call.
- `file_size`: total size in bytes.
- Hosted-file alternative: send a `file_url` header instead of the bytes (http/https only).
  - Hosts that block the `facebookexternalhit/1.1` user agent in robots.txt are rejected.
  - Meta CDN (fbcdn) URLs are rejected.
- Response: `{"success": true}`.

**Step 3, finish.** `POST /{page-id}/video_reels` with `upload_phase=finish` and `video_id`.
- `video_state` is required: `DRAFT`, `PUBLISHED` or `SCHEDULED`.
- `description` supports hashtags and emoji. `title` is optional.
- `place` is a location Page ID from Pages Search.
- `is_ai_generated` is a boolean (see section 6).
- `scheduled_publish_time` is a Unix timestamp. The guide says it "must be greater than 10 minutes from the current time and within 29 days of the current date", with `video_state=SCHEDULED`.
- The example response is `{"success": true}`.
- The reference page's return struct lists `video_id`, `upload_url`, `success`, `message` and `post_id`.
- Error codes on the reference page: 368, 613, 190, 200, 100, 6000 (upload problem) and 104.
- On the reference page, reading, updating and deleting are all marked "cannot be performed on this endpoint". The guide, however, documents `GET /{page-id}/video_reels`, which returns `data[]` with `id`, `updated_time` and `description`.

**Status check.** `GET /{video-id}?fields=status`.
- `video_status`: error, expired, processing, ready, uploading, upload_failed, upload_complete.
- `uploading_phase`: `status`, `bytes_transfered` (Meta's spelling), `errors`, `source_file_size`.
- `processing_phase`: `status`, `error`.
- `publishing_phase`: `status`, `error`, `publish_status` (draft, error, published or scheduled) and `publish_time`.
- Phase status values are `not_started`, `in_progress`, `completed` and `error`. The examples write "complete" instead.

**Getting the permalink or post ID.** The Reels guide does not say how. The reference return struct lists `post_id`, but the guide's example returns only `success`. The Pages posts guide gives the permalink format as `https://www.facebook.com/{page_post_id}` (https://developers.facebook.com/docs/pages-api/posts).
- The guide also has a collaborators flow (`POST /{video-id}/collaborators`, max 10 invitations per Page per 24h) and a copyright check (`?fields=copyright_check_information`).

## 3. Video specs (Reels guide, same URL)
- **Container and shape:** .mp4 recommended, 9:16 aspect ratio.
- **Resolution:** 1080x1920 recommended; minimum 540x960. The sample error reads "minimum resolution of 540p".
- **Frame rate:** 24–60 fps, fixed rate, progressive scan.
- **Duration:** 3–90 s. A reel published as a story must not exceed 60 s.
- **Video encoding:** H.264 or H.265 (VP9 and AV1 also supported), 4:2:0 chroma, closed GOP of 2–5 s.
- **Audio:** AAC LC, 48 kHz, stereo, 128 kbps or more.
- **File size limit:** the Reels guide does not state one.

## 4. Permissions, tokens and errors
- **Reels permissions:** a Page access token from a user who can do the `CREATE_CONTENT` task, plus `pages_show_list`, `pages_read_engagement` and `pages_manage_posts`. Only "Public" privacy applies. Source: Reels guide; https://developers.facebook.com/docs/video-api/guides/publishing gives the same list.
- **`publish_video`:** the Pages posts guide also lists "`publish_video` permission, if you are publishing a video to the Page" (https://developers.facebook.com/docs/pages-api/posts). The Reels guide does not list it, so this is contradictory.
- **App Review:** "All Page-related Permissions and Features require approval through the App Review process" before going live. For Business apps, a user without an app role, or without a role in the business that claimed the app, can only grant permissions approved for Advanced access. Source: https://developers.facebook.com/docs/pages-api/overview
- **Token lifetimes** (https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived):
  - Short-lived tokens expire "in hours".
  - A long-lived User token "generally lasts about 60 days".
  - A Page token taken from a long-lived User token via `/me/accounts` "does not have an expiration date", but it can be invalidated under certain conditions.
- **Error codes** (https://developers.facebook.com/docs/graph-api/guides/error-handling):
  - 190 means the token expired. Subcodes: 458 app not installed, 459 checkpoint, 460 password changed, 463 expired, 464 unconfirmed user, 467 invalid token, 492 the token's user has no role on the Page.
  - 10 and 200–299 are permission errors (revoked or not granted).
  - 4 and 17 are throttling; 341 is app limit reached; 368 is a temporary policy block.

## 5. Rate limits
- **Reels cap:** "Reels API is limited to 30 API-published posts within a 24-hour moving period", enforced on `POST /{page_id}/video_reels`. Meta asks apps to enforce this themselves, especially for scheduled posts. Source: Reels guide.
- **Rate-limit codes** (https://developers.facebook.com/docs/graph-api/overview/rate-limiting): 4 (app), 17 (user), 32 (Pages), 613 (custom), and Business Use Case code 80001 ("too many calls to this Page account").
- **Headers:**
  - `X-App-Usage` has `call_count`, `total_cputime` and `total_time`.
  - `X-Business-Use-Case-Usage` adds `type` and `estimated_time_to_regain_access`.
  - `X-Page-Usage` is not on that page.
- **Pages formula:** 4800 × engaged users per 24h. The page also describes a one-hour window, so it is inconsistent on the period.

## 6. AI disclosure and branded content
- **AI label: there is an official parameter.** `is_ai_generated` (boolean, default false) on `video_reels` finish: "Set to true to disclose that the reel was created or edited using AI." The reference calls it a flag for developers to "self-claim". Sources: Reels guide and video_reels reference.
  - It is not on `/{page-id}/videos` (https://developers.facebook.com/docs/graph-api/reference/page/videos/).
- **Branded content (`sponsor_id`):**
  - `/{page-id}/videos` takes `sponsor_id` ("Facebook Page id that is tagged as sponsor in the video post"), per the Page videos reference.
  - The branded content guide (https://developers.facebook.com/documentation/ads-commerce/marketing-api/guides/branded-content) says feed posts need `sponsor_id`, `share_status` and `message`. Eligibility requires a verified Page, policy compliance, and branded-content tool access (apply if it is unavailable).
  - **`video_reels` has no `sponsor_id` or branded-content parameter.** Neither the reference nor the guide lists one.

## 7. Geographic targeting
The video_reels reference lists both `feed_targeting` and `targeting` as creation parameters:
- `feed_targeting`: `geo_locations` (countries, regions, cities, zips), `locales`, `age_min` (13 or higher), `age_max`, `genders`, and others. `interested_in` is deprecated.
- `targeting`: `geo_locations`, the excluded_* lists, `timezones`, `locales`, and `age_min` (13, 15, 18, 21 or 25).

The reference does not say whether each one is accepted on start or finish. Neither the reference nor the Reels guide explains what they mean for Reels.

The Page videos reference does explain them:
- **`feed_targeting` is a preference:** "Anyone in these demographics will be more likely to see this content."
- **`targeting` is a restriction:** "Anyone not in these demographics will not be able to view this content." It does not override Page-level restrictions.

The Pages posts guide says to "limit who can see a Page post" with `targeting.geo_locations`. The only deprecation I found is `interested_in`.

## 8. Scheduling, cancelling and deleting
- **Delete:** the Video API reference lists `DELETE /{video-id}` "Delete a published Video" and `POST /{video-id}` "Create or update fields and edges on a published Video" (https://developers.facebook.com/docs/video-api/reference). It gives no permissions or field list.
- **Reels endpoint itself:** the video_reels reference says update and delete are not possible on that edge.
- **Reschedule or cancel a scheduled reel: no official doc found.** Page posts can be updated with `POST /{page_post_id}` (only by the app that created them) and deleted with `DELETE /{page_post_id}`, but the guide does not confirm changing `scheduled_publish_time`.
- **Scheduling windows differ by surface:**
  - Reels: 10 minutes to 29 days.
  - Page videos: 10 minutes to 6 months.
  - Page posts: 10 minutes to 30 days.

## 9. Instagram to Facebook cross-posting
- **No Facebook cross-post option in the Instagram publishing API.** `share_to_feed` is "For Reels only": true means the reel can appear in the Feed and Reels tabs, false means the Reels tab only. There is no share-to-Facebook parameter and nothing about Accounts Center. Source: https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media
- **Accounts Center auto-share: not readable through any API I found.**
- **No documented way to detect a cross-posted reel on the Page.** The Reels guide's crossposting is Page-to-Page only ("You can only crosspost Reels to Facebook Pages").

## 10. Page creation and ownership
- **Creating a Page:** `POST /{user-id}/accounts` needs `name` and `category_enum`. It says: "You can only create a Page as a test user or if your app has been allowlisted by your Facebook representative." Source: https://developers.facebook.com/docs/graph-api/reference/user/accounts/
- **Claiming a Page for a business:** `POST /{business-id}/owned_pages` with `page_id`. It claims an existing Page; error 3977 says you must already be an Admin of the Page.
- **Checking ownership:** `GET /{business-id}/owned_pages` returns `data`, `paging` and `summary.total_count`. Source: https://developers.facebook.com/docs/marketing-api/reference/business/owned_pages/
- **Page fields** (https://developers.facebook.com/docs/graph-api/reference/page/):
  - `business` "Requires business_management permissions".
  - `access_token` is returned only if the requester has a role on the Page.
  - `tasks` is not a Page field. `/me/accounts` adds `tasks` ("The User's tasks assigned to the Page") to each Page.
- **Task values:** ADVERTISE, ANALYZE, CREATE_CONTENT, MANAGE, MANAGE_LEADS, MESSAGING, MODERATE, VIEW_MONETIZATION_INSIGHTS (Pages overview).

## 11. Insights for Reels
- **Reels metrics** on `GET /{video-id}/video_insights`, all lifetime (https://developers.facebook.com/docs/graph-api/reference/video/video_insights/):
  - Plays: `blue_reels_play_count` (excludes replays), `fb_reels_replay_count`, `fb_reels_total_plays`.
  - Reach: `post_impressions_unique`.
  - Watch time: `post_video_avg_time_watched` (ms), `post_video_view_time` (ms), `post_video_retention_graph`.
  - Engagement: `post_video_followers`, `post_video_likes_by_reaction_type`, `post_video_social_actions`.
  - Requires `read_insights`, `pages_manage_engagement` and an ANALYZE-task Page token. Data covers the past 2 years only.
- **Deprecations** (https://developers.facebook.com/documentation/pages-api/platforminsights/page/deprecated-metrics):
  - 2025-06-15 batch: `page_impressions_unique` and `post_impressions_unique` (replacements `page_total_media_view_unique` and `post_total_media_view_unique`) and other unique metrics.
  - 2025-11-15 batch: `page_fans_country` (replacement `page_follows_country`), `page_impressions` (replacement `page_media_view`), `post_impressions` (replacement `post_media_view`) and others.
  - 2024-03-14 batch: many `*_by_country_unique` metrics.
- **Insights reference** (https://developers.facebook.com/docs/graph-api/reference/insights):
  - It says "By June 15, 2026" a number of metrics will be deprecated for all versions.
  - It marks `post_impressions_unique` discontinued since v25.
  - It says Reels interactions are excluded from Page Insights.
- **Country breakdowns:**
  - `post_video_view_time_by_country_id` (top 45 countries, lifetime) is still listed. Its unit is given as minutes, unlike the other view-time metrics.
  - `page_impressions_by_country_unique` is not on the current pages.
  - None of the Reels-specific metrics has a country breakdown.

## 12. Comments
- **Read:** `GET /{object-id}/comments`. Permissions follow the parent object, and Page-post comment IDs need the MODERATE task. `filter` is `toplevel` (default) or `stream`. Source: https://developers.facebook.com/docs/graph-api/reference/object/comments/
- **Reply:** `POST /{object-id}/comments` (a comment ID works as the object) with `pages_manage_engagement` and a MODERATE-task Page token.
- **Hide or delete:** `POST /{comment-id}` with `is_hidden` ("Only applicable to Page comments"), or `DELETE /{comment-id}`. That reference page lists no specific permissions; error 283 names `pages_read_engagement` and `pages_read_user_content`. Source: https://developers.facebook.com/docs/graph-api/reference/comment/
- **Pages comments guide:** lists `pages_manage_engagement`, `pages_read_engagement` and "pages_read_user_engagement" (the tool returned that spelling; likely `pages_read_user_content`, please check), with tasks MODERATE and CREATE_CONTENT. Source: https://developers.facebook.com/docs/pages-api/comments-mentions

## 13. Webhooks
- **Verification:** a GET with `hub.mode=subscribe`, `hub.challenge` and `hub.verify_token`. Check the token, then echo `hub.challenge`. Source: https://developers.facebook.com/docs/graph-api/webhooks/getting-started
- **Signature:** `X-Hub-Signature-256: sha256=...`. You generate a SHA256 signature with "the payload and your app's App Secret". That page does not say "HMAC" or "raw body" in so many words.
- **Retries:** failed deliveries are retried immediately, then with decreasing frequency for 36 hours, then dropped. Deduplicate on your side.
- **Page fields** (https://developers.facebook.com/docs/graph-api/webhooks/reference/page):
  - `feed`: item values include `video` but no "reel"; verbs are add, edit, edited, delete, hide, remove and others. It is not sent for ad posts.
  - `videos`: encoding status changes, payload `id` plus `status.video_status`.
  - Also `live_videos` and `mention`. Delivery requires `pages_manage_metadata`.

## Apify Store actors (pricing as read 2026-11-28; all UNVERIFIED with respect to Meta)
None of the three pages says whether a Facebook login is required. All three are pay-per-event, residential proxies are included on the platform, and Store-plan discounts apply.

- **apify/facebook-reels-scraper** (ID `5CvjfVGyTzrrG3sWx`), https://apify.com/apify/facebook-reels-scraper
  - Price: from $3.16 per 1,000 reels.
  - Output: `post_id`, `text`, `creation_time`, `playCountRounded` (exact count only with a direct reel URL), `playable_duration_in_ms`, owner details, soundtrack.
  - Input: Page or reel URLs, `resultsLimit`, `onlyPostsNewerThan`. Public data only.
- **apify/facebook-posts-scraper** (ID `KoJrdxJCTtpon81KY`), https://apify.com/apify/facebook-posts-scraper
  - Price is stated inconsistently: the headline says "from $2.00 per 1,000", the README says $5 per 1,000, and the date filter adds $2 per 1,000.
  - Output: `postId`, `url`, `text`, `time`, `likes`, `comments`, `shares`, reaction counts, `viewsCount`, media.
  - The input schema says public Pages only, while the README says profiles too.
- **apify/facebook-comments-scraper** (ID `us5srxAYnsrkgUv2v`), https://apify.com/apify/facebook-comments-scraper
  - Price: from $1.40 per 1,000 comments; the date filter costs extra.
  - Output: `commentId`, `text`, `date`, `likesCount`, `threadingDepth`, profile fields.
  - Public comments only; reels and videos are supported; about 2,000–3,000 comments per post.

## Contradictions and unknowns
1. **Video node reference is broken** (it says removed after v3.2). Field names such as `permalink_url`, `post_id` and `published` on a reel could not be checked there.
2. **`upload_phase` naming:** the reference uses the enum `START`/`FINISH` and the guide uses `start`/`finish`. One guide table says "complete". Phase status values show both "completed" and "complete".
3. **Post ID after publish:** the reference return struct includes `post_id`, but the guide example returns only `{"success": true}`. How to get a reel's permalink is undocumented.
4. **Scheduling windows differ:** Reels 29 days, Page videos 6 months, Page posts 30 days.
5. **Targeting on Reels:** `feed_targeting` and `targeting` appear only in the video_reels parameter list. Whether they work on finish, and what they mean for Reels, is undocumented. The preference-versus-restriction meaning comes from `/page/videos` only.
6. **`publish_video`:** required for video per the Pages posts guide, absent from the Reels and Video publishing guides.
7. **`post_impressions_unique`:** listed as a current Reels metric in video_insights, but marked discontinued (v25 / 2025-06-15) in the Insights and deprecated-metrics pages. The June 15, 2026 batch could not be fully listed; the deprecated-metrics page shows its first batch dated 2025-06-15, which may be a typo for 2026.
8. **Not documented anywhere I checked:**
   - rescheduling or cancelling a scheduled reel;
   - reading the Accounts Center auto-share setting;
   - detecting Instagram-to-Facebook cross-posted Reels;
   - `sponsor_id` on video_reels;
   - a Reels file-size limit;
   - an explicit HMAC/raw-body statement for webhooks;
   - `X-Page-Usage`.
9. **Error-handling guide** does not list codes 32 or 613. Those come from the rate-limiting page and the video_reels reference.
10. **`/page` reference** says "When posting to this edge, a Page will be created" for several edges, but its examples post to existing Pages. I treat this as boilerplate, not a way to create Pages.
