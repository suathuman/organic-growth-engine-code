/** Owner follow-up 2026-12-02: deterministic guards around LLM objection replies. */
import { describe, expect, it } from 'vitest';
import { NEVER_TEXT, RED_CLAIMS } from '../../engines/community/objection-reply.js';
import { parseObjectionBank } from '../../apps/operator/objection-bank.js';

describe('objection reply guards', () => {
  it('refund / reaction / medication / minors / self-harm / legal never reach the LLM', () => {
    for (const t of ['I want a refund', 'gave me a rash', 'my scalp is burning', 'what dose with minoxidil?', "I'm 16 is it ok", 'at school they laugh', 'i want to kill myself', 'my lawyer will hear about this']) expect(NEVER_TEXT.test(t), t).toBe(true);
    for (const t of ['this is a scam lol', 'just shave it mate', 'not worth it']) expect(NEVER_TEXT.test(t), t).toBe(false);
  });
  it('the bank\'s RED claims are blocked by name; the bank\'s AMBER lines pass', () => {
    for (const t of ['it regrows hair', 'stops hair loss', 'clinically proven', 'blocks DHT', 'no side effects', 'a natural alternative to minoxidil', '1,800 satisfied men', '+18 hairs per cm']) expect(RED_CLAIMS.test(t), t).toBe(true);
    for (const t of ["It's scalp care for thicker-looking hair, not magic, and you get 120 days to see if it does anything for you.", 'no pills, no prescription']) expect(RED_CLAIMS.test(t), t).toBe(false);
  });
  it('bank parser: cards, A/B/C lines, owner placeholders skipped', () => {
    const r = parseObjectionBank('### O11 · "How long until it works?"\n**Underneath:** wants a timeline.\n\n**Comment replies**\n- A: Months, not days.\n- B: It is [KIT: frequency].\n\n**Reply video: x**\n');
    expect(r.cards).toEqual([{ id: 'O11', title: 'How long until it works?', underneath: 'wants a timeline.', replies: [{ variant: 'A', text: 'Months, not days.' }] }]); expect(r.skipped).toEqual(['O11:B (owner placeholder)']);
  });
});
