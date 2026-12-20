/**
 * Independent creative critic + hook tournament (pre-live §5). Deterministic, explainable checks that run on ANY creative draft
 * (whoever or whatever wrote it — an LLM backend is BLOCKED until an LLM API credential exists, see llm-gateway.ts):
 *  - generic / cliché language, missing product specifics, missing benefit, missing or weak CTA → commercially weak;
 *  - repetition against the brand's own recent creatives and SIMILARITY ACROSS BRANDS (undifferentiated strategies);
 *  - unverified claim terms (must map to marketable verified product claims), high-risk claim language;
 *  - storyboard contract: hook inside the platform hook window, product reveal timing, CTA timing, total duration fits platform;
 *  - brand DNA: banned phrases, required voice markers;
 *  - AI result/transformation shots (GLOBAL hard gate): an on-screen "Dramatisation" label on the shot, the platform AI-content disclosure set,
 *    and no real-customer / review / diary framing anywhere in the draft;
 *  - brand creative rules (owner overrides, per brand): no price anywhere in the video copy (O2), an effect beat in every video (O5).
 * "Technically valid" is never enough: a draft passes only if it is specific, differentiated, compliant and commercially complete.
 * Hook tournament ranks candidate hooks by evidence (measured lift of their hook family from research insights / experiments),
 * product relevance and novelty; unmeasured families get an exploration prior, never a fabricated score.
 */
import { asObjective, COMMERCE_CTA, ENGAGEMENT_CTA, engagementText, mechanics, screenBait, type EngagementDesign, type Objective } from './engagement.js';
export interface BrandDNA { brandId: string; category: string; voice: string[]; bannedPhrases: string[]; productTerms: string[]; benefits: string[]; market: string; locale: string;
  /** Human-approved compliance / transparency lines (e.g. "Scalp care, not a cure. Talk to a doctor."). Masked from the claim scans ONLY when they occur
   *  verbatim (whitespace/case-insensitive); the same words anywhere else are still scanned. Set by the brand manifest, never by a draft. */
  approvedLines?: string[] }
/** `effect` = the transformation / result beat of the story (O5). It is a story beat, not a sales CTA, and is allowed in every objective. */
export interface Shot { startS: number; endS: number; purpose: 'hook' | 'context' | 'demo' | 'proof' | 'reveal' | 'effect' | 'cta' | 'transition'; description: string; onScreenText?: string; voiceover?: string;
  /** is the shot AI-generated? undefined = unknown → treated as AI-generated for result shots (fail closed); false only for real footage */
  synthetic?: boolean }
export interface Draft { brandId: string; platform: 'instagram' | 'tiktok' | 'youtube_shorts' | 'facebook_reels'; hook: string; script: string; caption: string; cta: string; shots: Shot[];
  /** ENG-01: what the video is for (default convert = the original commercial contract) and how it earns engagement */
  objective?: Objective; engagement?: EngagementDesign;
  /** platform AI-content disclosure the release must carry (the publish manifest takes `synthetic` from the asset row; preflight denies an undisclosed synthetic asset) */
  disclosure?: { aiGenerated?: boolean } }
/** Per-brand creative rules from the owner overrides (absent = off). */
export interface CreativeRules { noPrice?: boolean; effectBeatEveryVideo?: boolean;
  /** owner O8 follow-up: a "Comment HAIR/LINK for the link" prompt is allowed for these keywords ONLY on these platforms (where comment→private reply works) */
  commentKeywordPrompt?: { keywords: string[]; platforms: string[] };
  /** owner O5 follow-up: "before and after"-style progress wording is allowed when the result shots are labelled AI dramatisations (all E2 gates pass) */
  beforeAfterDramatised?: boolean }
