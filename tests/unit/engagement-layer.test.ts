/** ENG-01: objective-aware critic rules (reach / consider / convert), engagement-design normalisation and platform-penalised bait screening. */
import { describe, expect, it } from 'vitest';
import { critique, type BrandDNA, type Draft } from '../../engines/creative-intelligence/creative-critic.js';
import { normalizeEngagement, screenBait, mechanics, asObjective } from '../../engines/creative-intelligence/engagement.js';

const dna: BrandDNA = { brandId: 'b', category: 'scalp care', voice: ['calm'], bannedPhrases: ['regrow', 'balding'], productTerms: ['scalp serum kit'], benefits: ['a simple nightly scalp routine'], market: 'US', locale: 'en-US' };
const ctx = { dna, verifiedClaims: [], ownHistory: [], otherBrands: [] };
const reach = (over: Partial<Draft> = {}): Draft => ({ brandId: 'b', platform: 'tiktok', objective: 'reach',
  hook: 'Same bathroom light, two different nights', script: 'Bathroom light changes what you see. Compare photos taken the same way instead of guessing.',
  caption: 'Same light, same angle. What do you check first?', cta: 'Tell me what you check first in the comments',
  shots: [{ startS: 0, endS: 1.5, purpose: 'hook', description: 'mirror, overhead light on' }, { startS: 1.5, endS: 9, purpose: 'context', description: 'light off/on comparison' }, { startS: 9, endS: 12, purpose: 'cta', description: 'question on screen' }],
  engagement: { format: 'expectation_vs_reality', commentPrompt: 'What do you check first?', shareTrigger: { line: 'Send this to the friend who checks every mirror', recipient: 'a friend who worries quietly' } }, ...over });

describe('objective-aware critic', () => {
  it('a reach video passes without product, benefit, demo or commercial CTA when it carries an engagement mechanic', () => {
    const c = critique(reach(), ctx);
    expect(c.findings.filter(f => f.severity === 'block')).toEqual([]); expect(c.pass).toBe(true);
    expect(c.metrics.engagement_mechanics).toBe(2);
  });
  it('a reach video without any mechanic, or with a buy CTA, is blocked', () => {
    const c1 = critique(reach({ engagement: {} }), ctx); expect(c1.findings.map(f => f.code)).toContain('no_engagement_mechanic'); expect(c1.pass).toBe(false);
    const c2 = critique(reach({ cta: 'Shop the kit now' }), ctx); expect(c2.findings.find(f => f.code === 'weak_cta')?.severity).toBe('block');
    const c3 = critique(reach({ cta: 'Shop the kit now' }), { ...ctx, semantic: { cta: true } });   // a judge may lift weak_cta, never the objective mismatch
    expect(c3.findings.find(f => f.code === 'cta_objective_mismatch')?.severity).toBe('block'); expect(c3.pass).toBe(false);
  });
  it('convert keeps the original commercial contract (product, demo, commerce CTA); absent objective = convert', () => {
    const c = critique(reach({ objective: undefined }), ctx); const codes = c.findings.filter(f => f.severity === 'block').map(f => f.code);
    expect(codes).toEqual(expect.arrayContaining(['no_product_specifics', 'no_product_demo'])); expect(asObjective(undefined)).toBe('convert'); expect(asObjective('viral')).toBe('convert');
  });
  it('engagement bait is blocked in any objective; banned phrases in a share line are caught', () => {
    const c = critique(reach({ caption: 'Comment YES if you noticed it too' }), ctx); expect(c.findings.map(f => f.code)).toContain('engagement_bait_comment_baiting'); expect(c.pass).toBe(false);
    const c2 = critique(reach({ engagement: { shareTrigger: { line: 'Send this to your balding boyfriend', recipient: 'partner' } } }), ctx);
    expect(c2.findings.map(f => f.code)).toContain('brand_banned_phrase');
  });
});

