/**
 * Worker handlers for the remaining cycle stages (five-brand simulation gap 2): autonomous brief drafting, onboarding advancement
 * and learning evaluation. They only call existing gated functions; approvals stay with the operator / brief-autonomy policy.
 *  - brief_draft (brand job): LLM drafts an evidence-backed brief + storyboard from research insights → the independent creative
 *    critic must pass it (up to 2 revisions with the critic's findings as feedback) → stored as a DRAFT brief (never approved here).
 *    The LLM call is budget-reserved and settled with the provider-reported cost.
 *  - onboarding_advance (brand job): advances one onboarding run with the configured provider readbacks.
 *  - learning_evaluate (tenant job): evaluates running experiments; concluded ones yield a lesson (DB-checked: only from a
 *    concluded randomized experiment); insufficient data stays recorded as such.
 */
import { asObjective, normalizeEngagement, type Objective } from '../../engines/creative-intelligence/engagement.js';
import { z } from 'zod/v4';
import { withScope } from '../../infrastructure/database/db.js';
import { reserve, settle, release, newIdempotencyKey } from '../../guardian/budgets/ledger.js';
import { critique, runHookTournament, type BrandDNA, type CreativeRules, type Draft, type FamilyEvidence } from '../../engines/creative-intelligence/creative-critic.js';
import { creativeRulesOf, parseOwnerOverrides } from '../../engines/planning/owner-overrides.js';
import { semanticVerdicts } from '../../engines/creative-intelligence/semantic-judge.js';
import { LlmRefusal, type LlmGateway } from '../../engines/creative-intelligence/llm-gateway.js';
import { advanceOnboarding, type OnboardingDeps } from '../../engines/account-lifecycle/onboarding.js';
import { evaluateExperiment, recordLesson } from '../../engines/learning/experiments.js';
import type { Handler } from './runner.js';

export const BriefDraftSchema = z.object({
  hypothesis: z.string().min(30), target_audience: z.string().min(10), product_relevance: z.string().min(10),
  hook_strategy: z.string().min(10), retention_strategy: z.string().min(10), conversion_objective: z.string().min(5),
  // CRE-04: ~20 alternative hooks, each labelled with its hook family; the tournament (not the drafter) chooses the hook the brief uses
  // lenient on purpose: a slightly-off answer must not become a validation failure (= an LLM call the ledger never books); normalised in code
  hook_candidates: z.array(z.object({ text: z.string(), family: z.string().optional() })).max(40).optional(),
  hook_family: z.string().optional(),
  // ENG-01: how this video earns sends/shares, comments, saves and rewatches (lenient; normalised by normalizeEngagement)
  engagement: z.object({ format: z.string().optional(), trend_ref: z.string().optional(), share_trigger: z.object({ line: z.string(), recipient: z.string() }).partial().optional(),
    comment_prompt: z.string().optional(), save_reason: z.string().optional(), loop_device: z.string().optional() }).partial().optional(),
  draft: z.object({ hook: z.string(), script: z.string(), caption: z.string(), cta: z.string(),
    shots: z.array(z.object({ startS: z.number(), endS: z.number(), purpose: z.enum(['hook', 'context', 'demo', 'proof', 'reveal', 'effect', 'cta', 'transition']), description: z.string(), onScreenText: z.string().optional(), voiceover: z.string().optional() })).min(3),   // no `synthetic` field: the drafter cannot attest real footage (every result shot counts as AI)
    // the platform AI-content disclosure the release must carry (required by the critic when an AI result/transformation shot is present)
    disclosure: z.object({ ai_generated: z.boolean() }).partial().optional() }),
});
export type BriefDraft = z.infer<typeof BriefDraftSchema>;

