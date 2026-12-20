/** Platform method selection for conversion: which channel carries the product link (research 2026-11-29; unverified link behaviour stays OFF). */
import { allowPublicLink, privateReplyEligible, PLATFORM_RULES, type UnverifiedOptions } from '../community/platform-rules.js';
import type { Platform } from '../community/types.js';
import type { LinkMethod } from './router.js';

export interface MethodInput { platform: Platform; now: Date; commentAt: Date | null; isTopLevel: boolean; accountCountry: string | null; alreadyPrivateReplied: boolean; surface?: 'feed' | 'live'; liveBroadcastActive?: boolean | null;
  policy: { privateReplyEnabled: boolean; profileLinkSet: boolean }; userOptedOut: boolean; opts?: UnverifiedOptions }
export type MethodChoice = { method: LinkMethod | 'none'; sendVia: 'private_reply' | 'public_reply'; reason: string };
/** private reply (where eligible + enabled) > link in the public reply (only where clickable/allowed) > profile/channel link routing > none. */
export function selectMethod(i: MethodInput): MethodChoice {
  if (i.userOptedOut) return { method: 'none', sendVia: 'public_reply', reason: 'user_opted_out' };
  if (i.policy.privateReplyEnabled) {
    const e = privateReplyEligible(i.platform, { commentAt: i.commentAt, now: i.now, isTopLevel: i.isTopLevel, accountCountry: i.accountCountry, alreadyPrivateReplied: i.alreadyPrivateReplied,
      ...(i.surface && { surface: i.surface }), ...(i.liveBroadcastActive !== undefined && { liveBroadcastActive: i.liveBroadcastActive }) }, i.opts);
    if (e.ok) return { method: 'private_reply', sendVia: 'private_reply', reason: 'private_reply_eligible' };
  }
  if (allowPublicLink(i.platform, i.opts)) return { method: 'public_link', sendVia: 'public_reply', reason: 'link_allowed_in_public_reply' };
  if (i.policy.profileLinkSet) return { method: 'profile_link', sendVia: 'public_reply', reason: PLATFORM_RULES[i.platform].linkInPublicReply.note };
  return { method: 'none', sendVia: 'public_reply', reason: 'no_link_channel_available' };
}
