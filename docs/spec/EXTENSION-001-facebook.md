# OGE Master Architecture — Extension 001 (Facebook Pages & Reels)

Status: **accepted as permanent source of truth alongside `ORGANIC_GROWTH_ENGINE_MASTER.md` v1.0** (received 2026-11-28 from the user).
Precedence: the Master stays in force; this extension adds requirements and never weakens an existing one. Implementation
decisions, research results and evidence are tracked in `docs/decisions/ADR-016…`, `docs/research/facebook-*.md`,
`docs/acceptance/register.md` (T21, T22) — not edited into this text. The directive below is kept verbatim.

---

# OGE — Architecture Extension & Development Directive 001

## 1. Permanent scope expansion

Add Facebook Pages and Facebook Reels as a mandatory, first-class fourth organic growth platform alongside Instagram, TikTok and YouTube.

This is not an optional integration or a simple cross-posting feature. Facebook must participate in the entire Organic Growth Engine research, account provisioning, profile management, creative strategy, publishing, community management, geographic intelligence, sales attribution and continuous learning lifecycle.

Preserve every existing requirement in ORGANIC_GROWTH_ENGINE_MASTER.md.

## 2. Facebook infrastructure

Design and implement:

- Facebook Page Provisioning Engine
- Meta Business Portfolio integration
- Facebook Page Profile Manager
- Facebook Reels Publishing Adapter
- Facebook Insights Adapter
- Facebook Community Manager
- Facebook Competitor Intelligence
- Facebook Geographic Distribution Engine
- Facebook Creative Adaptation Engine

Each brand must have its own independently managed Facebook Page with verified ownership, Page ID, permissions, assets, market configuration, publishing policy and analytics.

Prefer official Meta APIs. Where production Page creation is restricted, implement a compliant assisted onboarding flow using Meta Business Suite and authorized local browser capabilities.

Do not bypass identity checks, platform security or access restrictions.

## 3. Publishing implementation

Research and validate the current Meta Graph API version and Facebook Page Reels API.

Official reference:

https://developers.facebook.com/docs/graph-api/reference/page/video_reels/

Evaluate and implement supported capabilities for:

- START and FINISH upload phases
- Secure media upload
- Scheduled publishing
- AI-generated content disclosure
- Correct Page identity verification
- Remote processing and publication verification
- Retry classification and rate limiting
- Ambiguous remote operation reconciliation
- Cancellation where supported
- Duplicate publication prevention
- Token expiry and permission revocation
- Publication evidence and audit logs

Prevent duplicate Facebook publications caused by Instagram automatic cross-sharing combined with independent Facebook publishing.

Reuse existing Guardian, CAS, idempotency, fencing, budget ledger and tenant isolation infrastructure. Do not create a weaker parallel security implementation.

## 4. Geographic intelligence

Investigate the current semantics, eligibility and actual effects of Facebook Reels API feed_targeting, targeting, geo_locations, countries and locales parameters.

Do not assume that an accepted targeting parameter guarantees organic recommendation in the selected country.

Integrate measured geographic performance into the existing Global Market Engine.

Support independent US, UK and European market strategies, verified localization and geographic reporting without misrepresenting business location or ownership.

## 5. Apify Facebook intelligence

Evaluate Facebook Reels, Page Posts and Comments Actor candidates.

Apply existing source rights, schema validation, cost controls, pagination, deduplication, reliability benchmarking and research coverage requirements.

Facebook research must include successful and unsuccessful competitor content, hook mechanisms, audience reactions, product interest and platform-specific creative patterns.

Use official Meta Insights APIs for our own authorized Pages.

Do not introduce new paid services without approval.

## 6. Platform-independent publishing architecture

Refactor only where needed so Facebook is not hardcoded as an exception.

The system must support platform-specific:

- Account lifecycle
- Capability discovery
- Creative adaptation
- Media requirements
- Disclosure requirements
- Publishing schedules
- Verified remote publication
- Analytics normalization
- Community operations
- Commercial attribution

Reuse approved master media where appropriate to reduce generation costs while preserving platform-specific creative quality.

## 7. Independent audit of current progress

Review existing P0, P1, R and M implementation evidence.

Pay particular attention to:

- Remaining partial #14b authorization and parent-account visibility
- RLS bypass through privileged database roles
- Cross-brand foreign keys and storage access
- Hierarchical budget reservations and concurrent spending
- Idempotency across local and remote operation boundaries
- CAS integrity and adapter input immutability
- Semantic product claims beyond lexical caption matching
- VAD, transcription and OCR performance on larger held-out datasets
- Real short-form media with noise, music, fast cuts and multiple speakers
- Backup restoration and measurable RPO/RTO
- Provider-specific webhook verification
- SSRF, prompt injection and secrets isolation

Preserve all existing tests and evidence. Add independent negative tests, fault injection, concurrency tests and regression tests where material.

Do not optimize for test count alone.

## 8. Acceptance gate expansion

Preserve existing T01–T20 identifiers and historical evidence.

Add:

T21 — Facebook Page Provisioning & Profile Management.

T22 — Facebook Reels Publishing & Recovery.

Expand relevant existing acceptance criteria, especially T01, T02, T04, T07, T13, T14, T15, T17, T18, T19 and T20, to include Facebook where applicable.

T20 must ultimately cover the four-platform operational lifecycle.

Do not mark any gate LIVE_VERIFIED without actual live evidence.

## 9. Continue development without unnecessary blocking

Separate work requiring user credentials from work that can proceed independently.

While B1–B6 are pending, continue all valuable independent implementation, research, adapter development, technical validation and regression testing.

Bundle genuine user authorization and budget requirements. Expand B4 to include Facebook Page ownership, Meta permissions and publishing verification.

For the seven educational videos and Chase Heaven Reels, continue exploring lawful and permitted access methods. Record exact missing coverage and never fabricate completed video analysis.

Prioritize genuine operational autonomy, high-quality content, reliable account management, four-platform automatic publishing and sustainable organic sales.

Protect existing projects and do not make destructive architectural changes without evidence.

## 10. Next progress report

Report:

- Actual code implemented
- Exact remaining defects
- Test results with evidence
- Updated acceptance gate status
- Facebook integration status
- Actual publishing capabilities
- Live versus mocked verification
- Blocked tasks and specific reasons
- Independent work that can proceed immediately
- Next highest-value implementation steps

Maintain the Master Architecture and its versioned extensions as the project's permanent source of truth.