const SYSTEM_BASE = `You are the creative strategist of a brand that grows through ORGANIC short-form video. Write ONE vertical video brief and storyboard.
Rules: use only the product facts and verified claims given; never invent claims, prices, results or reviews; no health/medical/efficacy claims;
follow the brand DNA (voice, banned phrases) — never shame or frighten the viewer; be specific (no generic marketing phrases); hook inside the
first 1.5 s; the hypothesis must state what the creative tests and cite the research insight it builds on; differentiate from the brand's
previous creatives and from other brands' work listed under "avoid".
Design for how platforms distribute today: people SEND videos to a specific person, SAVE what is useful, REWATCH loops and COMMENT when asked a
real question. Return engagement: format (lowercase label of the format you ride, e.g. pov, myth_vs_fact, things_i_wish_i_knew, routine_asmr,
storytime, expectation_vs_reality, quiz_test_yourself), trend_ref (the trend/format reference from the insights, if any), share_trigger {line,
recipient} (who would send this to whom, and the line that makes the recipient obvious INSIDE the content — name the person, don't instruct:
"for the guy who says he doesn't do routines", "the gift he'll actually use" — warm, never mocking),
comment_prompt (a genuine open question people want to answer), save_reason (why it is worth saving), loop_device (what makes people rewatch).
Never use engagement bait: no "comment YES", "comment WORD and I'll DM you", "like if", "like for A / comment for B", "share with 5 friends",
"tag a friend", "follow for part 2", follow-for-follow. Allowed: a genuine open question you would reply to, "Part 2 tomorrow", "link in bio".
Ranking reality: completion and sends per reach matter most, then saves; comments are scarce, so earn them with a real question or a rating.`;
/** Owner creative rules (per brand, audit brand.owner_overrides) as drafting instructions — the critic enforces the same rules as hard gates. */
export function ownerRulesPrompt(r: CreativeRules, p?: string): string {
  const out: string[] = [];
  if (r.noPrice) out.push('OWNER RULE (no price): never state, show or hint at a price, currency amount, discount, "% off", "cheap/affordable" or cost comparison anywhere — hook, script, voiceover, on-screen text, caption, CTA or shot directions.');
  if (r.effectBeatEveryVideo) out.push(`OWNER RULE (effect in every video): every video, whatever its objective (also REACH), contains one shot with purpose "effect" that SHOWS the visible
change as a story beat on a time line (e.g. "Month 3", "Month 6" at the same table with the same friends). It is a story beat, not a sales CTA. The effect shot is
AI-generated: its onScreenText MUST contain the word "Dramatisation", draft.disclosure.ai_generated MUST be true, and nothing in the video may present it as a real customer, review,
testimonial, diary, vlog or "my results". ${r.beforeAfterDramatised ? 'A "before and after" / progress framing is allowed ONLY for these labelled AI dramatisation shots.' : 'Do not use the words "before and after".'} Never use "cure", "regrow" or any efficacy claim; never use a fixed percentage or number of hairs.`);
  if (r.commentKeywordPrompt && p && r.commentKeywordPrompt.platforms.includes(p === 'facebook_reels' ? 'facebook' : p)) out.push(`OWNER RULE (keyword prompt, ${p} only): the engagement-bait rule above has ONE exception for this video — a closing prompt "Comment ${r.commentKeywordPrompt.keywords.join(' / ')} for the link" (exactly one of these words, in capitals) is allowed; the brand answers by private message. No other keyword prompt.`);
  return out.length ? `\n${out.join('\n')}` : '';
}
const OBJECTIVE_RULES: Record<Objective, string> = {
  reach: `Objective REACH: the goal is to be watched to the end and passed on. The product may be absent or appear only briefly at the end; do not sell.
Lead with a recognisable moment, insight or entertainment for the audience; close with an engagement CTA (comment / send / save / follow / part 2).
At least one of share_trigger, comment_prompt, save_reason, loop_device is required.`,
  consider: `Objective CONSIDER: explain the method or how the product is used, honestly and concretely; show the product in use; close with either a
soft next step (e.g. take the free check) or an engagement CTA.`,
  convert: `Objective CONVERT: show the product early (demo/reveal within the first half), state what the buyer gets and the risk reversal using only
given facts, and close with a concrete commercial CTA.`,
};
const SYSTEM = (o: Objective) => `${SYSTEM_BASE}\n${OBJECTIVE_RULES[o]}
Also return hook_candidates: 15-20 DIFFERENT opening hooks for the same video, each with a short lowercase hook family label
(e.g. "flash_reveal", "problem_first", "price_anchor"), and hook_family: the family of the hook you used in the draft.`;

