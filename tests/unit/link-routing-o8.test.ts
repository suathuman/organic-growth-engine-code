/** O8 routing per platform: Instagram/Facebook → comment-to-DM (private reply) within 7 days; TikTok private reply excludes UK/EEA accounts and YouTube has
 *  no DM API → they fall back to the existing public-reply / profile-link path (never a typed link in a comment). Keyword classifier trigger. */
import { describe, expect, it } from 'vitest';
import { selectMethod } from '../../engines/conversion/methods.js';
import { classifyRules } from '../../engines/community/classifier.js';

const NOW = new Date('2026-12-02T12:00:00Z'); const at = new Date('2026-12-02T11:00:00Z');
const m = (platform: 'instagram' | 'facebook' | 'tiktok' | 'youtube', o: { country?: string | null; privateReply?: boolean; profileLink?: boolean; commentAt?: Date } = {}) =>
  selectMethod({ platform, now: NOW, commentAt: o.commentAt ?? at, isTopLevel: true, accountCountry: o.country === undefined ? 'GB' : o.country, alreadyPrivateReplied: false,
    policy: { privateReplyEnabled: o.privateReply ?? true, profileLinkSet: o.profileLink ?? true }, userOptedOut: false });

describe('O8 link channel per platform', () => {
  it('Instagram / Facebook: private reply (comment → DM) inside the 7-day window', () => {
    expect(m('instagram')).toMatchObject({ method: 'private_reply', sendVia: 'private_reply' }); expect(m('facebook').method).toBe('private_reply');
    expect(m('instagram', { commentAt: new Date('2026-11-24T11:00:00Z'), profileLink: false }).method).toBe('none');    // window expired, no profile link → human
  });
  it('TikTok UK account: no private reply (region excluded) → profile link route; US account → private reply', () => {
    expect(m('tiktok', { country: 'GB' })).toMatchObject({ method: 'profile_link', sendVia: 'public_reply' });
    expect(m('tiktok', { country: 'US' }).method).toBe('private_reply');
    expect(m('tiktok', { country: 'GB', profileLink: false }).method).toBe('none');
  });
  it('YouTube: no DM API → channel/profile link route', () => {
    expect(m('youtube')).toMatchObject({ method: 'profile_link', sendVia: 'public_reply' });
  });
});

describe('O8 keyword trigger', () => {
  it('a comment that IS the owner keyword is confident purchase intent (language-less one-word reply answered in English)', () => {
    const c = classifyRules('SCALP', { linkKeywords: ['SCALP'] });
    expect(c.labels).toContain('purchase_intent'); expect(c.confidenceBp).toBeGreaterThanOrEqual(7000); expect(c.lang).toBe('en');
    expect(classifyRules('SCALP').labels).not.toContain('purchase_intent');                         // no keyword configured → no trigger
    expect(classifyRules('my scalp itches after this', { linkKeywords: ['SCALP'] }).labels).not.toContain('purchase_intent');
  });
  it('protective labels still win over the keyword', () => {
    const c = classifyRules('LINK', { linkKeywords: ['LINK'] }); expect(c.primary).toBe('purchase_intent');
    const s = classifyRules('this burned my scalp, I need a doctor. LINK', { linkKeywords: ['LINK'] }); expect(s.primary).toBe('safety_concern');
  });
});
