/** brief_draft through the Runner with a fake Messages endpoint (real SDK/HTTP): a generic first draft is rejected by the
 *  independent critic and revised with its findings; the passing draft becomes a DRAFT brief citing the insight; LLM cost is
 *  settled in the brand's budget; a refusal goes to human review (terminal); learning_evaluate concludes + records a lesson. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { createAccount, getAccount } from '../../guardian/budgets/ledger.js';
import { AnthropicGateway } from '../../engines/creative-intelligence/llm-gateway.js';
import { Runner } from '../../apps/worker/runner.js';
import { cycleHandlers } from '../../apps/worker/cycle-handlers.js';

let pool: Pool; let S: { tenantId: string; brandId: string }; let leaf = ''; let product = ''; let insight = '';
let srv: http.Server; let base = ''; const queue: { stop: string; body: unknown }[] = []; const reqs: { input: string }[] = [];
const DNA = { brandId: '', category: 'reactive streetwear', voice: ['dry', 'confident'], bannedPhrases: ['cheap'], productTerms: ['Afterglow Shell', 'retroreflective panels'], benefits: ['visible to drivers at night', 'packs into its own pocket'], market: 'US', locale: 'en-US' };
const good = { hypothesis: 'A headlight-flash reveal in the first second (insight: flash reveals lead outliers) raises 3s hold for night commuters',
  target_audience: 'US urban night cyclists 20-35', product_relevance: 'hero jacket of the brand', hook_strategy: 'phone flash hits the jacket at 0.3 s', retention_strategy: 'reveal, then fold-into-pocket demo',
  conversion_objective: 'product page visit',
  hook_family: 'flash_reveal', hook_candidates: [{ text: 'Flash on — the Afterglow Shell lights up', family: 'flash_reveal' }, ...['This game changer is a must-have', 'Next level comfort, unleash it', 'You won\'t believe this game changer', 'Elevate your day, game changer', 'Look no further, must-have pick'].map(t => ({ text: t, family: 'filler_generic' }))],
  draft: { hook: 'Flash on — the Afterglow Shell lights up', script: 'Phone flash hits the retroreflective panels and the Afterglow Shell glows white; visible to drivers at night, then it packs into its own pocket.',
    caption: 'Matte by day, bright under headlights. Afterglow Shell.', cta: 'Shop the Afterglow Shell via the link in bio',
    shots: [{ startS: 0, endS: 1.2, purpose: 'hook', description: 'flash hits retroreflective panels' }, { startS: 1.2, endS: 6, purpose: 'demo', description: 'rider passes headlights, jacket glows' },
      { startS: 6, endS: 10, purpose: 'proof', description: 'packs into its own pocket' }, { startS: 10, endS: 12, purpose: 'cta', description: 'end card' }] } };
const generic = { ...good, hook_family: 'plain_intro', hook_candidates: [{ text: 'Meet the new jacket', family: 'plain_intro' }, ...good.hook_candidates.slice(1)], draft: { ...good.draft, hook: 'Meet the new jacket', script: 'Elevate your style with this premium quality ultimate jacket.', caption: 'Next level.', cta: 'Buy now' } };
beforeAll(async () => {
  pool = appPool(4); S = await freshBrand(pool, 'cycle'); DNA.brandId = S.brandId;
  srv = http.createServer((req, res) => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => {
    const body = JSON.parse(b); const isJudge = String(body.system ?? '').includes('independent creative QA reviewer');
    reqs.push({ input: body.messages[0].content, judge: isJudge } as never);
    // judge calls get a grounded verdict quoting the draft's real CTA; generator calls consume the scripted queue
    const n = isJudge ? { stop: 'end_turn', body: { benefit: { present: false, quote: '' }, cta: { actionable: true, quote: JSON.parse(body.messages[0].content).draft.cta } } } : (queue.shift() ?? { stop: 'end_turn', body: good });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: n.stop === 'refusal' ? '' : JSON.stringify(n.body) }], stop_reason: n.stop, stop_details: n.stop === 'refusal' ? { type: 'refusal', category: 'general_harms', explanation: 'x' } : null, stop_sequence: null, usage: { input_tokens: 3000, output_tokens: 1500 } }));
  }); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`; r(); }));
  const now = new Date(Date.now() - 60_000), end = new Date(Date.now() + 86_400_000);
  const root = await createAccount(pool, { tenantId: S.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 10_000, periodStart: now, periodEnd: end });
  leaf = await createAccount(pool, S, { parentId: root, scopeKind: 'brand', scopeRef: S.brandId, currency: 'USD', limitMinor: 1_000, periodStart: now, periodEnd: end });
  await withScope(pool, S, async c => {
    product = (await c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state) VALUES ($1,$2,'AG-1','Afterglow Shell','apparel',1,12900,'USD','IN_STOCK','READY') RETURNING id`, [S.tenantId, S.brandId])).rows[0].id;
    const inv = (await c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, cutoff_at) VALUES ($1,$2,'tiktok',$3,now()) RETURNING id::text`, [S.tenantId, S.brandId, `tt-${randomUUID().slice(0, 8)}`])).rows[0].id;
    insight = (await c.query(`INSERT INTO oge.research_insights(tenant_id, brand_id, pattern_key, category, pattern, evidence_refs, confidence, expires_at) VALUES ($1,$2,'flash-reveal','outlier_mechanism','Outliers reveal the reflective effect with a flash in the first second',$3,0.6, now()+interval '30 days') RETURNING id`, [S.tenantId, S.brandId, JSON.stringify([{ kind: 'research_inventory', ref: inv }])])).rows[0].id;
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'operator','brand.dna','brand',$4,$3)`, [S.tenantId, S.brandId, JSON.stringify(DNA), S.brandId]);
  });
});
afterAll(async () => { srv.close(); await pool.end(); });
const run = async (until: () => Promise<boolean>) => {
  const r = new Runner(pool, { tenantId: S.tenantId, pollMs: 50, handlers: cycleHandlers({ llm: () => new AnthropicGateway(new Anthropic({ apiKey: 'k', baseURL: base, maxRetries: 0 })), llmBudgetLeaf: async () => leaf }) });
  const p = r.run(); const t0 = Date.now(); while (Date.now() - t0 < 20_000 && !(await until())) await new Promise(x => setTimeout(x, 100)); r.stop(); await p;
};
const job = (kind: string) => withScope(pool, S, c => c.query(`SELECT state, last_error, result FROM oge.jobs WHERE kind=$1 ORDER BY created_at DESC LIMIT 1`, [kind]).then(x => x.rows[0]));

describe('brief_draft (autonomous, critic-gated)', () => {
  it('generic draft → critic feedback → revised draft passes → DRAFT brief citing the insight; cost settled', async () => {
    queue.push({ stop: 'end_turn', body: generic }, { stop: 'end_turn', body: good });
    await enqueue(pool, S, { kind: 'brief_draft', operation: 'brief_draft', logicalId: `bd-${randomUUID()}`, revision: 1, payload: { productId: product, platform: 'instagram', markets: ['US'], insightIds: [insight] }, autonomyClass: 'A1' });
    await run(async () => ['SUCCEEDED', 'FAILED_TERMINAL', 'DEAD_LETTER'].includes((await job('brief_draft'))?.state));
    const j = await job('brief_draft'); expect(j.state).toBe('SUCCEEDED'); expect(j.result.attempts).toBe(2);
    const gen = (reqs as unknown as { input: string; judge: boolean }[]).filter(r => !r.judge);
    expect(gen.at(-1)!.input).toContain('generic_language');                                     // the critic's findings were fed back to the generator
    expect((reqs as unknown as { judge: boolean }[]).filter(r => r.judge).length).toBe(2);        // an independent judge call per draft
    const b = (await withScope(pool, S, c => c.query(`SELECT status, evidence_refs, created_by FROM oge.creative_briefs WHERE id=$1`, [j.result.briefId]))).rows[0];
    expect(b).toEqual({ status: 'draft', evidence_refs: [{ kind: 'research_insight', ref: insight }], created_by: 'llm:brief_draft' });
    const per = Math.ceil((3000 * 4 + 1500 * 20) / 1e6 * 100);
    expect((await getAccount(pool, S, leaf))!.settledMinor).toBe(4 * per); expect((await getAccount(pool, S, leaf))!.reservedMinor).toBe(0);   // 2 generator + 2 judge calls, all booked
  }, 40_000);
  it('CRE-04 hook tournament: a family with concluded-experiment lift beats the drafter\'s own hook; screened candidates are recorded; the brief names the winner', async () => {
    await withScope(pool, S, c => c.query(`INSERT INTO oge.experiments(tenant_id, brand_id, hypothesis, variable, arms, control_arm, primary_metric, min_units_per_arm, seed, status, decision, result, created_by, concluded_at)
      VALUES ($1,$2,'Price-anchored openers lift 48h views against flash reveals','hook_family','["flash_reveal","price_anchor"]','flash_reveal','views_48h',5,'s1','concluded','treatment_better',$3,'test',now())`,
      [S.tenantId, S.brandId, JSON.stringify([{ arm: 'price_anchor', decision: 'treatment_better', relative: 0.6, effect: 0.47, ci95: [0.2, 0.7], unitsPerArm: { flash_reveal: 120, price_anchor: 120 }, strataUsed: 2, causal: true }])]));
    const anchored = 'Afterglow Shell at $129, lit by one phone flash';
    queue.push({ stop: 'end_turn', body: { ...good, hook_candidates: [...good.hook_candidates, { text: anchored, family: 'price_anchor' }, { text: 'Riders hate being invisible after dark', family: 'Problem First!' }] } },
      { stop: 'end_turn', body: { ...good, hook_family: 'price_anchor', draft: { ...good.draft, hook: anchored } } });                // the drafter rebuilds the video around the winning hook
    await enqueue(pool, S, { kind: 'brief_draft', operation: 'brief_draft', logicalId: `bd-${randomUUID()}`, revision: 1, payload: { productId: product, platform: 'instagram', markets: ['US'], insightIds: [insight] }, autonomyClass: 'A1' });
    await run(async () => ['SUCCEEDED', 'FAILED_TERMINAL', 'DEAD_LETTER'].includes((await job('brief_draft'))?.state));
    const j = await job('brief_draft'); expect(j.state).toBe('SUCCEEDED'); expect(j.result.attempts).toBe(2);
    const gen = (reqs as unknown as { input: string; judge: boolean }[]).filter(r => !r.judge); expect(JSON.parse(gen.at(-1)!.input).use_this_hook_exactly).toEqual({ text: anchored, family: 'price_anchor' });
    const b = (await withScope(pool, S, c => c.query(`SELECT hook_strategy FROM oge.creative_briefs WHERE id=$1`, [j.result.briefId]))).rows[0];
    expect(b.hook_strategy).toContain('[hook tournament winner: price_anchor]');
    const a = (await withScope(pool, S, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='creative.draft' AND object_id=$1`, [j.result.briefId]))).rows[0].detail;
    expect(a.draft.hook).toBe(anchored); expect(a.hookTournament).toMatchObject({ rebuiltAroundWinner: true, winner: { family: 'price_anchor', rationale: { evidenceSource: 'experiment', n: 120 } } });
    // the drafter's own flash hook was already used by an earlier brief (novelty −0.3), so the unmeasured problem_first opener ranks above it; labels are normalised
    expect(a.hookTournament.finalists.map((f: { family: string }) => f.family)).toEqual(['price_anchor', 'problem_first', 'flash_reveal']);
    expect(a.hookTournament.screened.map((x: { reason: string }) => x.reason)).toEqual(Array(5).fill('cliche'));
    expect(a.hookTournament.entered).toBe(9);   // own pick + 8 candidates (the own pick is also listed: de-duplicated before ranking)
  }, 40_000);
  it('ENG-01 reach objective: a no-product, engagement-designed video passes; objective + engagement design are stored; bait is fed back', async () => {
    const reach = { ...good, hook_family: 'flash_reveal', hook_candidates: [{ text: 'Your commute, seen from the driver seat', family: 'pov' }],
      engagement: { format: 'POV', share_trigger: { line: 'Send this to the friend who rides home in the dark', recipient: 'a friend who cycles at night' }, comment_prompt: 'What is the darkest part of your ride?', loop_device: 'last frame is the first frame' },
      draft: { hook: 'Your commute, seen from the driver seat', script: 'From behind the wheel, most riders vanish until the last second. Watch what a driver actually sees at night.',
        caption: 'Seen from the driver seat. What is the darkest part of your ride?', cta: 'Tell me the darkest part of your ride in the comments',
        shots: [{ startS: 0, endS: 1.4, purpose: 'hook', description: 'driver POV, dark street' }, { startS: 1.4, endS: 9, purpose: 'context', description: 'rider appears late' }, { startS: 9, endS: 11, purpose: 'cta', description: 'question card' }] } };
    const baited = { ...reach, draft: { ...reach.draft, caption: 'Comment YES if you ride at night' } };
    queue.push({ stop: 'end_turn', body: baited }, { stop: 'end_turn', body: reach });
    const before = reqs.length;
    await enqueue(pool, S, { kind: 'brief_draft', operation: 'brief_draft', logicalId: `bd-${randomUUID()}`, revision: 1, payload: { productId: product, platform: 'tiktok', markets: ['US'], insightIds: [insight], objective: 'reach' }, autonomyClass: 'A1' });
    await run(async () => ['SUCCEEDED', 'FAILED_TERMINAL', 'DEAD_LETTER'].includes((await job('brief_draft'))?.state));
    const j = await job('brief_draft'); expect(j.state).toBe('SUCCEEDED');
    const gen = (reqs as unknown as { input: string; judge: boolean }[]).slice(before).filter(r => !r.judge);
    expect(JSON.parse(gen[0]!.input).objective).toBe('reach'); expect(gen.at(-1)!.input).toContain('engagement_bait_comment_baiting');
    const b = (await withScope(pool, S, c => c.query(`SELECT content_objective, engagement_design FROM oge.creative_briefs WHERE id=$1`, [j.result.briefId]))).rows[0];
    expect(b).toEqual({ content_objective: 'reach', engagement_design: { format: 'pov', shareTrigger: { line: 'Send this to the friend who rides home in the dark', recipient: 'a friend who cycles at night' }, commentPrompt: 'What is the darkest part of your ride?', loopDevice: 'last frame is the first frame' } });
  }, 40_000);
  it('owner rules (O2 no price, O5 effect beat): the drafter never sees the price; a priced / effect-less draft is fed back; a labelled, disclosed AI effect beat passes in REACH', async () => {
    const slug = (await withScope(pool, { tenantId: S.tenantId }, c => c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [S.brandId]))).rows[0].slug as string;
    const { recordOwnerOverrides } = await import('../../apps/operator/owner-overrides.js');
    await recordOwnerOverrides(pool, S.tenantId, { schema: 'oge.owner_overrides.v1', brandSlug: slug, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', creative: { noPriceInCreative: true, effectBeatEveryVideo: true } }, { dryRun: false, actor: 'operator:test' });
    const ok = { ...good, hook_family: 'pov', hook_candidates: [{ text: 'Same street, three months of night rides', family: 'pov' }],
      engagement: { format: 'storytime', comment_prompt: 'What is the darkest part of your ride?' },
      draft: { hook: 'Same street, three months of night rides', script: 'Month one he is invisible to drivers. Month three, same street, every driver slows down.',
        caption: 'Same street, three months on. What is the darkest part of your ride?', cta: 'Tell me the darkest part of your ride in the comments', disclosure: { ai_generated: true },
        shots: [{ startS: 0, endS: 1.4, purpose: 'hook', description: 'dark street, rider barely visible' }, { startS: 1.4, endS: 7, purpose: 'context', description: 'night rides montage' },
          { startS: 7, endS: 10, purpose: 'effect', description: 'month 3: drivers slow down as the jacket lights up', onScreenText: 'Month 3 · Dramatisation' }, { startS: 10, endS: 12, purpose: 'cta', description: 'question card' }] } };
    const priced = { ...ok, draft: { ...ok.draft, script: 'Night rides for $129 total.', shots: ok.draft.shots.filter(x => x.purpose !== 'effect').map(x => (x.purpose === 'cta' ? { ...x, startS: 7 } : x)) } };
    queue.push({ stop: 'end_turn', body: priced }, { stop: 'end_turn', body: ok });
    const before = reqs.length;
    await enqueue(pool, S, { kind: 'brief_draft', operation: 'brief_draft', logicalId: `bd-${randomUUID()}`, revision: 1, payload: { productId: product, platform: 'tiktok', markets: ['US'], insightIds: [insight], objective: 'reach' }, autonomyClass: 'A1' });
    await run(async () => ['SUCCEEDED', 'FAILED_TERMINAL', 'DEAD_LETTER'].includes((await job('brief_draft'))?.state));
    const j = await job('brief_draft'); expect(j.state).toBe('SUCCEEDED'); expect(j.result.attempts).toBe(2);
    const gen = (reqs as unknown as { input: string; judge: boolean }[]).slice(before).filter(r => !r.judge);
    expect(JSON.parse(gen[0]!.input).product).toEqual({ id: product, title: 'Afterglow Shell', category: 'apparel' });          // no price_minor / currency
    expect(gen.at(-1)!.input).toContain('price_in_creative'); expect(gen.at(-1)!.input).toContain('no_effect_beat');
    const a = (await withScope(pool, S, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='creative.draft' AND object_id=$1`, [j.result.briefId]))).rows[0].detail;
    expect(a.draft.disclosure).toEqual({ aiGenerated: true }); expect(a.critique.metrics.effect_shots).toBe(1);
  }, 40_000);
  it('a refusal is terminal and goes to human review; nothing is stored', async () => {
    queue.push({ stop: 'refusal', body: null });
    const before = (await withScope(pool, S, c => c.query(`SELECT count(*)::int n FROM oge.creative_briefs`))).rows[0].n;
    await enqueue(pool, S, { kind: 'brief_draft', operation: 'brief_draft', logicalId: `bd-${randomUUID()}`, revision: 1, payload: { productId: product, platform: 'instagram', markets: ['US'], insightIds: [insight] }, autonomyClass: 'A1' });
    await run(async () => ['FAILED_TERMINAL', 'DEAD_LETTER'].includes((await job('brief_draft'))?.state));
    const j = await job('brief_draft'); expect(j.state).toBe('FAILED_TERMINAL'); expect(j.last_error).toMatch(/human review/);
    expect((await withScope(pool, S, c => c.query(`SELECT count(*)::int n FROM oge.creative_briefs`))).rows[0].n).toBe(before);
    expect((await getAccount(pool, S, leaf))!.reservedMinor).toBe(0);
  }, 40_000);
});