/** Account platforms (what the planner and `creative_briefs.platforms` use) → the critic's platform keys. Without this, a planner-chosen `facebook`/`youtube` brief crashed the critic (PLATFORM[...] undefined). */
const CRITIC_PLATFORM: Record<string, Draft['platform']> = { instagram: 'instagram', tiktok: 'tiktok', youtube: 'youtube_shorts', youtube_shorts: 'youtube_shorts', facebook: 'facebook_reels', facebook_reels: 'facebook_reels' };
export interface CycleDeps { llm: () => LlmGateway; llmBudgetLeaf: (brandId: string) => Promise<string | null>; onboardingDeps?: () => OnboardingDeps | null; maxRevisions?: number }

/** CRE-04 family evidence: concluded randomized hook_family experiments of this brand (per treatment arm: relative lift + units). Nothing else is
 *  treated as evidence; a family without a concluded experiment gets the tournament's exploration prior. */
export async function hookFamilyEvidence(c: import('../../infrastructure/database/db.js').Client): Promise<FamilyEvidence[]> {
  const rows = (await c.query(`SELECT id, result FROM oge.experiments WHERE variable='hook_family' AND status='concluded' AND result IS NOT NULL ORDER BY concluded_at DESC LIMIT 50`)).rows as { id: string; result: unknown }[];
  const out = new Map<string, FamilyEvidence>();
  for (const r of rows) for (const a of (Array.isArray(r.result) ? r.result : []) as { arm?: string; decision?: string; relative?: number | null; unitsPerArm?: Record<string, number> }[]) {
    if (!a?.arm || a.decision === 'insufficient_data' || typeof a.relative !== 'number' || out.has(a.arm)) continue;   // newest conclusion per family wins
    out.set(a.arm, { family: a.arm, lift: a.relative, n: a.unitsPerArm?.[a.arm] ?? 0, source: 'experiment', refs: [r.id] });
  }
  return [...out.values()];
}

const normHook = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** hook family label → `[a-z0-9_.-]{3,40}`; anything unusable becomes 'unlabeled' (never a validation failure) */
export const famLabel = (f: unknown) => { const x = String(f ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9_.-]+/g, '_').replace(/^[_.-]+|[_.-]+$/g, '').slice(0, 40); return x.length >= 3 ? x : 'unlabeled'; };

