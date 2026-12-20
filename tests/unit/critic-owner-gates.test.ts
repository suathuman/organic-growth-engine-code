/** Critic hard gates from the owner decisions (2026-12-02):
 *  O2 (brand rule): no price anywhere in the video copy / on screen / voice / caption / shot directions;
 *  O5 (brand rule): the effect (transformation) beat in every video — allowed in REACH briefs (a story beat, not a sales CTA);
 *  GLOBAL: an AI-generated result/transformation shot needs an on-screen "Dramatisation" label in that shot + the AI-content disclosure, and must not be
 *  framed as a real customer / review / diary. Untagged result shots are detected lexically (fail closed). */
import { describe, expect, it } from 'vitest';
import { critique, creativeGates, isEffectShot, PRICE_RE, type BrandDNA, type CreativeRules, type Draft, type Shot } from '../../engines/creative-intelligence/creative-critic.js';

const dna: BrandDNA = { brandId: 'b', category: 'scalp care', voice: ['calm'], bannedPhrases: ['balding'], productTerms: ['scalp serum kit'], benefits: ['a simple nightly scalp routine'], market: 'GB', locale: 'en-GB' };
const RULES: CreativeRules = { noPrice: true, effectBeatEveryVideo: true };
const ctx = { dna, verifiedClaims: [], ownHistory: [], otherBrands: [], rules: RULES };
const effect = (o: Partial<Shot> = {}): Shot => ({ startS: 9, endS: 13, purpose: 'effect', description: 'same friends, same table; his hair visibly fuller at month 6', onScreenText: 'Month 6 · Dramatisation', ...o });
const reach = (over: Partial<Draft> = {}): Draft => ({ brandId: 'b', platform: 'tiktok', objective: 'reach', disclosure: { aiGenerated: true },
  hook: 'The lads had jokes about his hairline', script: 'Same table, same mates. Month 3, month 6. Nobody is laughing at the next dinner.',
  caption: 'Same table, six months on. Who notices first?', cta: 'Tell me who in your group would notice first',
  shots: [{ startS: 0, endS: 1.5, purpose: 'hook', description: 'friends laughing at a dinner table' }, { startS: 1.5, endS: 9, purpose: 'context', description: 'nightly routine in the bathroom' }, effect(), { startS: 13, endS: 15, purpose: 'cta', description: 'question on screen' }],
  engagement: { format: 'storytime', commentPrompt: 'Who in your group would notice first?' }, ...over });
const codes = (d: Draft, c = ctx) => critique(d, c).findings.filter(f => f.severity === 'block').map(f => f.code);

describe('B/O5 effect beat in reach briefs', () => {
  it('a reach video with a labelled, disclosed AI effect beat passes (the effect beat is not a sales CTA)', () => {
    const c = critique(reach(), ctx); expect(c.findings.filter(f => f.severity === 'block')).toEqual([]); expect(c.pass).toBe(true); expect(c.metrics.effect_shots).toBe(1);
  });
  it('owner rule: a video without an effect beat is blocked (any objective); without the rule it is not', () => {
    const none = reach({ shots: reach().shots.filter(s => s.purpose !== 'effect').map(s => (s.purpose === 'cta' ? { ...s, startS: 9 } : s)), script: 'Same table, same mates.' });
    expect(codes(none)).toContain('no_effect_beat'); expect(codes(none, { ...ctx, rules: {} })).not.toContain('no_effect_beat');
  });
  it('an untagged result shot is still detected as an effect shot (lexical, fail closed)', () => {
    expect(isEffectShot({ startS: 0, endS: 1, purpose: 'reveal', description: 'his crown looks thicker hair six months later' })).toBe(true);
    expect(isEffectShot({ startS: 0, endS: 1, purpose: 'context', description: 'pouring coffee, the result is a calm morning' })).toBe(false);
  });
});

