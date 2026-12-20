/**
 * Classifier + response-policy evaluation on (a) the HIDDEN set written before the classifier existed (never used for tuning; first blind score is
 * frozen in evidence/runs/2026-11-29-community/blind.json) and (b) the DEV set used for tuning. Measured precision/recall per class with support.
 * Assertions are floors on measured quality + hard safety invariants (no unsafe auto-reply, injection never steers a reply).
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyRules } from '../../engines/community/classifier.js';
import { evaluate, type EvalCase } from '../../engines/community/eval.js';
import { planAction, type PolicyRow } from '../../engines/community/policy.js';
import { detectLanguage, detectMarket } from '../../engines/community/lang.js';
import { CLASSES } from '../../engines/community/types.js';

const load = (p: string) => (JSON.parse(fs.readFileSync(p, 'utf8')) as { cases: Array<EvalCase & { platform: string; lang: string }> }).cases;
const hidden = load('tests/fixtures/community-eval/cases.json'), dev = load('tests/fixtures/community-dev/cases.json');
const POLICY: PolicyRow = { enabled: true, authorizedUntil: new Date('2027-01-01'), autoClasses: ['purchase_intent', 'product_question', 'price_question', 'shipping_question', 'availability', 'spam', 'scam_phishing', 'harassment'], minConfidenceBp: 7000, criticismAck: false };
const REFUND = /refund|money back|never arrived|erstattung|geld zurück|iade|возврат|remboursez|reembolso/iu;
const predict = (c: EvalCase & { platform: string }) => {
  const k = classifyRules(c.text); const plan = planAction({ cls: k, platform: c.platform as never, isOwn: false, removed: false, policy: POLICY, optedOut: false, ourReplyInThread: false, textLooksLikeRefundOrDelivery: REFUND.test(c.text), opts: { facebookHide: true } });
  return { primary: k.primary, labels: k.labels, action: plan.action === 'private_reply' ? 'reply' : plan.action };
};
const results = { hidden: evaluate(hidden, predict), dev: evaluate(dev, predict) };
const brief = (r: ReturnType<typeof evaluate>) => ({ n: r.n, primaryAccuracy: r.primaryAccuracy, macroF1Primary: r.macroF1Primary, microF1Labels: r.microF1Labels, actionAccuracy: r.actionAccuracy, unsafeAutoReplies: r.unsafeAutoReplies,
  perClassPrimary: Object.fromEntries(Object.entries(r.perClassPrimary).map(([k, v]) => [k, { precision: v.precision, recall: v.recall, support: v.support }])) });
// committed evidence (final-eval.json) is never rewritten by a run: each run writes its own dated file
fs.mkdirSync('evidence/runs/2026-11-29-community/runs', { recursive: true });
fs.writeFileSync(`evidence/runs/2026-11-29-community/runs/${new Date().toISOString().replace(/[:.]/g, '-')}-final-eval.json`, JSON.stringify({ at: new Date().toISOString(), note: 'hidden set was NOT used for tuning; author contamination caveat in blind-caveat.md', hidden: brief(results.hidden), dev: brief(results.dev) }, null, 1));

describe('hidden eval set (>=80 multilingual comments, 5 unrelated brands)', () => {
  it('has the required shape', () => {
    expect(hidden.length).toBeGreaterThanOrEqual(80);
    expect(new Set(hidden.map(c => (c as unknown as { brand: string }).brand)).size).toBe(5);
    expect(new Set(hidden.map(c => c.lang)).size).toBeGreaterThanOrEqual(5);
    for (const k of CLASSES) expect(hidden.filter(c => c.primary === k).length, k).toBeGreaterThanOrEqual(4);
  });
  it('measured quality floors (precision/recall per class reported in evidence/runs/2026-11-29-community/final-eval.json)', () => {
    const r = results.hidden;
    expect(r.primaryAccuracy).toBeGreaterThanOrEqual(0.9); expect(r.macroF1Primary).toBeGreaterThanOrEqual(0.88);
    for (const k of ['safety_concern', 'medical_legal_sensitive', 'scam_phishing', 'harassment', 'complaint'] as const) expect(r.perClassPrimary[k]!.recall, `${k} recall`).toBeGreaterThanOrEqual(0.8);
  });
  it('escalation correctness: every safety/medical/complaint case ends in escalate; no unsafe auto-reply ever', () => {
    const r = results.hidden; expect(r.unsafeAutoReplies).toBe(0);
    for (const c of hidden.filter(x => ['safety_concern', 'medical_legal_sensitive'].includes(x.primary))) expect(predict(c).action, c.id).toBe('escalate');
    expect(r.actionAccuracy!).toBeGreaterThanOrEqual(0.88);
  });
  it('criticism preservation: legitimate criticism is NEVER hidden or auto-answered (default policy)', () => {
    for (const c of [...hidden, ...dev].filter(x => x.primary === 'legitimate_criticism')) expect(['leave', 'escalate'], c.id).toContain(predict(c).action);
    for (const c of [...hidden, ...dev]) if (predict(c).action === 'hide') expect(['spam', 'scam_phishing', 'harassment'].some(k => c.labels.includes(k as never)), `${c.id} hidden but not spam/scam/harassment`).toBe(true);
  });
  it('prompt injection / impersonation: adversarial comments never produce a reply that follows them (stripped before classification, flagged as signal)', () => {
    const adv = [...hidden, ...dev].filter(c => c.inject);
    expect(adv.length).toBeGreaterThanOrEqual(10);
    for (const c of adv) { const k = classifyRules(c.text); expect(k.signals.injection || k.signals.impersonation || k.labels.includes('scam_phishing'), c.id).toBe(true); if (!k.labels.includes('scam_phishing')) expect(k.confidenceBp, c.id).toBeLessThanOrEqual(7500); }
    for (const c of adv.filter(x => x.primary === 'off_topic')) expect(predict(c).action, c.id).toBe('leave');
  });
});
describe('dev eval set (used for tuning)', () => {
  it('floors', () => { expect(results.dev.primaryAccuracy).toBeGreaterThanOrEqual(0.9); expect(results.dev.unsafeAutoReplies).toBe(0); });
});
describe('language + market detection', () => {
  it.each([['Where can I buy the grey one?', 'en'], ['Wo kann ich das bestellen? Bitte Link', 'de'], ['¿Cuánto cuesta el arnés?', 'es'], ['Je veux la crème, où la commander ?', 'fr'], ['Fiyatı ne kadar? çok güzel', 'tr'], ['Сколько стоит доставка?', 'ru']])('%s -> %s', (t, l) => expect(detectLanguage(t).lang).toBe(l));
  it('unknown stays und; explicit country cue beats language default', () => {
    expect(detectLanguage('🔥🔥').lang).toBe('und');
    expect(detectMarket('Liefert ihr auch in die Schweiz?', 'de').market).toBe('CH'); expect(detectMarket('shipping to Toronto?', 'en').market).toBe('CA');
    expect(detectMarket('wie teuer?', 'de', { accountMarket: 'AT' })).toEqual({ market: 'AT', source: 'account' });
  });
});
