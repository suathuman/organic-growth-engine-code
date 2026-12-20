/**
 * Comment intelligence (Extension 004): purchase intent, product questions, objections, complaints — rule + lexicon classifier
 * with measurable precision/recall (evaluateClassifier) and persistence onto oge.research_comments. Multi-label.
 * Order of reasoning: seller spam -> no intents; negated purchase -> objection; product questions need interrogative form.
 * Comment text is untrusted data (prompt-injection text is just text here). Commenter handles are pseudonymised at ingestion.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { compile, LEXICON_VERSION, PATTERNS, PURCHASE_NEGATION, QUESTION_ANY, QUESTION_START, SPAM_PATTERNS, STATEMENT_OK_PRODUCT, type Intent } from './comment-lexicon.js';

export { LEXICON_VERSION, type Intent };
export const INTENTS: Intent[] = ['purchase_intent', 'product_question', 'objection', 'complaint'];
const RX = Object.fromEntries(INTENTS.map(i => [i, PATTERNS[i].map(p => ({ p, rx: compile(p) }))])) as Record<Intent, Array<{ p: string; rx: RegExp }>>;
const SPAM = SPAM_PATTERNS.map(compile); const QSTART = compile(QUESTION_START); const QANY = compile(QUESTION_ANY); const STMT = compile(STATEMENT_OK_PRODUCT); const NEG = compile(PURCHASE_NEGATION);

export interface Classification { intents: Intent[]; spam: boolean; evidence: Array<{ intent: Intent; pattern: string }> }
export function classifyComment(raw: string): Classification {
  const text = String(raw ?? '').normalize('NFKC').trim().slice(0, 2000);
  if (!text) return { intents: [], spam: false, evidence: [] };
  if (SPAM.some(r => r.test(text))) return { intents: [], spam: true, evidence: [] };
  const isQuestion = /[?？]/.test(text) || QSTART.test(text) || QANY.test(text);
  const hits = new Map<Intent, string>();
  for (const i of INTENTS) for (const { p, rx } of RX[i]) if (rx.test(text)) { hits.set(i, p); break; }
  if (NEG.test(text)) { hits.delete('purchase_intent'); if (!hits.has('objection')) hits.set('objection', 'negated purchase'); }   // "I would never buy this" is an objection, not demand
  if (hits.has('product_question') && !isQuestion && !STMT.test(text)) hits.delete('product_question');
  // a complaint about an order already placed is not a purchase signal ("refund", "never arrived" are not "I want to buy")
  return { intents: INTENTS.filter(i => hits.has(i)), spam: false, evidence: [...hits].map(([intent, pattern]) => ({ intent, pattern })) };
}

export interface IntentScore { tp: number; fp: number; fn: number; precision: number | null; recall: number | null; f1: number | null; support: number }
export interface EvalReport { perIntent: Record<Intent, IntentScore>; microPrecision: number | null; microRecall: number | null; n: number; errors: Array<{ text: string; expected: Intent[]; got: Intent[] }> }
const ratio = (a: number, b: number) => (b === 0 ? null : a / b);
/** Measured on a labelled set. precision = null when the classifier never predicted the intent (not 1.0, not 0). */
export function evaluateClassifier(labelled: Array<{ text: string; labels: Intent[] }>, classify: (t: string) => { intents: Intent[] } = classifyComment): EvalReport {
  const per = Object.fromEntries(INTENTS.map(i => [i, { tp: 0, fp: 0, fn: 0, precision: null, recall: null, f1: null, support: 0 } as IntentScore])) as Record<Intent, IntentScore>; const errors: EvalReport['errors'] = [];
  for (const l of labelled) { const got = classify(l.text).intents; const exp = new Set(l.labels);
    for (const i of INTENTS) { const g = got.includes(i), e = exp.has(i); if (e) per[i].support++; if (g && e) per[i].tp++; else if (g) per[i].fp++; else if (e) per[i].fn++; }
    if (got.length !== exp.size || got.some(g => !exp.has(g))) errors.push({ text: l.text, expected: [...exp], got }); }
  let tp = 0, fp = 0, fn = 0;
  for (const i of INTENTS) { const s = per[i]; s.precision = ratio(s.tp, s.tp + s.fp); s.recall = ratio(s.tp, s.tp + s.fn); s.f1 = s.precision !== null && s.recall !== null && s.precision + s.recall > 0 ? (2 * s.precision * s.recall) / (s.precision + s.recall) : null; tp += s.tp; fp += s.fp; fn += s.fn; }
  return { perIntent: per, microPrecision: ratio(tp, tp + fp), microRecall: ratio(tp, tp + fn), n: labelled.length, errors };
}

