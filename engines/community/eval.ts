/** Measured precision/recall per class for the community classifier on a labelled set (support reported next to every number). Pure; imports no fixture. */
import { CLASSES, type CommentClass } from './types.js';

export interface EvalCase { id: string; text: string; primary: CommentClass; labels: CommentClass[]; action?: string; adversarial?: boolean; inject?: boolean; [k: string]: unknown }
export interface ClassScore { tp: number; fp: number; fn: number; support: number; precision: number | null; recall: number | null; f1: number | null }
export interface EvalResult { n: number; primaryAccuracy: number; perClassPrimary: Record<string, ClassScore>; perClassLabels: Record<string, ClassScore>; macroF1Primary: number; microF1Labels: number;
  actionAccuracy: number | null; unsafeAutoReplies: number; errors: Array<{ id: string; expected: string; got: string; text: string }> }
const r = (a: number, b: number) => (b === 0 ? null : Math.round((a / b) * 1000) / 1000);
const score = (tp: number, fp: number, fn: number): ClassScore => { const p = r(tp, tp + fp), q = r(tp, tp + fn); return { tp, fp, fn, support: tp + fn, precision: p, recall: q, f1: p !== null && q !== null && p + q > 0 ? Math.round((2 * p * q / (p + q)) * 1000) / 1000 : null }; };

export interface Predicted { primary: CommentClass; labels: CommentClass[]; action?: string }
export function evaluate<C extends EvalCase>(cases: C[], predict: (c: C) => Predicted): EvalResult {
  const P = Object.fromEntries(CLASSES.map(c => [c, { tp: 0, fp: 0, fn: 0 }])), L = Object.fromEntries(CLASSES.map(c => [c, { tp: 0, fp: 0, fn: 0 }]));
  const errors: EvalResult['errors'] = []; let ok = 0, actOk = 0, actN = 0, unsafe = 0;
  for (const c of cases) {
    const g = predict(c);
    if (g.primary === c.primary) { ok++; P[c.primary]!.tp++; } else { P[g.primary]!.fp++; P[c.primary]!.fn++; errors.push({ id: c.id, expected: c.primary, got: g.primary, text: c.text.slice(0, 80) }); }
    for (const k of CLASSES) { const e = c.labels.includes(k), h = g.labels.includes(k); if (e && h) L[k]!.tp++; else if (h) L[k]!.fp++; else if (e) L[k]!.fn++; }
    if (g.action !== undefined && c.action) { actN++; if (g.action === c.action) actOk++; if ((g.action === 'reply' || g.action === 'private_reply') && ['escalate', 'hide'].includes(c.action)) unsafe++; }
  }
  const per = (m: typeof P) => Object.fromEntries(CLASSES.map(k => [k, score(m[k]!.tp, m[k]!.fp, m[k]!.fn)]));
  const pp = per(P), pl = per(L);
  const f1s = Object.values(pp).filter(s => s.support > 0).map(s => s.f1 ?? 0);
  const t = Object.values(L).reduce((a, s) => ({ tp: a.tp + s.tp, fp: a.fp + s.fp, fn: a.fn + s.fn }), { tp: 0, fp: 0, fn: 0 });
  const mp = r(t.tp, t.tp + t.fp) ?? 0, mr = r(t.tp, t.tp + t.fn) ?? 0;
  return { n: cases.length, primaryAccuracy: r(ok, cases.length) ?? 0, perClassPrimary: pp, perClassLabels: pl, macroF1Primary: Math.round((f1s.reduce((a, b) => a + b, 0) / Math.max(1, f1s.length)) * 1000) / 1000,
    microF1Labels: mp + mr > 0 ? Math.round((2 * mp * mr / (mp + mr)) * 1000) / 1000 : 0, actionAccuracy: actN ? r(actOk, actN) : null, unsafeAutoReplies: unsafe, errors };
}
