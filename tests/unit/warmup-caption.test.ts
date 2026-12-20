/** ADR-029: caption restrictions (raw-text link/hashtag detection, phrase lists) and the owner-override allowance. DB-free. */
import { describe, expect, it } from 'vitest';
import { loadWarmupPolicy } from '../../engines/warmup/policy.js';
import { checkCaption, countHashtags, stripAllowedPrompt } from '../../engines/warmup/caption.js';

const l = loadWarmupPolicy(); if (!l.ok) throw new Error(l.error); const C = l.policy.platforms.instagram!.content;
const holds = (cap: string, kw: string[] = []) => checkCaption(cap, C, kw.length ? { keywords: kw } : null);

describe('warm-up caption restrictions', () => {
  it('a clean educational caption passes', () => { expect(holds('3 signs your hairline is moving. Which one are you? #hairline #men #grooming').holds).toEqual([]); });
  it('links: URL, www, bare domain; but not ordinary sentences', () => {
    expect(holds('read https://scalpriva.com/kit now').holds[0]).toMatch(/^warmup_caption_link:https:\/\/scalpriva\.com\/kit/);
    expect(holds('see www.example.org').holds[0]).toMatch(/^warmup_caption_link/); expect(holds('visit scalpriva.com today').holds[0]).toMatch(/^warmup_caption_link:scalpriva\.com/);
    expect(holds('Honest talk.Really. e.g. this works i.e. fine').holds).toEqual([]);
  });
  it('bio-link CTA, sales CTA and health-claim wording each give their own code', () => {
    expect(holds('Link in bio!').holds).toEqual(['warmup_caption_bio_link_cta:link in bio']);
    expect(holds('Shop now - 20% off').holds.map(x => x.split(':')[0])).toEqual(['warmup_caption_cta']);
    expect(holds('This routine will regrow your hair, guaranteed').holds).toEqual(['warmup_caption_health_claim:regrow']);
    expect(holds('Haarausfall stoppen: garantiert').holds[0]).toMatch(/^warmup_caption_health_claim:/);
    expect(holds('secure your spot').holds).toEqual([]);   // word boundary: "secure" is not "cure"
  });
  it('hashtags are counted on the raw text and capped by the policy', () => {
    expect(countHashtags('#a #b, #c.#d &#38; text#no')).toBe(4);
    expect(holds('x #a #b #c #d #e #f').holds).toEqual(['warmup_caption_hashtags:count=6,max=5']);
  });
  it('owner override: only the "Comment HAIR for the link" prompt is allowed, and it is reported as owner_override', () => {
    const ok = holds('3 hairline myths. Comment HAIR for the link #hair', ['LINK', 'HAIR']);
    expect(ok.holds).toEqual([]); expect(ok.allowed).toEqual(['owner_override:comment_keyword_prompt:HAIR']);
    const bad = holds('Comment HAIR for the link or buy now at shop.example.com', ['HAIR']);
    expect(bad.holds.map(x => x.split(':')[0]).sort()).toEqual(['warmup_caption_cta', 'warmup_caption_link']);   // everything else is still held
    expect(holds('Comment HAIR for the link. Link in bio too', ['HAIR']).holds).toEqual(['warmup_caption_bio_link_cta:link in bio']);
  });
  it('by DEFAULT the "comment X for the link" prompt is a held CTA (no override = no allowance)', () => {
    expect(holds('3 hairline myths. Comment HAIR for the link #hair').holds).toEqual(['warmup_caption_cta:comment_for_link_prompt:Comment HAIR for the link']);
    expect(holds('Kommentiere HAAR für den Link').holds[0]).toMatch(/^warmup_caption_cta:comment_for_link_prompt:/);
    expect(holds('Tell me in the comments what you think').holds).toEqual([]);   // ordinary engagement question is not a link prompt
  });
  it('stripAllowedPrompt removes only the prompt', () => { expect(stripAllowedPrompt('Hook. Comment LINK and I send it. Bye', ['LINK'])).toMatchObject({ allowed: 'LINK' }); expect(stripAllowedPrompt('no prompt', ['LINK']).allowed).toBeNull(); });
});