const DRAFT_PLATFORM: Record<string, string> = { instagram: 'instagram', facebook_reels: 'facebook', facebook: 'facebook', tiktok: 'tiktok', youtube_shorts: 'youtube', youtube: 'youtube' };
/** the keyword of a "comment WORD …" prompt, or null */
const promptKeyword = (match: string) => /\b(?:[Cc]omment|[Tt]ype|[Dd]rop)\s+["'“‘]?([A-Za-z]{2,24})["'”’]?/.exec(match)?.[1] ?? null;
/** owner-allowed keyword prompt? exact keyword from the override, and the draft's platform is one the owner allowed (IG / FB only by schema) */
export function ownerAllowsKeywordPrompt(d: Pick<Draft, 'platform'>, match: string, rules: CreativeRules): boolean {
  const k = rules.commentKeywordPrompt; const kw = promptKeyword(match);
  return !!k && !!kw && k.platforms.includes(DRAFT_PLATFORM[d.platform] ?? d.platform) && k.keywords.some(x => x.toUpperCase() === kw.toUpperCase()) && kw === kw.toUpperCase();
}

/** O2: currency amounts and price words. Scanned on the RAW text (approved lines are not masked: a price is never "approved copy"). */
export const PRICE_RE = /[£$€¥₺]\s?\d|\b\d+(?:[.,]\d{1,2})?\s?(?:[£$€]|(?:pence|pounds?|quid|bucks|dollars?|euros?|usd|gbp|eur|lira)\b)|\b(?:usd|gbp|eur)\s?\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)(?:[- ]\w+)?\s(?:pence|pounds?|quid|bucks|dollars?|euros?)\b|\b(?:price[ds]?|pricing|costs?|cheap(?:er|est)?|affordable|discount(?:ed)?|on sale|half price|bargain)\b|\b\d+\s?% off\b/i;
/** Result / transformation language in a shot: detected lexically so an untagged result shot cannot slip through (fail closed). */
export const RESULT_RE = /\b(?:transformation|results? (?:after|in|of|shot|reveal)|after (?:\d+|one|two|three|six|nine|twelve) (?:weeks?|months?)|(?:\d+|one|two|three|six|nine|twelve) (?:weeks?|months?) later|month \d+|week \d+|day \d+ vs|(?:fuller|thicker|denser) (?:hair|hairline|crown)|hair ?(?:re)?growth|regrow\w*|hairline (?:filled|fuller|back)|before[- ]and[- ]after|before\s?\/\s?after)\b/i;
/** Framing an AI result as a real person's experience. */
export const REAL_FRAMING_RE = /\b(?:real (?:customer|client|user|results?|review|story|person)|verified (?:buyer|purchase|customer)|customer (?:review|story|results?)|reviews?\b|testimonial|honest review|not sponsored|unsponsored|my (?:results?|journey|progress|diary|hair diary)|diary|vlog|day \d+ of (?:using|my)|week \d+ update|update:? (?:month|week) \d+|i (?:tried|used) (?:it|this) for|this is (?:me|my hair)|unedited|no filter|100% real|actual (?:results?|customer))\b/i;
const DRAMATISATION_RE = /\bdramati[sz]ation\b|\bdramati[sz]ed\b/i;
const shotText = (s: Shot) => `${s.description} ${s.onScreenText ?? ''} ${s.voiceover ?? ''}`;
export const isEffectShot = (s: Shot) => s.purpose === 'effect' || RESULT_RE.test(shotText(s));
/** Video copy that the owner's no-price rule covers: everything the viewer reads or hears, the caption and the CTA, and the shot directions (a price tag in frame). */
const videoCopy = (d: Draft) => [d.hook, d.script, d.caption, d.cta, ...d.shots.map(shotText), engagementText(d.engagement)].join(' \n ');
export interface Finding { code: string; severity: 'block' | 'warn'; detail: string }
export interface Critique { pass: boolean; score: number; findings: Finding[]; metrics: Record<string, number> }

