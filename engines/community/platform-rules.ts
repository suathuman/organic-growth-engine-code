/**
 * Platform community rules AS DATA with a `verified` flag + source (docs/research/community-accounts-apis-2026-11-29.md, fetched 2026-11-29).
 * Anything the research does not confirm is `verified:false` and sits behind an option that defaults to OFF.
 */
import type { Platform } from './types.js';

export interface PlatformRules {
  publicReply: { supported: boolean; verified: boolean };
  /** comment -> private message */
  privateReply: { supported: boolean; verified: boolean; windowMs: number; perComment: number; regionsOnly?: string[]; regionsExcluded?: string[];
    /** only top-level comments get a private reply. `firstLevelVerified:false` = the docs are silent: fail closed (top level only) unless UnverifiedOptions opts in */
    firstLevelOnly?: boolean; firstLevelVerified?: boolean;
    /** provider ceiling on private-reply calls per hour per account (Meta rate-limiting doc, 2026-12-02: 750/h per IG professional account / FB Page) */
    rateLimitPerHour?: number;
    /** IG Live: a private reply to a live comment is only possible DURING the broadcast (IG private-replies doc, 2026-12-02) */
    liveWindow?: 'broadcast_only';
    /** message types confirmed for a private reply: IG plain text only (buttons/templates unconfirmed); FB: everything the Send API allows */
    messageTypes?: Array<'text' | 'all_send_api'>;
    note: string };
  hide: { supported: boolean; verified: boolean; reversible: boolean; note: string };
  push: { webhook: boolean; verified: boolean; note: string };
  /** are URLs typed in a public comment reply clickable / allowed? unknown => UNVERIFIED => profile-link routing is the default */
  linkInPublicReply: { clickable: boolean | null; verified: boolean; note: string };
  maxReplyChars: number; maxReplyCharsVerified: boolean;
  readbackReplies: boolean;
}
export const EEA_CH_UK = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO', 'CH', 'GB'];

export const PLATFORM_RULES: Record<Platform, PlatformRules> = {
  instagram: {
    publicReply: { supported: true, verified: true },    // POST /{ig-comment-id}/replies; top-level, non-hidden comments only [S31]
    // verified: window, 1 per comment, 24h follow-up, 750/h, Live during the broadcast only. NOT verified: private replies to replies (docs silent) -> top level only.
    privateReply: { supported: true, verified: true, windowMs: 7 * 86_400_000, perComment: 1, firstLevelOnly: true, firstLevelVerified: false, rateLimitPerHour: 750, liveWindow: 'broadcast_only', messageTypes: ['text'],
      note: '1 message, <=7 days (Live: during the broadcast only), follow-up only after the user replies (24h), 750 calls/h per account [S30][rate-limiting 2026-12-02]; replies-to-replies UNVERIFIED' },
    hide: { supported: true, verified: true, reversible: true, note: 'hide=true on the comment (provider-contracts §1.6)' },
    push: { webhook: true, verified: true, note: 'webhook field `comments`; Advanced Access; retried up to 36h [S33][S35]' },
    linkInPublicReply: { clickable: null, verified: false, note: 'UNVERIFIED: no link rule found for IG comment replies; links in comments are generally not clickable -> profile-link routing' },
    maxReplyChars: 2200, maxReplyCharsVerified: false, readbackReplies: true,
  },
  facebook: {
    publicReply: { supported: true, verified: true },    // POST /{object-id}/comments [S21]
    privateReply: { supported: true, verified: true, windowMs: 7 * 86_400_000, perComment: 1, rateLimitPerHour: 750, messageTypes: ['all_send_api'], note: '1 Messenger message, <=7 days, continue only after the user replies (24h), 750 calls/h per Page [S22][rate-limiting 2026-12-02]' },
    hide: { supported: true, verified: false, reversible: true, note: 'UNVERIFIED endpoint detail (pages_manage_engagement covers it per [S27])' },
    push: { webhook: true, verified: true, note: 'Page webhook field `feed` (item=comment) [S26]' },
    linkInPublicReply: { clickable: null, verified: false, note: 'UNVERIFIED: no link rule found for Page comment replies' },
    maxReplyChars: 8000, maxReplyCharsVerified: false, readbackReplies: true,
  },
  youtube: {
    publicReply: { supported: true, verified: true },    // comments.insert, 50 units [S40]; needs the owner's express consent for automation [S45]
    privateReply: { supported: false, verified: true, windowMs: 0, perComment: 0, note: 'no DM API' },
    hide: { supported: true, verified: true, reversible: true, note: 'setModerationStatus heldForReview (reversible); `rejected` is irreversible and is NOT used automatically [S44]' },
    push: { webhook: false, verified: true, note: 'commentThreads is poll-only [S42]' },
    linkInPublicReply: { clickable: false, verified: true, note: 'links in Shorts comments are not clickable [S46] -> channel/profile link routing' },
    maxReplyChars: 10000, maxReplyCharsVerified: false, readbackReplies: true,
  },
  tiktok: {
    publicReply: { supported: true, verified: true },    // /business/comment/reply/create/ on owned videos [S4]; needs Accounts API access form
    privateReply: { supported: true, verified: true, windowMs: 48 * 3_600_000, perComment: 1, regionsOnly: ['US', 'VN', 'ID', 'TH'], regionsExcluded: EEA_CH_UK, firstLevelOnly: true, note: 'Comment-to-Message: first-level comment, <=48h, US/VN/ID/TH accounts only; 10 msgs/48h after each user message [S7][S9]' },
    hide: { supported: true, verified: true, reversible: true, note: '/business/comment/hide/ (HIDE/UNHIDE) [S4]' },
    push: { webhook: true, verified: false, note: '`comment.update` exists [S4]; signature scheme for Business API webhooks UNVERIFIED' },
    linkInPublicReply: { clickable: null, verified: false, note: 'UNVERIFIED: no link rule found' },
    maxReplyChars: 150, maxReplyCharsVerified: false, readbackReplies: true,
  },
};