describe('engagement CTA', () => {
  it('a direct question to the viewer counts as an engagement CTA; a bare statement or commerce line does not', async () => {
    const { ENGAGEMENT_CTA } = await import('../../engines/creative-intelligence/engagement.js');
    for (const q of ["what's your move when the wind picks up?", 'rate his reaction 1–10?', "who's the photographer in your group?", 'Be honest. What did we miss?', 'worst nickname you\'ve had from the lads? keep it clean-ish'])
      expect(ENGAGEMENT_CTA.test(q), q).toBe(true);
    for (const n of ['Shop the kit now', 'Link in bio', 'Same light, same angle.', 'Want thicker hair? Shop now']) expect(ENGAGEMENT_CTA.test(n), n).toBe(false);
    const c = critique(reach({ cta: "what's your move when the wind picks up?" }), ctx); expect(c.findings.map(f => f.code)).not.toContain('weak_cta');
  });
});

describe('bait screen', () => {
  it('flags quota/condition asks and lets genuine questions, send-to and save lines through', () => {
    for (const bad of ['Comment YES if this is you', 'like if you agree', 'Share this with 5 friends', 'tag 3 friends who need this', 'follow for follow', 'share to win', 'Like for yes or comment for no'])
      expect(screenBait(bad).some(h => h.severity === 'block'), bad).toBe(true);
    for (const bad of ['tag a friend who does this', 'Tag someone who needs this', 'Comment ROUTINE and I\'ll DM you the steps', 'follow for part 2'])
      expect(screenBait(bad).some(h => h.severity === 'block'), bad).toBe(true);
    expect(screenBait('Send this to the friend who checks every mirror')).toEqual([expect.objectContaining({ code: 'share_instruction', severity: 'warn' })]);
    for (const ok of ['What do you check first?', 'For the guy who says he does not do routines', 'Save this for your next barber visit', 'Comment your routine below, I read all of them', 'Part 2 tomorrow', 'link in bio', 'the price tag the shop shows'])
      expect(screenBait(ok), ok).toEqual([]);
  });
});

describe('normalizeEngagement', () => {
  it('normalises labels, drops empties and incomplete share triggers, caps length', () => {
    const e = normalizeEngagement({ format: ' POV / Mirror Moment ', share_trigger: { line: 'send to him', recipient: '' }, comment_prompt: '  ', save_reason: 'x'.repeat(500), loop_device: 'last frame = first frame' });
    expect(e).toEqual({ format: 'pov_mirror_moment', saveReason: 'x'.repeat(160), loopDevice: 'last frame = first frame' });
    expect(mechanics(e)).toEqual(['saveReason', 'loopDevice']); expect(normalizeEngagement(null)).toEqual({});
  });
});

describe('approved compliance lines (brand DNA)', () => {
  const dnaA = { ...dna, approvedLines: ['Scalp care, not a cure.', 'Thinking about medication? Talk to a doctor.', 'Things this kit will not do: regrow hair.'] };
  const withScript = (script: string) => critique(reach({ script }), { ...ctx, dna: dnaA });
  it('verbatim approved lines are not claim-scanned (case/whitespace-insensitive)', () => {
    expect(withScript('scalp care,  NOT a cure. Thinking about medication? Talk to a doctor.').pass).toBe(true);
    expect(withScript('Things this kit will not do: regrow hair.').pass).toBe(true);
    expect(critique(reach({ script: 'Scalp care, not a cure.' }), ctx).findings.map(f => f.code)).toContain('high_risk_claim_language');   // without the approved list it blocks
  });
  it('the same words outside an approved line are still blocked', () => {
    expect(withScript('This kit will regrow hair. Scalp care, not a cure.').findings.map(f => f.code)).toContain('brand_banned_phrase');
    expect(withScript('Recommended by a doctor. Scalp care, not a cure.').findings.map(f => f.code)).toContain('high_risk_claim_language');
  });
});