const CLICHES = ['game changer', 'game-changer', 'next level', 'must-have', 'must have', 'you won\'t believe', 'life-changing', 'elevate your', 'take it to the next', 'unleash', 'revolutionary', 'best ever', 'like never before', 'look no further', 'say goodbye to', 'transform your life', 'ultimate', 'insane', 'trust me', 'link in bio for more info', 'don\'t miss out', 'high quality', 'premium quality', 'amazing product', 'perfect for everyone'];
const HIGH_RISK = /\b(cure|heal|treat|clinical(ly)?|proven|guarantee[sd]?|medical|anti[- ]?aging|weight loss|before and after|doctor|dermatologist|fda|100% (safe|natural))\b/i;
const CLAIMY = /\b(waterproof|water[- ]reactive|changes colou?r|organic|vegan|recycled|sustainable|hypoallergenic|uv[- ]?protect\w*|spf\s?\d+|odou?r[- ]free|stain[- ]proof|bpa[- ]free|dishwasher[- ]safe|non[- ]toxic)\b/gi;
const CTA_VERBS = /\b(shop|get yours|get (it|one|your)|order|tap|grab|buy|try|see (it|the)|check (it|out)|link|bio|comment|save this|follow|find (it|us|the)|available)\b/i;
export const PLATFORM = { instagram: { maxS: 90, hookS: 1.5 }, tiktok: { maxS: 60, hookS: 1.5 }, youtube_shorts: { maxS: 60, hookS: 2 }, facebook_reels: { maxS: 90, hookS: 2 } } as const;