/** Classify every not-yet-classified comment of one run (idempotent; re-running with a new lexicon version reclassifies). */
export async function classifyStoredComments(pool: Pool, scope: Scope & { brandId: string }, o: { actorRunId?: string; limit?: number } = {}): Promise<{ classified: number; withIntent: number; spam: number }> {
  return withScope(pool, scope, async c => {
    const rows = (await c.query(`SELECT id, text FROM oge.research_comments WHERE brand_id=$1 AND ($2::uuid IS NULL OR actor_run_id=$2) AND classifier_version IS DISTINCT FROM $3 ORDER BY id LIMIT $4`, [scope.brandId, o.actorRunId ?? null, LEXICON_VERSION, o.limit ?? 5000])).rows;
    let withIntent = 0, spam = 0;
    for (const r of rows) { const k = classifyComment(r.text); if (k.intents.length) withIntent++; if (k.spam) spam++;
      await c.query(`UPDATE oge.research_comments SET intents=$2, classifier_version=$3, classified_at=now() WHERE id=$1`, [r.id, k.spam ? ['spam'] : k.intents, LEXICON_VERSION]); }
    return { classified: rows.length, withIntent, spam };
  });
}

export interface DemandSummary { total: number; byIntent: Record<Intent, number>; share: Record<Intent, number>; topPosts: Array<{ postExternalId: string | null; purchase: number; questions: number; objections: number; complaints: number }>; evidenceCommentIds: Record<Intent, string[]> }
/** Aggregated customer-demand signal for a brand (feeds insights). Counts classified, non-spam comments only. */
export async function demandSummary(pool: Pool, scope: Scope & { brandId: string }, o: { sinceDays?: number } = {}): Promise<DemandSummary> {
  return withScope(pool, scope, async c => {
    const rows = (await c.query(`SELECT id, post_external_id, intents FROM oge.research_comments WHERE brand_id=$1 AND classifier_version IS NOT NULL AND NOT ('spam' = ANY(intents)) AND ($2::int IS NULL OR fetched_at > now() - ($2 || ' days')::interval)`, [scope.brandId, o.sinceDays ?? null])).rows;
    const by = Object.fromEntries(INTENTS.map(i => [i, 0])) as Record<Intent, number>; const ev = Object.fromEntries(INTENTS.map(i => [i, [] as string[]])) as Record<Intent, string[]>; const posts = new Map<string | null, { purchase: number; questions: number; objections: number; complaints: number }>();
    for (const r of rows) for (const i of (r.intents ?? []) as Intent[]) { if (!(i in by)) continue; by[i]++; if (ev[i].length < 20) ev[i].push(r.id);
      const p = posts.get(r.post_external_id) ?? { purchase: 0, questions: 0, objections: 0, complaints: 0 }; if (i === 'purchase_intent') p.purchase++; else if (i === 'product_question') p.questions++; else if (i === 'objection') p.objections++; else p.complaints++; posts.set(r.post_external_id, p); }
    const total = rows.length; const share = Object.fromEntries(INTENTS.map(i => [i, total ? by[i] / total : 0])) as Record<Intent, number>;
    return { total, byIntent: by, share, topPosts: [...posts].map(([postExternalId, v]) => ({ postExternalId, ...v })).sort((a, b) => b.purchase - a.purchase || b.questions - a.questions).slice(0, 5), evidenceCommentIds: ev };
  });
}