/** Options that unlock behaviour the research does NOT confirm (all default OFF). */
export interface UnverifiedOptions { linkInPublicReply?: Partial<Record<Platform, boolean>>; facebookHide?: boolean; tiktokWebhook?: boolean;
  /** IG: private replies to non-top-level comments (replies). Meta docs are silent -> OFF by default */
  igPrivateReplyNonTopLevel?: boolean }
export const allowPublicLink = (p: Platform, o: UnverifiedOptions = {}): boolean => PLATFORM_RULES[p].linkInPublicReply.clickable === true || o.linkInPublicReply?.[p] === true;

/** Per-hour private-reply ceiling for an account: the operator's cap, never above the provider's documented limit. */
export const privateReplyHourlyCeiling = (p: Platform, policyCap: number): number => Math.min(policyCap, PLATFORM_RULES[p].privateReply.rateLimitPerHour ?? policyCap);

/** Can a private reply be sent for this comment right now? (window, region, first-level, Live broadcast). Pure. Fail closed on anything unknown. */
export function privateReplyEligible(p: Platform, a: { commentAt: Date | null; now: Date; isTopLevel: boolean; accountCountry: string | null; alreadyPrivateReplied: boolean;
  /** 'live' = comment on an IG Live broadcast; `liveBroadcastActive` must be positively known true */ surface?: 'feed' | 'live'; liveBroadcastActive?: boolean | null }, o: UnverifiedOptions = {}): { ok: boolean; reason?: string } {
  const r = PLATFORM_RULES[p].privateReply;
  if (!r.supported) return { ok: false, reason: 'platform_has_no_private_reply' };
  if (a.alreadyPrivateReplied) return { ok: false, reason: 'one_private_reply_per_comment' };
  if (!a.commentAt) return { ok: false, reason: 'comment_time_unknown' };
  if (a.now.getTime() - a.commentAt.getTime() > r.windowMs) return { ok: false, reason: 'private_reply_window_expired' };
  if (a.now.getTime() < a.commentAt.getTime() - 5 * 60_000) return { ok: false, reason: 'comment_time_in_future' };
  if (r.firstLevelOnly && !a.isTopLevel && !(r.firstLevelVerified === false && p === 'instagram' && o.igPrivateReplyNonTopLevel === true)) return { ok: false, reason: 'first_level_comments_only' };
  if (a.surface === 'live' && r.liveWindow === 'broadcast_only' && a.liveBroadcastActive !== true) return { ok: false, reason: 'live_broadcast_only' };
  if (r.regionsOnly) { if (!a.accountCountry) return { ok: false, reason: 'account_region_unknown' }; if (!r.regionsOnly.includes(a.accountCountry)) return { ok: false, reason: 'region_not_eligible' }; }
  if (r.regionsExcluded && a.accountCountry && r.regionsExcluded.includes(a.accountCountry)) return { ok: false, reason: 'region_excluded' };
  return { ok: true };
}
