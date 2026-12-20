/** CRE-04: tournament stages (~20 → 5 → ≤3 → 1): screening, evidence-weighted ranking, family-diverse finalists, own-pick tie-break. */
import { describe, expect, it } from 'vitest';
import { runHookTournament, type BrandDNA } from '../../engines/creative-intelligence/creative-critic.js';

const dna: BrandDNA = { brandId: 'b', category: 'apparel', voice: [], bannedPhrases: ['cheap'], productTerms: ['Afterglow Shell'], benefits: [], market: 'US', locale: 'en-US' };
const C = (text: string, family: string) => ({ text, family });
describe('runHookTournament', () => {
  it('screens clichés, banned phrases and over-long hooks; a repeated hook is ranked with a novelty penalty, not screened', () => {
    const t = runHookTournament([C('A real game changer for nights', 'x_one'), C('The cheap way to be seen', 'x_two'), C(Array(16).fill('word').join(' '), 'x_three'), C('Seen at night in the Afterglow Shell', 'repeat')], null, [], dna, ['Seen at night in the Afterglow Shell']);
    expect(t.screened.map(s => s.reason)).toEqual(['cliche', 'brand_banned_phrase', 'too_long']); expect(t.winner).toMatchObject({ family: 'repeat', rationale: { novelty: -0.3 } });
    expect(runHookTournament([C('A real game changer for nights', 'x_one')], null, [], dna, []).winner).toBeNull();
  });
  it('without evidence the drafter\'s own pick wins ties; with experiment lift the measured family wins; finalists prefer distinct families', () => {
    const own = C('Flash on: the Afterglow Shell lights up', 'flash');
    const cands = [C('Flash again: Afterglow Shell glows white', 'flash'), C('Afterglow Shell for $129 tonight', 'price'), C('Afterglow Shell vs a dark street', 'contrast')];
    expect(runHookTournament(cands, own, [], dna, []).winner!.text).toBe(own.text);
    const t = runHookTournament(cands, own, [{ family: 'price', lift: 0.5, n: 200, source: 'experiment', refs: ['e1'] }], dna, []);
    expect(t.winner!.family).toBe('price'); expect(t.finalists.map(f => f.family)).toEqual(['price', 'flash', 'contrast']);
    expect(t.shortlist.length).toBeLessThanOrEqual(5); expect(t.finalists.length).toBeLessThanOrEqual(3);
  });
  it('20 entries → shortlist of 5 → 3 finalists', () => {
    const cands = Array.from({ length: 20 }, (_, i) => C(`Afterglow Shell idea number ${i} for riders`, `fam_${i % 4}`));
    const t = runHookTournament(cands, null, [], dna, []); expect(t.entered).toBe(20); expect(t.shortlist).toHaveLength(5); expect(t.finalists).toHaveLength(3);
    expect(new Set(t.finalists.map(f => f.family)).size).toBe(3);
  });
});
