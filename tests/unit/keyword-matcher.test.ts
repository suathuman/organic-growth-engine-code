/** Looser O8 keyword matcher (comment→DM research 2026-12-02 §9.3): keyword + ≤3 fillers, emoji, '#', doubled letters, one transposition, European link words; sentences rejected (near-miss logged). */
import { describe, expect, it } from 'vitest';
import { isLinkKeywordComment, matchLinkKeyword } from '../../engines/planning/owner-overrides.js';
import { classifyRules } from '../../engines/community/classifier.js';

const KW = ['HAIR'];
describe('matchLinkKeyword', () => {
  it.each(['HAIR', 'hair', 'HAIR please', 'hair!!', 'Hair!!!', '#hair', 'hair 🙏', 'HAIR 🙏🙏🙏🙏', '  hair.  ', 'hairr', 'haaair', 'hiar', 'hair pls', 'hair bitte', 'hair per favore', 'hair svp', 'hair por favor', 'send me hair', 'HAIR HAIR', 'yes HAIR'])(
    'triggers: %s', t => expect(isLinkKeywordComment(t, KW)).toBe('HAIR'));
  it.each(['link', 'link pls', 'Link bitte', 'lien svp', 'enlace por favor', 'link per favore', 'linkje graag', 'link 🔗', 'LINK!!', 'linkkk', 'send me the link', 'odkaz prosze', 'länk tack', 'linkki kiitos'])(
    'a generic link word triggers while a keyword prompt runs: %s', t => expect(isLinkKeywordComment(t, KW)).toBe('link'));
  it('a configured LINK keyword is returned as configured; the brand keyword wins over a generic link word', () => {
    expect(isLinkKeywordComment('link pls', ['LINK', 'HAIR'])).toBe('LINK'); expect(isLinkKeywordComment('hair link please', ['HAIR'])).toBe('HAIR');
  });
  it.each(['my hair is falling out', 'this link is broken', 'nice hair', 'fair', 'pair', 'air', 'hai', 'hairy legs', 'what is the link for?', 'hair hair hair loss'])(
    'does not trigger: %s', t => expect(isLinkKeywordComment(t, KW)).toBeNull());
  it('no keyword configured => nothing triggers (not even "link")', () => { expect(isLinkKeywordComment('link', [])).toBeNull(); expect(isLinkKeywordComment('HAIR', [])).toBeNull(); });
  it('near-misses are reported for tuning (keyword present, comment rejected)', () => {
    expect(matchLinkKeyword('my hair is falling out', KW).nearMiss).toEqual({ token: 'hair', reason: 'unknown_words' });
    expect(matchLinkKeyword('hair please please thanks thanks', KW).nearMiss).toEqual({ token: 'hair', reason: 'too_many_words' });
    expect(matchLinkKeyword('great video', KW)).toEqual({ keyword: null, nearMiss: null });
  });
});

describe('classifier with the looser matcher', () => {
  it('"HAIR 🙏🙏🙏🙏" is purchase intent, not spam; the keyword and near-misses are recorded as signals', () => {
    const c = classifyRules('HAIR 🙏🙏🙏🙏', { linkKeywords: KW });
    expect(c.primary).toBe('purchase_intent'); expect(c.labels).not.toContain('spam'); expect(c.signals.linkKeyword).toBe('HAIR'); expect(c.confidenceBp).toBeGreaterThanOrEqual(7000);
    const n = classifyRules('my hair is falling out', { linkKeywords: KW }); expect(n.labels).not.toContain('purchase_intent'); expect(n.signals.keywordNearMiss?.token).toBe('hair');
    // the emoji-run spam rule still applies to comments that are not a keyword answer
    expect(classifyRules('🔥🔥🔥🔥 follow me', { linkKeywords: KW }).labels).toContain('spam');
  });
  it('"link bitte" is purchase intent with a confident class', () => {
    const c = classifyRules('link bitte', { linkKeywords: KW }); expect(c.primary).toBe('purchase_intent'); expect(c.confidenceBp).toBeGreaterThanOrEqual(7000);
  });
});
