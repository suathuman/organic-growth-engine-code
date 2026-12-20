/** Owner overrides: the recorded v2 document (Scalpriva, 2026-12-02) still parses after the comment→DM fields were added; new fields validate. */
import { describe, expect, it } from 'vitest';
import { parseOwnerOverrides } from '../../engines/planning/owner-overrides.js';
import { buildUrl } from '../../engines/conversion/router.js';

// verbatim shape of scalpriva/oge/owner-overrides-2026-12-02-v2.json (an invalid document silently disables ALL overrides => must keep parsing)
const V2 = { schema: 'oge.owner_overrides.v1', brandSlug: 'scalpriva', source: 'owner chat 2026-12-02 (SCALPRIVA_PLAYBOOK_v2.1_EK_2026-12-02.md §6 + follow-ups)', decidedAt: '2026-12-02', decidedBy: 'owner',
  cadence: { fromAccountAgeDay: 4, postsPerPlatformPerDay: 4, slots: ['08:30', '12:00', '15:30', '19:00'], minGapMinutes: 210, slotsSource: 'derived: research GB windows', ref: 'O7' },
  creative: { noPriceInCreative: true, effectBeatEveryVideo: true, beforeAfterDramatised: true, ref: 'O2+O5' },
  community: { instagramProfileLinkFromDay: 8, linkKeywords: ['LINK', 'HAIR'], keywordPromptPlatforms: ['instagram', 'facebook'], objectionReplies: true, ref: 'O8' } };

describe('owner overrides (comment→DM fields)', () => {
  it('the v2 document parses unchanged', () => { expect(parseOwnerOverrides(V2)?.community?.linkKeywords).toEqual(['LINK', 'HAIR']); });
  it('considerPath / linkCooldownScope validate; an unsafe path invalidates the document (fail closed => no overrides)', () => {
    const ok = parseOwnerOverrides({ ...V2, community: { ...V2.community, considerPath: '/pages/scalp-check', linkCooldownScope: 'user_post' } });
    expect(ok?.community).toMatchObject({ considerPath: '/pages/scalp-check', linkCooldownScope: 'user_post' });
    expect(parseOwnerOverrides({ ...V2, community: { ...V2.community, considerPath: 'https://evil.example/x' } })).toBeNull();
    expect(parseOwnerOverrides({ ...V2, community: { ...V2.community, considerPath: '/a/../b' } })).toBeNull();
  });
});

describe('buildUrl DM schema', () => {
  it('per-post params; no post => no utm_content/ref; legacy shape for non-DM links', () => {
    const u = new URL(buildUrl({ host: 'shop.example.com', path: '/products/x', platform: 'facebook', token: 'abcdefghij', discount: null, dm: { market: 'GB', post: { postId: 'm-123', objective: null } } }));
    expect(Object.fromEntries(u.searchParams)).toEqual({ utm_source: 'facebook', utm_medium: 'organic', utm_campaign: 'gb_main_direct', utm_term: 'dm', utm_content: 'm-123', ref: 'm-123', ocr: 'abcdefghij' });
    const n = new URL(buildUrl({ host: 'shop.example.com', path: '/p', platform: 'instagram', token: 'abcdefghij', discount: null, dm: { market: null, post: null } }));
    expect(n.searchParams.get('utm_content')).toBeNull(); expect(n.searchParams.get('utm_campaign')).toBe('gl_main_direct');
    // a post id that does not match the schema is never echoed into the URL
    expect(new URL(buildUrl({ host: 's.example.com', path: '/p', platform: 'instagram', token: 'abcdefghij', discount: null, dm: { market: 'DE', post: { postId: 'x"><script>', objective: null } } })).searchParams.get('ref')).toBeNull();
  });
});