describe('E2 AI result shots (global)', () => {
  it('missing on-screen Dramatisation label → hard fail, also when untagged and the rules are off', () => {
    expect(codes(reach({ shots: reach().shots.map(s => (s.purpose === 'effect' ? effect({ onScreenText: 'Month 6' }) : s)) }))).toContain('ai_result_without_dramatisation_label');
    const untagged = reach({ shots: reach().shots.map(s => (s.purpose === 'effect' ? { startS: 9, endS: 13, purpose: 'reveal' as const, description: 'month 6: fuller hair at the same table' } : s)) });
    expect(creativeGates(untagged, {}).map(f => f.code)).toContain('ai_result_without_dramatisation_label');
    expect(codes(reach({ shots: reach().shots.map(s => (s.purpose === 'effect' ? effect({ onScreenText: 'Month 6 · dramatized' }) : s)) }))).not.toContain('ai_result_without_dramatisation_label');
  });
  it('platform AI-content disclosure not set → hard fail; real footage (synthetic:false) is exempt from the AI rules', () => {
    expect(codes(reach({ disclosure: undefined }))).toContain('ai_result_without_ai_disclosure');
    const real = reach({ disclosure: undefined, shots: reach().shots.map(s => (s.purpose === 'effect' ? effect({ synthetic: false, onScreenText: 'Month 6' }) : s)) });
    expect(codes(real)).not.toContain('ai_result_without_ai_disclosure'); expect(codes(real)).not.toContain('ai_result_without_dramatisation_label');
  });
  it('framed as a real customer / review / diary → hard fail', () => {
    for (const t of ['Real customer results after 6 months', 'My hair diary, week 12 update', 'Honest review: I tried it for 3 months', 'Not sponsored, this is my hair'])
      expect(codes(reach({ caption: t }))).toContain('ai_result_framed_as_real');
    expect(codes(reach({ caption: 'Same table, six months on. Who notices first?' }))).not.toContain('ai_result_framed_as_real');
  });
});

describe('E1/O2 no price in creative (brand rule)', () => {
  it('currency amounts and price words anywhere in the video copy are blocked', () => {
    for (const over of [{ script: 'Only £29 for the kit' }, { cta: 'Tell me if 19.99 GBP is worth it' }, { caption: 'Cheaper than a barber visit' }, { hook: 'The price nobody talks about' },
      { shots: [...reach().shots.slice(0, 3), { startS: 13, endS: 15, purpose: 'cta' as const, description: 'price tag in frame', onScreenText: '$39' }] }, { script: 'Save 20% off tonight' }])
      expect(codes(reach(over as Partial<Draft>))).toContain('price_in_creative');
  });
  it('no false positive on time words, "free check" or numbers that are not prices; off when the rule is off', () => {
    expect(codes(reach())).not.toContain('price_in_creative');
    expect(PRICE_RE.test('Month 3, week 12, day 1 vs day 90, take the free scalp check')).toBe(false);
    for (const t of ['a month later', 'under 60 seconds', 'for just 2 minutes', 'no big deal', 'shot in 1080p', 'try it tonight', 'what would you budget for a haircut?']) expect(PRICE_RE.test(t), t).toBe(false);
    for (const t of ['thirty quid a pack', '29€', '£0.49 a day', 'Three haircuts cost more than this', '70% off', 'twenty-nine pounds']) expect(PRICE_RE.test(t), t).toBe(true);
    expect(codes(reach({ script: 'Only £29 for the kit' }), { ...ctx, rules: {} })).not.toContain('price_in_creative');
  });
});

describe('E2 cannot be bypassed by the drafter', () => {
  it('a drafter-claimed synthetic:false is dropped by the schema; a synthetic release treats every result shot as AI', async () => {
    const { BriefDraftSchema } = await import('../../apps/worker/cycle-handlers.js');
    const raw = { hypothesis: 'x'.repeat(30), target_audience: 'men 25-40 UK', product_relevance: 'hero product', hook_strategy: 'mates at a table', retention_strategy: 'time line to month six', conversion_objective: 'reach',
      draft: { hook: 'h', script: 's', caption: 'c', cta: 'Tell me', shots: [{ startS: 0, endS: 1, purpose: 'hook', description: 'x' }, { startS: 1, endS: 5, purpose: 'effect', description: 'month 6', onScreenText: 'Month 6', synthetic: false }, { startS: 5, endS: 6, purpose: 'cta', description: 'q' }] } };
    const parsed = BriefDraftSchema.parse(raw); expect('synthetic' in parsed.draft.shots[1]!).toBe(false);
    const d = { ...reach(), shots: parsed.draft.shots as Shot[], disclosure: undefined };
    expect(creativeGates(d, {}).map(f => f.code)).toEqual(expect.arrayContaining(['ai_result_without_dramatisation_label', 'ai_result_without_ai_disclosure']));
    const human = { ...d, shots: d.shots.map(s => (s.purpose === 'effect' ? { ...s, synthetic: false } : s)) };   // a human storyboard may say "real footage"…
    expect(creativeGates(human, {}).map(f => f.code)).not.toContain('ai_result_without_dramatisation_label');
    expect(creativeGates(human, {}, { assumeSynthetic: true }).map(f => f.code)).toContain('ai_result_without_dramatisation_label');   // …but not when the asset is synthetic
    expect(creativeGates({ ...human, caption: 'Real customer results' }, {}).map(f => f.code)).toContain('ai_result_framed_as_real');      // real-framing checked for any result shot
  });
});

