/** Comment→DM funnel (2026-12-02 research §3.2/§9.1): 750/h ceiling, IG Live broadcast-only, IG replies-to-replies UNVERIFIED (fail closed). */
import { describe, expect, it } from 'vitest';
import { PLATFORM_RULES, privateReplyEligible, privateReplyHourlyCeiling } from '../../engines/community/platform-rules.js';
import { selectMethod } from '../../engines/conversion/methods.js';

const now = new Date('2026-12-02T12:00:00Z'); const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
const base = { commentAt: ago(1), now, isTopLevel: true, accountCountry: 'DE', alreadyPrivateReplied: false };

describe('platform rules: private replies', () => {
  it('IG and FB carry the documented 750/h ceiling; the policy cap never exceeds it', () => {
    expect(PLATFORM_RULES.instagram.privateReply.rateLimitPerHour).toBe(750); expect(PLATFORM_RULES.facebook.privateReply.rateLimitPerHour).toBe(750);
    expect(privateReplyHourlyCeiling('instagram', 5000)).toBe(750); expect(privateReplyHourlyCeiling('instagram', 200)).toBe(200);
    expect(privateReplyHourlyCeiling('tiktok', 40)).toBe(40);
  });
  it('IG message types: text only confirmed; FB: the full Send API', () => {
    expect(PLATFORM_RULES.instagram.privateReply.messageTypes).toEqual(['text']); expect(PLATFORM_RULES.facebook.privateReply.messageTypes).toEqual(['all_send_api']);
  });
  it('IG replies-to-replies are not marked verified: top level only unless explicitly opted in', () => {
    expect(PLATFORM_RULES.instagram.privateReply.firstLevelVerified).toBe(false);
    expect(privateReplyEligible('instagram', { ...base, isTopLevel: false })).toEqual({ ok: false, reason: 'first_level_comments_only' });
    expect(privateReplyEligible('instagram', { ...base, isTopLevel: false }, { igPrivateReplyNonTopLevel: true }).ok).toBe(true);
    // the opt-in never widens TikTok's verified first-level rule
    expect(privateReplyEligible('tiktok', { ...base, accountCountry: 'US', isTopLevel: false }, { igPrivateReplyNonTopLevel: true }).reason).toBe('first_level_comments_only');
    expect(privateReplyEligible('instagram', base).ok).toBe(true);
  });
  it('IG Live: only while the broadcast is positively known to be live (unknown => closed)', () => {
    expect(privateReplyEligible('instagram', { ...base, surface: 'live', liveBroadcastActive: true }).ok).toBe(true);
    expect(privateReplyEligible('instagram', { ...base, surface: 'live', liveBroadcastActive: false }).reason).toBe('live_broadcast_only');
    expect(privateReplyEligible('instagram', { ...base, surface: 'live' }).reason).toBe('live_broadcast_only');
    expect(privateReplyEligible('instagram', { ...base, surface: 'feed', commentAt: ago(24 * 6) }).ok).toBe(true);
    expect(privateReplyEligible('instagram', { ...base, commentAt: ago(24 * 7 + 1) }).reason).toBe('private_reply_window_expired');
  });
  it('method selection passes the Live state and the opt-in through', () => {
    const m = (o: object) => selectMethod({ platform: 'instagram', ...base, policy: { privateReplyEnabled: true, profileLinkSet: false }, userOptedOut: false, ...o });
    expect(m({}).method).toBe('private_reply'); expect(m({ surface: 'live' }).method).toBe('none');
    expect(m({ isTopLevel: false }).method).toBe('none'); expect(m({ isTopLevel: false, opts: { igPrivateReplyNonTopLevel: true } }).method).toBe('private_reply');
  });
});