export function cycleHandlers(d: CycleDeps): Record<string, Handler> {
  const brief_draft: Handler = async ({ pool, lease }) => {
    const p = lease.payload as { productId?: string; platform?: Draft['platform']; markets?: string[]; insightIds?: string[]; objective?: string };
    const objective = asObjective(p?.objective);   // ENG-01; absent = convert (the original commercial contract)
    if (!lease.brandId || !p?.productId || !p.platform || !p.markets?.length || !p.insightIds?.length) return { ok: false, retryable: false, error: 'payload needs productId, platform, markets, insightIds' };
    if (!CRITIC_PLATFORM[p.platform]) return { ok: false, retryable: false, error: `unsupported platform for brief drafting: ${String(p.platform)}` };
    const llm = d.llm(); if (!llm.configured) return { ok: false, retryable: true, error: 'LLM gateway not configured', retryAfterMs: 3_600_000 };
    const S = { tenantId: lease.tenantId, brandId: lease.brandId };
    const ctx = await withScope(pool, S, async c => ({
      product: (await c.query(`SELECT id, title, category, price_minor, currency, ((stock_state IN ('IN_STOCK','LOW') AND fulfillment_state='READY' AND price_minor IS NOT NULL) OR (stock_state='UNKNOWN' AND EXISTS (SELECT 1 FROM oge.conversion_routes r JOIN oge.conversion_destinations d ON d.id=r.destination_id
        WHERE r.product_id=products.id AND r.status='active' AND d.status='active' AND d.sellable_state='SELLABLE' AND d.sellable_checked_at > now() - interval '45 minutes'))) AS sellable FROM oge.products WHERE id=$1`, [p.productId])).rows[0],
      claims: (await c.query(`SELECT claim FROM oge.product_claims WHERE product_id=$1 AND allowed_for_marketing AND (valid_until IS NULL OR valid_until > now())`, [p.productId])).rows.map(r => r.claim as string),
      insights: (await c.query(`SELECT id, pattern, confidence FROM oge.research_insights WHERE id = ANY($1::uuid[])`, [p.insightIds])).rows,
      dna: (await c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.dna' ORDER BY at DESC LIMIT 1`)).rows[0]?.detail as BrandDNA | undefined,
      history: (await c.query(`SELECT detail->>'text' AS t FROM oge.audit_events WHERE action='creative.draft' ORDER BY at DESC LIMIT 20`)).rows.map(r => r.t as string),
      pastHooks: (await c.query(`SELECT detail->'draft'->>'hook' AS h FROM oge.audit_events WHERE action='creative.draft' AND detail->'draft'->>'hook' IS NOT NULL ORDER BY at DESC LIMIT 50`)).rows.map(r => r.h as string),
      families: await hookFamilyEvidence(c),
      overrides: parseOwnerOverrides((await c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.owner_overrides' ORDER BY at DESC, id DESC LIMIT 1`)).rows[0]?.detail ?? null),
    }));
    const rules: CreativeRules = creativeRulesOf(ctx.overrides);
    if (ctx.product?.sellable !== true) delete rules.commentKeywordPrompt;   // no "comment for the link" while the link would be refused (product not sellable)
    if (!ctx.product) return { ok: false, retryable: false, error: 'product not visible for this brand' };
    if (ctx.insights.length !== p.insightIds.length) return { ok: false, retryable: false, error: 'insight not found for this brand' };
    if (!ctx.dna) return { ok: false, retryable: false, error: 'brand DNA missing (audit action brand.dna)' };
    // cross-brand differentiation: other brands' recent drafts (tenant scope read of audit text only)
    const others = (await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`SELECT brand_id, detail->>'text' AS t FROM oge.audit_events WHERE action='creative.draft' AND brand_id <> $1 ORDER BY at DESC LIMIT 50`, [lease.brandId]))).rows.map(r => ({ brandId: r.brand_id as string, text: r.t as string }));
    const leaf = await d.llmBudgetLeaf(lease.brandId); if (!leaf) return { ok: false, retryable: true, error: 'no LLM budget account for brand', retryAfterMs: 3_600_000 };
    let feedback: string[] = []; let spent = 0; let curRes: string | null = null;
    /** settle a generator call that will be revised (tournament) — its cost is real and must be booked */
    const settleOnly = async (cost: number, ref: string): Promise<string | null> => { const st0 = await settle(pool, S, curRes!, cost, `anthropic:${ref}`); spent += cost;
      return st0.status === 'SETTLED' || st0.status === 'OVERAGE' ? null : `LLM cost settlement ${st0.status}${st0.reason ? ': ' + st0.reason : ''} → operator review`; };
    let forced: { text: string; family: string } | null = null; let lastTour: ReturnType<typeof runHookTournament> | null = null;   // CRE-04: hook the tournament chose
    for (let attempt = 0; attempt <= (d.maxRevisions ?? 2); attempt++) {
      const res = await reserve(pool, S, { leafAccountId: leaf, idempotencyKey: newIdempotencyKey(), amountMinor: 50, currency: 'USD' });
      if (res.status !== 'RESERVED') return { ok: false, retryable: true, error: `LLM budget: ${res.status}`, retryAfterMs: 3_600_000 };
      curRes = res.reservationId!;
      let out;
      try {
        out = await llm.complete({ kind: 'brief', system: SYSTEM(objective) + ownerRulesPrompt(rules, p.platform), schema: BriefDraftSchema, effort: 'high', input: {
          // O2: under the no-price rule the drafter never sees the price (it cannot write what it does not have)
          product: rules.noPrice ? { id: ctx.product.id, title: ctx.product.title, category: ctx.product.category } : { id: ctx.product.id, title: ctx.product.title, category: ctx.product.category, price_minor: ctx.product.price_minor, currency: ctx.product.currency }, verified_claims: ctx.claims, brand_dna: ctx.dna, platform: p.platform, markets: p.markets, objective,
          research_insights: ctx.insights, avoid: { own_previous: ctx.history.slice(0, 5), other_brands: others.slice(0, 5).map(o => o.text) },
          ...(feedback.length && { revise_because_independent_critic_found: feedback }), ...(forced && { use_this_hook_exactly: forced }) } });
      } catch (e) {
        await release(pool, S, res.reservationId!);
        if (e instanceof LlmRefusal) return { ok: false, retryable: false, error: `LLM declined (${e.category ?? 'unspecified'}) → human review` };
        return { ok: false, retryable: true, error: `LLM error: ${String((e as Error).message).slice(0, 160)}` };
      }
      const engagement = normalizeEngagement(out.output.engagement);
      const { disclosure: rawDisclosure, ...rawDraft } = out.output.draft;
      const draft: Draft = { brandId: lease.brandId, platform: CRITIC_PLATFORM[p.platform]!, ...rawDraft, objective, engagement, ...(rawDisclosure?.ai_generated !== undefined && { disclosure: { aiGenerated: rawDisclosure.ai_generated } }) };
      // CRE-04 hook tournament: the drafter's own hook competes with its alternatives. If another hook wins, the drafter is asked to rebuild the
      // whole video (script, shots, strategy) around it — swapping only the hook line would leave a brief that contradicts itself.
      let tour: ReturnType<typeof runHookTournament> | null = lastTour; const ownFamily = famLabel(out.output.hook_family);
      if (forced) {
        if (normHook(draft.hook) !== normHook(forced.text)) { { const se = await settleOnly(out.costMinor, out.requestId ?? out.promptSha256); if (se) return { ok: false, retryable: false, error: se }; } feedback = [`hook_tournament: the hook must be exactly "${forced.text}"`]; continue; }
      } else {
        const cands = (out.output.hook_candidates ?? []).map(h => ({ text: String(h.text ?? '').trim().slice(0, 160), family: famLabel(h.family) })).filter(h => h.text.length >= 3);
        tour = runHookTournament(cands, { text: draft.hook, family: ownFamily }, ctx.families, { ...ctx.dna, brandId: lease.brandId }, ctx.pastHooks);
        if (!tour.winner) { { const se = await settleOnly(out.costMinor, out.requestId ?? out.promptSha256); if (se) return { ok: false, retryable: false, error: se }; } feedback = ['hook_tournament: every hook candidate was screened out (' + tour.screened.map(x => x.reason).join(', ') + ')']; continue; }
        if (normHook(tour.winner.text) !== normHook(draft.hook)) {
          { const se = await settleOnly(out.costMinor, out.requestId ?? out.promptSha256); if (se) return { ok: false, retryable: false, error: se }; } forced = { text: tour.winner.text, family: tour.winner.family }; lastTour = tour;
          feedback = [`hook_tournament: rebuild the script, shots and hook_strategy around this hook (family ${tour.winner.family}), used exactly: "${tour.winner.text}"`]; continue;
        }
      }
      const winnerFamily = forced?.family ?? tour?.winner?.family ?? ownFamily;
      const semantic = await semanticVerdicts(llm, draft, { ...ctx.dna, brandId: lease.brandId }).catch((): { costMinor: number; benefit?: boolean; cta?: boolean } => ({ costMinor: 0 }));   // independent judge; failure = no lift (fail-closed)
      // generator + judge cost settled together (judge calls that fail validation report no usage — documented limitation)
      const cost = out.costMinor + semantic.costMinor;   // (a tournament revision above settled its generator call already)
      const st = await settle(pool, S, res.reservationId!, cost, `anthropic:${out.requestId ?? out.promptSha256}`); spent += cost;
      // never ignore the ledger: an overage that the budget cannot absorb (or a conflict) stops drafting visibly
      if (st.status !== 'SETTLED' && st.status !== 'OVERAGE') return { ok: false, retryable: false, error: `LLM cost settlement ${st.status}${st.reason ? ': ' + st.reason : ''} → operator review` };
      const crit = critique(draft, { dna: { ...ctx.dna, brandId: lease.brandId }, verifiedClaims: ctx.claims, ownHistory: ctx.history, otherBrands: others, semantic, rules });
      const text = [draft.hook, draft.script, draft.caption].join(' ');
      if (!crit.pass) { feedback = crit.findings.filter(f => f.severity === 'block').map(f => `${f.code}: ${f.detail}`); continue; }
      const id = await withScope(pool, S, async c => {
        const b = (await c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, status, created_by, content_objective, engagement_design)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'draft','llm:brief_draft',$13,$14::jsonb) RETURNING id`,
          [S.tenantId, S.brandId, p.productId, out.output.hypothesis, JSON.stringify(p.insightIds!.map(ref => ({ kind: 'research_insight', ref }))), out.output.target_audience, out.output.product_relevance,
           p.markets, `${out.output.hook_strategy} [hook tournament winner: ${winnerFamily}]`, out.output.retention_strategy, out.output.conversion_objective, [p.platform], objective, JSON.stringify(engagement)])).rows[0].id as string;
        await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'worker','creative.draft','creative_brief',$3,$4)`,
          [S.tenantId, S.brandId, b, JSON.stringify({ text, draft, critique: crit, model: out.model, promptSha256: out.promptSha256, attempt,
            hookTournament: tour ? { entered: tour.entered, screened: tour.screened, shortlist: tour.shortlist.map(h => ({ text: h.text, family: h.family, score: h.score })), finalists: tour.finalists, winner: tour.winner,
              insufficientCandidates: tour.entered < 6, rebuiltAroundWinner: forced !== null } : null })]);
        return b;
      });
      return { ok: true, result: { briefId: id, attempts: attempt + 1, score: crit.score, costMinor: spent } };
    }
    return { ok: false, retryable: false, error: `critic rejected ${1 + (d.maxRevisions ?? 2)} drafts → human review: ${feedback.join(' | ').slice(0, 240)}` };
  };
  brief_draft.brandOnly = true;

  const onboarding_advance: Handler = async ({ pool, lease }) => {
    const deps = d.onboardingDeps?.(); const runId = (lease.payload as { runId?: string })?.runId;
    if (!lease.brandId || !runId) return { ok: false, retryable: false, error: 'payload needs runId (brand job)' };
    if (!deps) return { ok: false, retryable: true, error: 'provider readbacks not configured', retryAfterMs: 3_600_000 };
    const r = await advanceOnboarding(pool, { tenantId: lease.tenantId, brandId: lease.brandId }, runId, deps);
    return r.status === 'failed' ? { ok: false, retryable: false, error: `onboarding failed at ${r.step}: ${r.error}` } : { ok: true, result: r };
  };
  onboarding_advance.brandOnly = true;

  const learning_evaluate: Handler = async ({ pool, lease }) => {
    const exps = (await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`SELECT id, brand_id, hypothesis FROM oge.experiments WHERE status='running'`))).rows;
    const out: Record<string, number> = {};
    for (const e of exps) {
      const S = { tenantId: lease.tenantId, brandId: e.brand_id as string };
      const res = await evaluateExperiment(pool, S, e.id, { conclude: true });
      const st = (await withScope(pool, S, c => c.query(`SELECT status, decision FROM oge.experiments WHERE id=$1`, [e.id]))).rows[0];
      if (st.status === 'concluded' && st.decision !== 'no_detectable_difference') {
        const best = res.find(r => r.decision === st.decision)!;
        await recordLesson(pool, S, { statement: `${e.hypothesis} — result: ${st.decision} (${best.arm}, effect ${best.effect?.toFixed(3)}, 95% CI ${best.ci95?.map(x => x.toFixed(3)).join('..')})`,
          status: st.decision === 'treatment_better' ? 'established' : 'refuted', experimentId: e.id, effect: best, validDays: 90 });
      }
      out[st.decision ?? 'running'] = (out[st.decision ?? 'running'] ?? 0) + 1;
    }
    return { ok: true, result: out };
  };
  learning_evaluate.tenantOnly = true;
  return { brief_draft, onboarding_advance, learning_evaluate };
}