const STOP = new Set(['the','a','an','and','or','of','to','in','on','for','with','without','into','its','it','is','are','be','your','you','our','at','by','from','that','this','as','than','more','less','up','down','out','own','not','no','under','over']);
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/u, '').replace(/'s$/u, '');
const contentWords = (s: string) => norm(s).split(' ').filter(w => w.length >= 3 && !STOP.has(w)).map(stem);
/** Phrase present if ≥ `share` of its content words (stemmed) occur in the text — benefits/terms are paraphrased in real copy. */
export const phraseCovered = (phrase: string, textWords: Set<string>, share = 0.6) => { const w = contentWords(phrase); if (!w.length) return false; return w.filter(x => textWords.has(x)).length / w.length >= share - 1e-9; };
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim();
const grams = (s: string, n = 3) => { const w = norm(s).split(' ').filter(Boolean); const g = new Set<string>(); for (let i = 0; i + n <= w.length; i++) g.add(w.slice(i, i + n).join(' ')); if (!g.size && w.length) g.add(w.join(' ')); return g; };
export const similarity = (a: string, b: string) => { const A = grams(a), B = grams(b); let i = 0; for (const x of A) if (B.has(x)) i++; return A.size + B.size ? i / (A.size + B.size - i) : 0; };
/** Removes verbatim occurrences of approved lines (case/whitespace-insensitive) so only text OUTSIDE them is claim-scanned. */
export function maskApproved(t: string, lines: string[] | undefined): string {
  let out = t;
  for (const a of lines ?? []) { const w = a.trim().split(/\s+/).filter(Boolean).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')); if (w.length < 3) continue; out = out.replace(new RegExp(w.join('\\s+'), 'gi'), ' ⟦approved⟧ '); }
  return out;
}
const text = (d: Draft) => [d.hook, d.script, d.caption, d.cta, ...d.shots.map(s => `${s.description} ${s.onScreenText ?? ''} ${s.voiceover ?? ''}`), engagementText(d.engagement)].join(' \n ');

/** Optional semantic verdicts from an independent evaluator (LLM) — the lexical layer cannot judge paraphrase. */
export interface SemanticVerdicts { benefit?: boolean; cta?: boolean }
export function critique(d: Draft, ctx: { dna: BrandDNA; verifiedClaims: string[]; ownHistory: string[]; otherBrands: { brandId: string; text: string }[]; semantic?: SemanticVerdicts; rules?: CreativeRules }): Critique {
  const f: Finding[] = []; const t = text(d); const lt = norm(t); const m: Record<string, number> = {};
  const tc = maskApproved(t, ctx.dna.approvedLines); const ltc = norm(tc); m.approved_lines_used = (ctx.dna.approvedLines ?? []).filter(a => t.toLowerCase().replace(/\s+/g, ' ').includes(a.toLowerCase().replace(/\s+/g, ' ').trim())).length;
  // genericness
  const cl = CLICHES.filter(c => lt.includes(c)); m.cliches = cl.length;
  if (cl.length >= 2) f.push({ code: 'generic_language', severity: 'block', detail: cl.join(', ') }); else if (cl.length) f.push({ code: 'generic_language', severity: 'warn', detail: cl.join(', ') });
  const tw = new Set(contentWords(t));
  const prodHits = ctx.dna.productTerms.filter(p => lt.includes(norm(p)) || phraseCovered(p, tw, 0.5)); m.product_terms = prodHits.length;
  const obj = asObjective(d.objective); const mech = mechanics(d.engagement ?? {}); m.engagement_mechanics = mech.length;
  // ENG-01: a reach video earns attention and sends; it is not required to name or show the product (it must still be on-brand and compliant)
  if (prodHits.length === 0 && obj !== 'reach') f.push({ code: 'no_product_specifics', severity: 'block', detail: 'none of the product terms appear' });
  const benHits = ctx.dna.benefits.filter(b => lt.includes(norm(b)) || phraseCovered(b, tw, 0.5)); m.benefits = benHits.length;
  // Paraphrased benefits defeat lexical matching (blind v3: 15 false rejections). Fail-closed: without a semantic verdict the lexical
  // miss BLOCKS; an independent semantic judge (ctx.semantic.benefit === true) can clear it. Measured both ways in evidence.
  if (benHits.length === 0 && ctx.semantic?.benefit !== true && obj !== 'reach') f.push({ code: 'no_benefit', severity: 'block', detail: 'no concrete customer benefit found lexically (no semantic confirmation)' });
  // CTA by objective: convert needs a commercial close; reach needs an engagement close (comment / send / save / follow / part 2); consider accepts either
  const ctaOk = obj === 'convert' ? CTA_VERBS.test(d.cta) : obj === 'reach' ? ENGAGEMENT_CTA.test(d.cta) : (COMMERCE_CTA.test(d.cta) || ENGAGEMENT_CTA.test(d.cta) || CTA_VERBS.test(d.cta));
  if (!ctaOk || norm(d.cta).split(' ').length < 2) f.push({ code: 'weak_cta', severity: ctx.semantic?.cta === true && norm(d.cta).split(' ').length >= 2 ? 'warn' : 'block', detail: `cta "${d.cta}" (objective ${obj})` });
  // objective/CTA mismatch is structural, so an independent judge cannot lift it: a reach video that closes on a sale is not a reach video
  if (obj === 'reach' && COMMERCE_CTA.test(d.cta) && !ENGAGEMENT_CTA.test(d.cta)) f.push({ code: 'cta_objective_mismatch', severity: 'block', detail: `reach video closes on a commercial CTA "${d.cta}"` });
  // engagement design: a reach video must carry at least one mechanic; platform-penalised bait is blocked everywhere
  if (obj === 'reach' && mech.length === 0) f.push({ code: 'no_engagement_mechanic', severity: 'block', detail: 'reach video without share trigger, comment prompt, save reason or loop device' });
  else if (mech.length === 0) f.push({ code: 'no_engagement_mechanic', severity: 'warn', detail: 'no share/comment/save/loop mechanic designed' });
  const bait = screenBait(t); m.bait_hits = bait.length;
  for (const b of bait) {
    const owner = (b.code === 'comment_baiting' || b.code === 'comment_keyword_for_dm') && ownerAllowsKeywordPrompt(d, b.match, ctx.rules ?? {});
    f.push(owner ? { code: `engagement_bait_${b.code}`, severity: 'warn', detail: `"${b.match}" — owner-allowed keyword prompt on ${d.platform} (comment→private reply); ${b.why}` }
      : { code: `engagement_bait_${b.code}`, severity: b.severity, detail: `"${b.match}" — ${b.why}` });
  }
  if (norm(d.hook).split(' ').length > 14) f.push({ code: 'hook_too_long', severity: 'warn', detail: 'hook should be readable in the hook window' });
  // repetition + cross-brand differentiation
  const own = Math.max(0, ...ctx.ownHistory.map(h => similarity(t, h))); m.max_own_similarity = +own.toFixed(3);
  if (own >= 0.5) f.push({ code: 'repetitive_vs_own_history', severity: 'block', detail: `similarity ${own.toFixed(2)}` }); else if (own >= 0.3) f.push({ code: 'repetitive_vs_own_history', severity: 'warn', detail: `similarity ${own.toFixed(2)}` });
  const cross = ctx.otherBrands.filter(o => o.brandId !== d.brandId).map(o => ({ b: o.brandId, s: similarity(t, o.text) })).sort((a, b) => b.s - a.s)[0];
  m.max_cross_brand_similarity = +(cross?.s ?? 0).toFixed(3);
  if (cross && cross.s >= 0.25) f.push({ code: 'undifferentiated_across_brands', severity: 'block', detail: `similar to brand ${cross.b} (${cross.s.toFixed(2)})` });
  // compliance
  // risky wording is allowed only where it is literally part of a VERIFIED claim (e.g. "dermatologist-tested" with evidence)
  const verifiedNorm = ctx.verifiedClaims.map(norm);
  const gates = creativeGates(d, ctx.rules);
  // owner O5: "before and after" only for labelled + disclosed AI dramatisations (no real-footage result shot, no E2 finding); every other risky word stays blocked
  const dramatisedBA = ctx.rules?.beforeAfterDramatised === true && d.shots.some(isEffectShot) && !d.shots.some(s => isEffectShot(s) && s.synthetic === false) && !gates.some(g => g.code.startsWith('ai_result_'));
  const risky = [...tc.matchAll(new RegExp(HIGH_RISK.source, 'gi'))].map(x => x[0]!.toLowerCase()).filter(w => !verifiedNorm.some(v => v.includes(norm(w)))).filter(w => !(dramatisedBA && w === 'before and after'));
  if (risky.length) f.push({ code: 'high_risk_claim_language', severity: 'block', detail: [...new Set(risky)].join(', ') });
  const claimed = [...new Set((tc.match(CLAIMY) ?? []).map(x => x.toLowerCase().replace(/[- ]/g, ' ')))];
  const ok = ctx.verifiedClaims.map(c => c.toLowerCase().replace(/[- ]/g, ' '));
  const unbacked = claimed.filter(c => !ok.some(v => v.includes(c)));
  if (unbacked.length) f.push({ code: 'unverified_claim', severity: 'block', detail: unbacked.join(', ') });
  for (const b of ctx.dna.bannedPhrases) if (ltc.includes(norm(b))) f.push({ code: 'brand_banned_phrase', severity: 'block', detail: b });
  f.push(...gates); m.effect_shots = d.shots.filter(isEffectShot).length;
  // storyboard contract
  const P = PLATFORM[d.platform]; const shots = [...d.shots].sort((a, b) => a.startS - b.startS);
  const end = shots.at(-1)?.endS ?? 0; m.duration_s = end;
  if (!shots.length || shots[0]!.startS !== 0) f.push({ code: 'storyboard_gap_at_start', severity: 'block', detail: 'first shot must start at 0 s' });
  for (let i = 1; i < shots.length; i++) if (Math.abs(shots[i]!.startS - shots[i - 1]!.endS) > 0.05) f.push({ code: 'storyboard_discontinuity', severity: 'block', detail: `gap/overlap at ${shots[i]!.startS}s` });
  if (shots.some(s => s.endS <= s.startS)) f.push({ code: 'storyboard_bad_shot', severity: 'block', detail: 'shot with non-positive duration' });
  const hook = shots.find(s => s.purpose === 'hook');
  if (!hook || hook.startS > 0 || hook.endS > P.hookS + 1.5) f.push({ code: 'hook_outside_window', severity: 'block', detail: `hook must open the video within ${P.hookS}s` });
  const reveal = shots.find(s => s.purpose === 'reveal' || s.purpose === 'demo');
  if (!reveal) { if (obj === 'convert') f.push({ code: 'no_product_demo', severity: 'block', detail: 'no demo/reveal shot' }); else if (obj === 'consider') f.push({ code: 'no_product_demo', severity: 'warn', detail: 'no demo/reveal shot' }); }
  else if (obj === 'convert' && reveal.startS > Math.min(8, end * 0.5)) f.push({ code: 'late_product_reveal', severity: 'warn', detail: `reveal at ${reveal.startS}s` });
  if (obj !== 'reach' && !shots.some(s => s.purpose === 'cta')) f.push({ code: 'no_cta_shot', severity: 'warn', detail: 'CTA only in caption' });
  if (end > P.maxS) f.push({ code: 'too_long_for_platform', severity: 'block', detail: `${end}s > ${P.maxS}s` });
  if (end < 5) f.push({ code: 'too_short', severity: 'block', detail: `${end}s` });
  const blocks = f.filter(x => x.severity === 'block').length, warns = f.length - blocks;
  return { pass: blocks === 0, score: Math.max(0, 100 - 25 * blocks - 7 * warns), findings: f, metrics: m };
}

/**
 * Hard gates on the creative itself (no score can outweigh them):
 *  - GLOBAL: every result/transformation shot that is (or may be) AI-generated carries an on-screen "Dramatisation" label IN that shot, the draft
 *    sets the platform AI-content disclosure, and nothing in the draft frames it as a real customer / review / diary;
 *  - brand rules: no price (O2); an effect beat in every video (O5) — allowed in reach briefs too (a story beat, not a sales CTA).
 */
export function creativeGates(d: Draft, rules: CreativeRules = {}, o: { assumeSynthetic?: boolean } = {}): Finding[] {
  const f: Finding[] = [];
  if (rules.noPrice) { const m = videoCopy(d).match(PRICE_RE); if (m) f.push({ code: 'price_in_creative', severity: 'block', detail: `"${m[0]}" — owner rule: no price in videos` }); }
  const effects = d.shots.filter(isEffectShot);
  if (rules.effectBeatEveryVideo && !effects.length) f.push({ code: 'no_effect_beat', severity: 'block', detail: 'owner rule: the effect (transformation) must be visible in every video' });
  // `synthetic:false` (real footage) can only come from a human-made storyboard, never from the drafter (its schema has no such field); a release whose
  // asset is synthetic (assumeSynthetic) treats every result shot as AI whatever the draft says
  const ai = effects.filter(s => o.assumeSynthetic || s.synthetic !== false);
  for (const s of ai) if (!DRAMATISATION_RE.test(s.onScreenText ?? '')) f.push({ code: 'ai_result_without_dramatisation_label', severity: 'block', detail: `shot ${s.startS}-${s.endS}s shows a result/transformation without an on-screen "Dramatisation" label` });
  if (ai.length && d.disclosure?.aiGenerated !== true) f.push({ code: 'ai_result_without_ai_disclosure', severity: 'block', detail: 'AI result shot but the platform AI-content disclosure is not set' });
  if (effects.length) { const m = [d.hook, d.script, d.caption, d.cta, ...d.shots.map(shotText), engagementText(d.engagement)].join(' \n ').match(REAL_FRAMING_RE); if (m) f.push({ code: 'ai_result_framed_as_real', severity: 'block', detail: `"${m[0]}" — a result shot must not be presented as a real customer, review or diary` }); }
  return f;
}

export interface HookCandidate { text: string; family: string }
export interface FamilyEvidence { family: string; lift: number | null; n: number; source: 'experiment' | 'research_outliers' | 'none'; refs: string[] }
/** Ranks hooks: evidence-weighted family lift (experiments > research associations, shrunk by sample size), product relevance,
 *  novelty vs own history. Unmeasured families: neutral prior + small exploration bonus. Every score carries its rationale. */
export function hookTournament(cands: HookCandidate[], ev: FamilyEvidence[], dna: BrandDNA, ownHistory: string[], exploreBonus = 0.05) {
  return cands.map(c => {
    const e = ev.find(x => x.family === c.family);
    const weight = !e || e.lift === null ? 0 : (e.source === 'experiment' ? 1 : 0.4) * (e.n / (e.n + 20));   // shrinkage
    const evidence = e && e.lift !== null ? weight * Math.log(1 + e.lift) : exploreBonus;
    const relevance = dna.productTerms.some(p => norm(c.text).includes(norm(p))) ? 0.2 : 0;
    const novelty = -0.3 * Math.max(0, ...ownHistory.map(h => similarity(c.text, h)));
    const cliche = CLICHES.some(x => norm(c.text).includes(x)) ? -0.3 : 0;
    return { ...c, score: +(evidence + relevance + novelty + cliche).toFixed(4), rationale: { evidence: +evidence.toFixed(4), evidenceSource: e?.source ?? 'none', n: e?.n ?? 0, refs: e?.refs ?? [], relevance, novelty: +novelty.toFixed(4), cliche } };
  }).sort((a, b) => b.score - a.score || a.text.localeCompare(b.text));
}

/**
 * CRE-04: the full tournament the brief drafter runs (~20 → 5 → ≤3 → 1). Candidates are de-duplicated and screened (cliché, brand-banned phrase,
 * over-long) BEFORE ranking (`ownHistory` = the brand's past HOOKS: repetition lowers novelty); `hookTournament` ranks the rest; the top 5 form the shortlist; up to 3 finalists
 * are taken from it with distinct families first (so the next experiment has real alternatives); the winner is finalist #1. Ties keep the drafter's
 * own pick (`ownPick`), so an evidence-free tournament never overrides the LLM arbitrarily. Every step is returned for the audit record.
 */
export interface TournamentOutcome { entered: number; screened: { text: string; reason: string }[]; shortlist: ReturnType<typeof hookTournament>; finalists: ReturnType<typeof hookTournament>; winner: ReturnType<typeof hookTournament>[number] | null }
export function runHookTournament(cands: HookCandidate[], ownPick: HookCandidate | null, ev: FamilyEvidence[], dna: BrandDNA, ownHistory: string[]): TournamentOutcome {
  const all = [...(ownPick ? [ownPick] : []), ...cands]; const seen = new Set<string>(); const pool: HookCandidate[] = []; const screened: { text: string; reason: string }[] = [];
  for (const c of all) {
    const k = norm(c.text); if (!k || seen.has(k)) continue; seen.add(k);
    // repetition is NOT screened here: it costs novelty in the ranking (hookTournament), and the critic blocks a repetitive draft as a whole
    const why = CLICHES.some(x => k.includes(x)) ? 'cliche' : dna.bannedPhrases.some(b => norm(maskApproved(c.text, dna.approvedLines)).includes(norm(b))) ? 'brand_banned_phrase' : k.split(' ').length > 14 ? 'too_long' : null;
    if (why) screened.push({ text: c.text, reason: why }); else pool.push(c);
  }
  const own = ownPick ? norm(ownPick.text) : null;
  const ranked = hookTournament(pool, ev, dna, ownHistory).sort((a, b) => b.score - a.score || (norm(a.text) === own ? -1 : norm(b.text) === own ? 1 : 0) || a.text.localeCompare(b.text));
  const shortlist = ranked.slice(0, 5); const finalists: typeof ranked = []; const fams = new Set<string>();
  for (const c of shortlist) if (finalists.length < 3 && !fams.has(c.family)) { finalists.push(c); fams.add(c.family); }
  for (const c of shortlist) if (finalists.length < 3 && !finalists.includes(c)) finalists.push(c);
  return { entered: all.length, screened, shortlist, finalists, winner: finalists[0] ?? null };
}
