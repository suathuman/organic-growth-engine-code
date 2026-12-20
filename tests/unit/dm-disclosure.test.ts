/** Automated-DM disclosure + human path (Meta messaging policy; DE / EU AI Act Art. 50): present in every template language, passes the verifier, enforced for DMs. */
import { describe, expect, it } from 'vitest';
import { DM_DISCLOSURE, DM_DISCLOSURE_BASIC, TEMPLATE_LANGS, T, render, withDisclosure } from '../../engines/community/templates.js';
import { emptyFacts, verifyReply } from '../../engines/community/verifier.js';
import { allowApprovedTemplate } from '../../engines/community/facts.js';

const URL = 'https://shop.example.com/products/x?utm_source=instagram&ocr=abcdefghij';
const facts = () => ({ ...emptyFacts(), allowedHosts: ['shop.example.com'], urls: [URL] });

describe('DM disclosure', () => {
  it.each(TEMPLATE_LANGS)('%s: the first DM with the disclosure passes the verifier; without it, a DM is rejected', lang => {
    const body = render(T[lang].private_link[0]!, { product: 'Scalp Serum', link: URL }).text;
    const ok = verifyReply({ text: withDisclosure(body, lang), lang, platform: 'instagram', facts: facts(), allowUrl: true, dm: true });
    expect(ok.violations).toEqual([]);
    expect(verifyReply({ text: body, lang, platform: 'instagram', facts: facts(), allowUrl: true, dm: true }).violations).toContain('dm_disclosure_missing');
    expect(verifyReply({ text: body, lang, platform: 'instagram', facts: facts(), allowUrl: true }).ok).toBe(true);   // public replies: no disclosure required
    expect(DM_DISCLOSURE[lang]).toMatch(/STOP/);
    // the keyword-free variant (inbound handling off) is accepted too and promises no keywords
    const basic = withDisclosure(body, lang, { keywords: false }); expect(basic.endsWith(DM_DISCLOSURE_BASIC[lang])).toBe(true); expect(DM_DISCLOSURE_BASIC[lang]).not.toMatch(/STOP/);
    expect(verifyReply({ text: basic, lang, platform: 'instagram', facts: facts(), allowUrl: true, dm: true }).violations).toEqual([]);
  });
  it('withDisclosure is idempotent', () => { const t = withDisclosure('Hi', 'en'); expect(withDisclosure(t, 'en')).toBe(t); });
  it('an approved owner template may state claims the verifier otherwise forbids, verbatim only', () => {
    const tpl = "Here's the 2-min nightly scalp routine from the video {{link}} Scalp care, not a cure. Or take the free Scalp Check first. Questions? Just reply.";
    const text = withDisclosure(render(tpl, { link: URL }).text, 'en');
    const plain = verifyReply({ text, lang: 'en', platform: 'instagram', facts: facts(), allowUrl: true, dm: true });
    expect(plain.violations).toEqual(expect.arrayContaining(['forbidden_claim:medical_claim', 'forbidden_claim:free_or_discount']));
    const f = facts(); allowApprovedTemplate(f, tpl);
    expect(verifyReply({ text, lang: 'en', platform: 'instagram', facts: f, allowUrl: true, dm: true }).violations).toEqual([]);
    // a claim NOT in the approved text is still caught
    expect(verifyReply({ text: `${text} It cures hair loss.`, lang: 'en', platform: 'instagram', facts: f, allowUrl: true, dm: true }).violations).toContain('forbidden_claim:medical_claim');
  });
});