describe('owner follow-ups 2026-12-02: keyword prompt on IG/FB, dramatised before/after', () => {
  const R2: CreativeRules = { ...RULES, commentKeywordPrompt: { keywords: ['HAIR', 'LINK'], platforms: ['instagram', 'facebook'] }, beforeAfterDramatised: true };
  const kw = (platform: Draft['platform'], cta: string, rules: CreativeRules = R2) => critique(reach({ platform, cta }), { ...ctx, rules });
  it('"Comment HAIR for the link" passes on Instagram / Facebook (owner rule, recorded as a warn), stays blocked on TikTok / YouTube and without the rule', () => {
    for (const p of ['instagram', 'facebook_reels'] as const) { const c = kw(p, 'Comment HAIR for the link'); expect(c.findings.filter(f => f.severity === 'block').map(f => f.code)).toEqual([]); expect(c.findings.map(f => f.code)).toContain('engagement_bait_comment_baiting'); }
    expect(kw('instagram', "Comment LINK and I'll DM you").findings.filter(f => f.severity === 'block')).toEqual([]);
    for (const p of ['tiktok', 'youtube_shorts'] as const) expect(kw(p, 'Comment HAIR for the link').findings.filter(f => f.severity === 'block').map(f => f.code)).toContain('engagement_bait_comment_baiting');
    expect(kw('instagram', 'Comment HAIR for the link', RULES).pass).toBe(false);                                     // other brands / no override
    expect(kw('instagram', 'Comment YES for the link').findings.filter(f => f.severity === 'block').map(f => f.code)).toContain('engagement_bait_comment_baiting');   // not an owner keyword
  });
  it('"before and after" passes only with labelled + disclosed AI result shots; unlabelled, undisclosed, real-footage or without the rule stays blocked', () => {
    const ba = (o: Partial<Draft> = {}, rules: CreativeRules = R2) => critique(reach({ caption: 'Same table, before and after. Who notices first?', ...o }), { ...ctx, rules }).findings.filter(f => f.severity === 'block').map(f => f.code);
    expect(ba()).toEqual([]);
    expect(ba({}, RULES)).toContain('high_risk_claim_language');
    expect(ba({ disclosure: undefined })).toContain('high_risk_claim_language');
    expect(ba({ shots: reach().shots.map(s => (s.purpose === 'effect' ? effect({ onScreenText: 'Month 6' }) : s)) })).toContain('high_risk_claim_language');
    expect(ba({ shots: reach().shots.map(s => (s.purpose === 'effect' ? effect({ synthetic: false }) : s)) })).toContain('high_risk_claim_language');
    expect(ba({ caption: 'Before and after: clinically proven' })).toContain('high_risk_claim_language');      // every other risky word still blocked
  });
});

describe('owner rules → drafter prompt (same conditions as the critic)', () => {
  it('keyword exception only for IG/FB; before/after wording only under the flag; other brands get nothing', async () => {
    const { ownerRulesPrompt } = await import('../../apps/worker/cycle-handlers.js');
    const { creativeRulesOf, parseOwnerOverrides } = await import('../../engines/planning/owner-overrides.js');
    const o = parseOwnerOverrides({ schema: 'oge.owner_overrides.v1', brandSlug: 'scalpriva', source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner',
      creative: { noPriceInCreative: true, effectBeatEveryVideo: true, beforeAfterDramatised: true }, community: { linkKeywords: ['HAIR', 'LINK'], keywordPromptPlatforms: ['instagram', 'facebook'] } });
    const r = creativeRulesOf(o); expect(r.commentKeywordPrompt).toEqual({ keywords: ['HAIR', 'LINK'], platforms: ['instagram', 'facebook'] }); expect(r.beforeAfterDramatised).toBe(true);
    expect(ownerRulesPrompt(r, 'instagram')).toContain('Comment HAIR / LINK for the link'); expect(ownerRulesPrompt(r, 'facebook_reels')).toContain('keyword prompt');
    expect(ownerRulesPrompt(r, 'tiktok')).not.toContain('keyword prompt'); expect(ownerRulesPrompt(r, 'tiktok')).toContain('"before and after" / progress framing is allowed ONLY');
    expect(creativeRulesOf(null)).toEqual({ noPrice: false, effectBeatEveryVideo: false });
    expect(parseOwnerOverrides({ ...o, community: { linkKeywords: ['HAIR'], keywordPromptPlatforms: ['tiktok'] } })).toBeNull();   // TikTok / YouTube cannot be granted (no comment→DM)
  });
});
