/**
 * Five-brand simulation stages as Runner handlers (kinds `sim_*`). The OGE worker has handlers only for research, generation ticks, publishing,
 * reconcile and KPI snapshots; every other pipeline stage (onboarding, brief, edit+QC, release/approval, analytics ingest, learning, next-cycle plan)
 * has NO handler in apps/worker — these test-side handlers call the engines' PUBLIC functions so the whole chain still runs through the Runner.
 * That is itself a finding (docs/acceptance/e2e-simulation-2026-11-28.md). Content (briefs, copy) is TEST-AUTHORED.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { operatorPool } from '../helpers/db.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { enqueue, type Lease } from '../../engines/orchestrator/tasks.js';
import { advanceOnboarding } from '../../engines/account-lifecycle/onboarding.js';
import { critique, hookTournament, similarity, type BrandDNA, type Draft, type Critique, type FamilyEvidence } from '../../engines/creative-intelligence/creative-critic.js';
import { activeInsights, insightEvidenceRef } from '../../engines/deep-research/insights.js';
import { createVersion, recordRun } from '../../engines/creative-intelligence/prompt-lab.js';
import { compile } from '../../engines/creative-intelligence/prompt-compiler.js';
import { planGeneration, type GenerationAdapter } from '../../engines/production/generation.js';
import { editVideo } from '../../engines/editing/pipeline.js';
import { synthBeatTrack } from '../../engines/editing/synth.js';
import { put } from '../../infrastructure/storage/cas.js';
import { activeLessons, assign, designExperiment, evaluateExperiment, linkPublication, recordLesson, startExperiment, type Analysis } from '../../engines/learning/experiments.js';
import { resolveLocal } from '../../engines/global-market/schedule.js';
import { kpis } from '../../engines/sales-attribution/kpi.js';
import type { Handler } from '../../apps/worker/runner.js';
import { onboardingDeps, registerAssetWithEvidence, releasePublication, type AssetEvidence, type BrandWorld, type SimPlatform, type World } from './sim-world.js';
import { storyboardFor, type BrandProfile, type HookVariant } from './sim-profiles.js';
import { PROFILES } from './sim-profiles.js';

const PORTRAIT_PREFIXES = ['1041_', '1062_', '118_', '119_', '257_', '258_', '259_', '266_', '269_', '336_', '547_', '558_', '617_', '735_', '736_', '737_', '84_', '85_', '891_', '794_'];
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CORPUS_DIR = path.resolve(HERE, '../../../daten/research/ai-moda/source/video_files');

/** Follow-up creative of cycle 2 (test-authored; the hook depends on the family the measured result selects). */
export const NEXT: Record<string, { hooks: Record<string, string>; script: string; caption: string; shots: [string, string, string, string]; cta: string }> = {
  streetwear: { hooks: { wide_street: 'Crosswalk at dusk, the shell shrugs off a bus splash', macro_seam: 'Pour a bottle over the taped seam, count to ten' }, cta: 'Tap to shop the Voltcoat shell today',
    script: 'Second drop of the taped seam rain shell: bus splash, hood in a crosswind, then it packs into the pocket. Stays dry on the commute.', caption: 'Bus splash test: Voltcoat rain shell, taped seam, hood up. Packs into the pocket.', shots: ['bus splash hitting a black shell sleeve at a crosswalk', 'hood in a crosswind on a bridge, taped seam in focus', 'shell stuffed into its own pocket, zip closed', 'tap to shop the Voltcoat shell today'] },
  skincare: { hooks: { bare_hands: 'Two minutes after washing, the barrier cream is still doing its job', label_read: 'Count them with us: twelve ingredients, none of them perfume' }, cta: 'Order the Halden cream through the shop link',
    script: 'Follow-up: skin after the tap, the barrier cream in a handbag, twelve ingredients listed. Fragrance-free so nothing to react to and comfortable skin after washing.', caption: 'Back from the sink: Halden fragrance-free barrier cream, twelve ingredients, comfortable skin after washing.', shots: ['hands drying after the tap, a pea of cream beside the sink', 'tub dropped into a handbag next to keys', 'ingredient list read aloud against the tub', 'order the Halden cream through the shop link'] },
  kitchen: { hooks: { ein_druck: 'Ganze Zehe, null Reste, kein Messer', drei_teile: 'Spülmaschine oder Hand: drei Teile, zwei Sekunden' }, cta: 'Bestellen Sie die Presse jetzt im Shop',
    script: 'Folgevideo: die Edelstahl Knoblauchpresse presst eine ganze Zehe, wird in drei Teile zerlegt und ist leicht zu reinigen. Der Knoblauch wird ohne Reste zerlegt.', caption: 'Ganze Zehe ohne Reste: Küchenwerk Presse aus Edelstahl, dreiteilig und leicht zu reinigen.', shots: ['ganze Zehe in der Presse auf dem Holzbrett', 'Presse in drei Teilen unter dem Strahl', 'Pasta Pfanne mit frischem Knoblauch', 'bestellen Sie die Presse jetzt im Shop'] },
  dog: { hooks: { collar_choke: 'Leash goes tight, harness does not mind', hill_trot: 'Four kilometres of switchbacks and not one tug' }, cta: 'Tap the link to get the Trailtail harness',
    script: 'Follow-up on the dog harness: switchbacks at sunrise, the chest strap spreads the pull, reflective trim lights up in the car headlights.', caption: 'Switchbacks at sunrise with the Trailtail dog harness. Chest strap, reflective trim for dark trails.', shots: ['leash tightening on a switchback, dog steady', 'chest strap close-up while the dog trots', 'headlights catching the reflective trim at dusk', 'tap the link to get the Trailtail harness'] },
  camping: { hooks: { dawn_boil: 'Wind picks up, the ring keeps the flame honest', pack_flat: 'Mug, stove, fuel: one pouch, one hand' }, cta: 'Get the Emberfold stove at the shop link',
    script: 'Follow-up on the folding stove: windshield ring in a gust, two cups in about three minutes, then it folds flat for the pack inside a mug-sized pouch.', caption: 'Gusty ridge, steady flame: Emberfold folding stove with windshield ring. Folds flat for the pack.', shots: ['gust bending a tarp while the flame holds', 'timer reading three minutes beside two cups', 'stove folded flat into the mug-sized pouch', 'get the Emberfold stove at the shop link'] },
};

export interface Ctx {
  pool: Pool; w: World; genAdapter: GenerationAdapter; evidenceDir: string; stamp: string; clock: () => Date;
  state: Map<string, { asset?: AssetEvidence; briefId?: string; experimentId?: string; texts: string[]; prompt?: { versionId: string; promptText: string }; units: { unitKey: string; platform: SimPlatform; arm: string; publicationId?: string }[]; edit?: unknown; plan?: unknown }>;
  timings: Record<string, number>; critiques: Record<string, Critique[]>; studio: { musicDir: string };
}
const st = (c: Ctx, b: BrandWorld) => { let s = c.state.get(b.brandId); if (!s) { s = { texts: [], units: [] }; c.state.set(b.brandId, s); } return s; };
const brandOf = (c: Ctx, lease: Lease) => c.w.brands.find(b => b.brandId === lease.brandId)!;
export const dnaOf = (b: BrandWorld): BrandDNA => ({ ...b.profile.dna, brandId: b.brandId, market: b.profile.market, locale: b.profile.locale });
const flat = (d: Draft) => [d.hook, d.script, d.caption, d.cta, ...d.shots.map(s => `${s.description} ${s.onScreenText ?? ''} ${s.voiceover ?? ''}`)].join(' \n ');
export const draftOf = (b: BrandWorld, v: { hook: string; script: string; caption: string }, platform: Draft['platform'], shotLabels?: [string, string, string, string], cta?: string): Draft => {
  const base = storyboardFor(b.profile); const shots = shotLabels ? base.map((s, i) => ({ ...s, description: shotLabels[i]! })) : base;
  return { brandId: b.brandId, platform, hook: v.hook, script: v.script, caption: v.caption, cta: cta ?? b.profile.cta, shots };
};
/** Texts of the OTHER brands' first-cycle creatives (what the critic compares against for cross-brand differentiation). */
export const referenceTexts = (all: BrandWorld[]) => all.map(o => ({ brandId: o.brandId, text: flat(draftOf(o, o.profile.variants[0], 'instagram')) + ' \n ' + flat(draftOf(o, o.profile.variants[1], 'instagram')) }));
export const flatText = flat;

const variantByFamily = (p: BrandProfile, fam: string): HookVariant => p.variants.find(v => v.family === fam)!;

// ------------------------------------------------------------------ analytics simulation (the ONLY invented numbers; labelled SIMULATED)
/** Deterministic audience model: views at a fixed age for one post. plantedLift is the planted ground truth of the treatment arm. */
export function plantedViews(p: BrandProfile, arm: string, unitKey: string, ageH: number): number {
  const h = crypto.createHash('sha256').update(`${p.slug}|${unitKey}`).digest(); const noise = 0.9 + (h[0]! / 255) * 0.2;       // ±10 %
  const lift = arm === p.variants[1].family ? p.plantedLift : 1; const growth = ageH <= 24 ? 0.55 : ageH <= 48 ? 1 : 1.35;
  return Math.max(1, Math.round(p.baseViews * lift * noise * growth));
}

// ------------------------------------------------------------------ handlers
export function simHandlers(c: Ctx): Record<string, Handler> {
  const { pool } = c;
  const H: Record<string, Handler> = {
    sim_onboard: async ({ lease }) => {
      const b = brandOf(c, lease); const p = lease.payload as { runId: string; platform: SimPlatform };
      return { ok: true, result: await advanceOnboarding(pool, b.scope, p.runId, onboardingDeps(c.w, b, p.platform)) };
    },
    sim_backlog: async ({ lease }) => {
      await new Promise(r => setTimeout(r, 25));
      await withScope(pool, { tenantId: lease.tenantId, brandId: lease.brandId }, q => q.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'sim','backlog.done','job',$3,'{}')`, [lease.tenantId, lease.brandId, lease.jobId]));
      return { ok: true };
    },
    /** Cycle-1: research insight -> experiment design -> randomized arm per unit -> per-platform drafts -> critic -> draft brief. Fails (terminal) if the critic blocks. */
    sim_brief: async ({ lease }) => {
      const b = brandOf(c, lease); const s = st(c, b); const p = b.profile; const pl = lease.payload as { units: { platform: SimPlatform; n: number }[]; minUnitsPerArm: number };
      const ins = (await activeInsights(pool, b.scope, new Date())).find(i => i.category === 'outlier_mechanism') ?? (await activeInsights(pool, b.scope, new Date()))[0];
      if (!ins) return { ok: false, retryable: false, error: 'no active research insight for this brand: brief would not be evidence-backed' };
      const [control, treatment] = p.variants;
      const exp = await designExperiment(pool, b.scope, { hypothesis: p.hypothesis(treatment.family), variable: 'hook_family', arms: [control.family, treatment.family], controlArm: control.family, primaryMetric: 'views_48h',
        strataKeys: ['platform', 'account'], minUnitsPerArm: pl.minUnitsPerArm, createdBy: 'sim-learning', evidenceRefs: [insightEvidenceRef(ins.id)] });
      await startExperiment(pool, b.scope, exp); s.experimentId = exp;
      const refs = [insightEvidenceRef(ins.id)]; const crits: Critique[] = []; const others = referenceTexts(c.w.brands.filter(o => o.brandId !== b.brandId));
      for (const u of pl.units) {   // arm assignment is recorded BEFORE anything is produced
        const unitKey = `${p.slug}:c1:${u.platform}:${u.n}`; const acct = b.accounts[u.platform]!;
        const arm = await assign(pool, b.scope, exp, unitKey, { platform: u.platform, account: acct.accountId }); s.units.push({ unitKey, platform: u.platform, arm });
      }
      for (const arm of new Set(s.units.map(u => u.arm))) {
        const v = variantByFamily(p, arm); const d = draftOf(b, v, 'instagram'); const k = critique(d, { dna: dnaOf(b), verifiedClaims: [], ownHistory: s.texts, otherBrands: others });
        crits.push(k); if (!k.pass) return { ok: false, retryable: false, error: `critic blocked ${p.key}/${arm}: ${k.findings.filter(f => f.severity === 'block').map(f => f.code + ':' + f.detail).join('; ')}` };
      }
      for (const u of ['youtube_shorts'] as const) { const arm = s.units.find(x => x.platform === 'youtube')?.arm; if (arm) { const k = critique(draftOf(b, variantByFamily(p, arm), u), { dna: dnaOf(b), verifiedClaims: [], ownHistory: s.texts, otherBrands: others }); crits.push(k); if (!k.pass) return { ok: false, retryable: false, error: `critic blocked ${p.key}/youtube: ${k.findings.map(f => f.code).join(',')}` }; } }
      c.critiques[b.brandId] = crits;
      const first = variantByFamily(p, s.units[0]!.arm);
      const briefId = await withScope(pool, b.scope, q => q.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,'{instagram,youtube}','sim-brief-author') RETURNING id`,
        [b.scope.tenantId, b.brandId, b.productId, p.hypothesis(treatment.family), JSON.stringify(refs), p.audience, p.relevance, [p.market], p.hookStrategy(first.family), p.retention, p.objective]).then(r => r.rows[0].id as string));
      { const op = operatorPool(1); try { await humanApproveBrief(op, { tenantId: b.scope.tenantId }, briefId, 'operator'); } finally { await op.end(); } }   // H4/0037: the sim's human operator approves the brief before any generation
      s.briefId = briefId; s.texts.push(...[...new Set(s.units.map(u => u.arm))].map(a => flat(draftOf(b, variantByFamily(p, a), 'instagram'))));
      return { ok: true, result: { briefId, experimentId: exp, insightId: ins.id, arms: s.units.map(u => u.arm), critic: crits.map(k => ({ pass: k.pass, score: k.score, maxCross: k.metrics.max_cross_brand_similarity })) } };
    },
    /** Prompt version (tenant knowledge) -> compiled prompt -> planGeneration (budget reserved BEFORE any provider call). */
    sim_gen_plan: async ({ lease }) => {
      const b = brandOf(c, lease); const s = st(c, b); const p = b.profile; const pl = lease.payload as { cycle: number };
      const v = await createVersion(pool, c.w.tenant, { family: `${p.slug}-hero`, spec: p.scene, routeId: 'higgsfield-image', sourceKind: 'original', rightsNote: 'sim: original scene spec authored for the simulation' });
      const compiled = compile(p.scene, 'higgsfield-image', { dryRun: true }); const prompt = `${compiled.prompt} [cycle ${pl.cycle}, version ${v.version}]`;
      s.prompt = { versionId: v.id, promptText: prompt };
      const r = await planGeneration(pool, b.scope, { adapter: c.genAdapter, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 },
        request: { kind: 'image', prompt, aspectRatio: '9:16', seed: 11 + b.idx }, leafAccountId: b.leafGen, promptVersionId: v.id, briefId: s.briefId! });
      return { ok: true, result: r };
    },
    /** ONE short real edit on local corpus clips (input only) + QC; evidence + registered asset. Output QC verdict is MEASURED, the reviewer attestation is SIMULATED. */
    sim_edit: async ({ lease }) => {
      const b = brandOf(c, lease); const s = st(c, b); const p = b.profile;
      const names = fs.readdirSync(CORPUS_DIR).filter(n => /\.(mp4|mov)$/i.test(n)).sort();
      const all = PORTRAIT_PREFIXES.map(x => names.find(n => n.startsWith(x))).filter(Boolean) as string[];
      const src = Array.from({ length: 14 }, (_, k) => path.join(CORPUS_DIR, all[(b.idx * 3 + k) % all.length]!));
      const out = path.join(c.studio.musicDir, `${p.slug}-${c.stamp}.mp4`);
      const music = await synthBeatTrack({ bpm: p.bpm, offsetS: 0.25, durationS: 20, file: path.join(c.studio.musicDir, `${p.slug}-beat.wav`) });
      const t0 = Date.now();
      const o = await editVideo({ style: 'fast_hook', targetDurationS: 8, platform: 'instagram', hookWindowS: 1.5, captionsFromSpeech: false, musicTrack: music, headline: p.headline }, src, out);
      const bytes = fs.readFileSync(out); const stored = put(b.scope.tenantId, b.brandId, bytes, c.w.casRoot);
      const asset = await registerAssetWithEvidence(pool, b, stored.sha256, stored.byteSize, o.qc.pass); s.asset = asset;
      // media copies are opt-in (each run is ~35 MB): OGE_E2E_MEDIA=1 keeps the rendered mp4s as evidence
      if (process.env.OGE_E2E_MEDIA === '1') { fs.mkdirSync(path.join(c.evidenceDir, 'media'), { recursive: true }); fs.copyFileSync(out, path.join(c.evidenceDir, 'media', `${c.stamp}-${p.slug}.mp4`)); }
      fs.writeFileSync(path.join(c.evidenceDir, `${c.stamp}-edit-${p.slug}.json`), JSON.stringify({ brand: p.slug, sources: src.map(x => path.basename(x)), qc: o.qc, timingsMs: o.timingsMs, durationS: o.edl.durationS, sha256: stored.sha256, bytes: stored.byteSize }, null, 1));
      s.edit = { qcPass: o.qc.pass, failed: o.qc.failed, durationS: o.edl.durationS, wallMs: Date.now() - t0, timingsMs: o.timingsMs, sha256: stored.sha256 };
      return o.qc.pass ? { ok: true, result: s.edit } : { ok: false, retryable: false, error: `QC failed: ${JSON.stringify(o.qc.failed)}` };
    },
    /** Approved brief + asset -> manifests + signed approvals + publications -> `publish` jobs (or the crash-child for the killed-worker injection). */
    sim_release: async ({ lease }) => {
      const b = brandOf(c, lease); const s = st(c, b); const p = b.profile; const pl = lease.payload as { units: string[]; crashUnit?: string; caption?: string };
      const out: Record<string, string> = {};
      for (const key of pl.units) {
        const u = s.units.find(x => x.unitKey === key)!; const v = variantByFamily(p, u.arm);
        const rel = await releasePublication(pool, b, u.platform, { asset: s.asset!, caption: `${v.caption} #${p.slug.split('-')[0]} ${u.unitKey.split(':').pop()}`, briefId: s.briefId! });
        u.publicationId = rel.publicationId; await linkPublication(pool, b.scope, s.experimentId!, u.unitKey, rel.publicationId); out[key] = rel.publicationId;
        const payload = { publicationId: rel.publicationId, manifestId: rel.manifestId, approvalId: rel.approvalId };
        if (pl.crashUnit === key) {
          await new Promise<void>((resolve, reject) => {
            const tsx = path.resolve(HERE, '../../node_modules/.bin/tsx');
            const ch = spawn(tsx, [path.resolve(HERE, 'sim-crash-worker.ts'), JSON.stringify({ tenantId: b.scope.tenantId, brandId: b.brandId, ...payload, igBase: b.ig.base, igId: p.igSubject, cas: c.w.casRoot, key: process.env.SIM_SIGNING_KEY, leaseMs: 4000, logicalId: rel.logicalEffectKey })], { stdio: ['ignore', 'pipe', 'pipe'] });
            let err = ''; ch.stderr.on('data', d => (err += d)); ch.on('exit', (code, sig) => (sig === 'SIGKILL' || code === 137 ? resolve() : reject(new Error(`crash worker exited ${code}/${sig}: ${err.slice(0, 400)}`))));
          });
        } else await enqueue(pool, b.scope, { kind: 'publish', operation: 'publish_short_video', logicalId: rel.logicalEffectKey, revision: 1, payload, autonomyClass: 'A2' });
      }
      return { ok: true, result: out };
    },
    /** Fixed-age analytics snapshots (24/48/72 h after verified_at) for one publication. SIMULATED values (no insights adapter exists for IG/YouTube). */
    sim_snapshot: async ({ lease }) => {
      const b = brandOf(c, lease); const s = st(c, b); const pl = lease.payload as { unitKey: string };
      const u = s.units.find(x => x.unitKey === pl.unitKey)!;
      const pub = (await withScope(pool, b.scope, q => q.query(`SELECT remote_id, verified_at, state FROM oge.publications WHERE id=$1`, [u.publicationId]))).rows[0];
      if (!pub?.verified_at) return { ok: false, retryable: true, error: 'publication not verified yet', retryAfterMs: 2000 };
      let n = 0;
      for (const age of [24, 48, 72]) {
        const at = new Date(new Date(pub.verified_at).getTime() + age * 3600_000); const views = plantedViews(b.profile, u.arm, u.unitKey, age);
        for (const [metric, val] of [['views', views], ['likes', Math.round(views * 0.06)]] as const)
          n += (await withScope(pool, c.w.tenant, q => q.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
            [lease.tenantId, u.platform, pub.remote_id, at, metric, `sim:${u.platform}:${metric}:v1`, val]))).rowCount ?? 0;
      }
      return { ok: true, result: { inserted: n, remoteId: pub.remote_id } };
    },
    /** Experiment evaluation from DB-measured outcomes -> lesson (established/refuted) or a recorded insufficient-data hypothesis. No numeric input in the payload. */
    sim_learn: async ({ lease }) => {
      const b = brandOf(c, lease); const s = st(c, b); const p = b.profile; const exp = s.experimentId!;
      const [a] = await evaluateExperiment(pool, b.scope, exp, { conclude: true }) as [Analysis];
      let lessonId: string; let status: string;
      if (a.decision === 'treatment_better') { status = 'established'; lessonId = await recordLesson(pool, b.scope, { statement: `${p.name}: hook family "${p.variants[1].family}" beats "${p.variants[0].family}" on 48h views`, status: 'established', experimentId: exp, effect: a, validDays: 90, scope: { market: p.market } }); }
      else if (a.decision === 'treatment_worse') { status = 'refuted'; lessonId = await recordLesson(pool, b.scope, { statement: `${p.name}: hook family "${p.variants[1].family}" does NOT beat "${p.variants[0].family}" (worse on 48h views)`, status: 'refuted', experimentId: exp, effect: a, validDays: 90 }); }
      else { status = 'hypothesis'; lessonId = await recordLesson(pool, b.scope, { statement: a.decision === 'insufficient_data' ? `${p.name}: INSUFFICIENT DATA to compare hook families (units per arm ${JSON.stringify(a.unitsPerArm)}); keep exploring` : `${p.name}: no detectable difference between hook families on 48h views`, status: 'hypothesis', effect: a, validDays: 30 }); }
      return { ok: true, result: { decision: a.decision, status, lessonId, analysis: a } };
    },
    /** Next-cycle plan: reads ONLY DB state (lessons, experiment result, KPIs, snapshots, insights); drafts + critic-checks the cycle-2 brief; DST-aware due time. */
    sim_plan: async ({ lease }) => {
      const b = brandOf(c, lease); const s = st(c, b); const p = b.profile; const pl = lease.payload as { cycle: number; planDay: { y: number; m: number; d: number } };
      const exp = (await withScope(pool, b.scope, q => q.query(`SELECT id, status, decision, result FROM oge.experiments WHERE id=$1`, [s.experimentId]))).rows[0];
      void activeLessons; const lesson = (await withScope(pool, b.scope, q => q.query(`SELECT id, statement, status FROM oge.lessons ORDER BY (experiment_id = $1) DESC NULLS LAST, created_at DESC LIMIT 1`, [exp.id]))).rows[0] as { id: string; statement: string; status: string } | undefined;   // any status: a refuted lesson is still evidence
      const [analysis] = (await evaluateExperiment(pool, b.scope, exp.id)) as [Analysis];
      const snap = (await withScope(pool, c.w.tenant, q => q.query(`SELECT s.id::text AS id, s.value::float8 AS v FROM oge.post_snapshots s JOIN oge.publications pu ON pu.remote_id=s.external_id WHERE pu.brand_id=$1 AND s.metric='views' ORDER BY s.observed_at DESC LIMIT 1`, [b.brandId]))).rows[0];
      const ins = (await activeInsights(pool, b.scope, new Date()))[0];
      // maturity time = 80 h after the brand's last verified publication (measured from DB; the 72 h order window has closed by then)
      const mv = (await withScope(pool, b.scope, q => q.query(`SELECT max(verified_at) AS t FROM oge.publications WHERE brand_id=$1`, [b.brandId]))).rows[0].t as Date | null;
      const k = await kpis(pool, { tenantId: lease.tenantId, brandId: b.brandId }, new Date((mv ?? new Date()).getTime() + 80 * 3600_000));   // brand-narrowed KPI read
      const fams: FamilyEvidence[] = [{ family: p.variants[1].family, lift: analysis.relative, n: analysis.unitsPerArm[p.variants[1].family] ?? 0, source: analysis.decision === 'insufficient_data' ? 'none' : 'experiment', refs: [exp.id] }, { family: p.variants[0].family, lift: 0, n: 0, source: 'none', refs: [] }];
      const nx = NEXT[p.key]!; const cands = p.variants.map(v => ({ text: nx.hooks[v.family]!, family: v.family }));
      const ranked = hookTournament(cands, analysis.decision === 'insufficient_data' ? [] : fams, dnaOf(b), s.texts);
      const chosen = ranked[0]!; const d = draftOf(b, { hook: chosen.text, script: nx.script, caption: nx.caption }, 'instagram', nx.shots, nx.cta);
      const crit = critique(d, { dna: dnaOf(b), verifiedClaims: [], ownHistory: s.texts, otherBrands: referenceTexts(c.w.brands.filter(o => o.brandId !== b.brandId)) });
      c.critiques[b.brandId] = [...(c.critiques[b.brandId] ?? []), crit];
      if (!crit.pass) return { ok: false, retryable: false, error: `cycle-2 critic blocked: ${crit.findings.filter(f => f.severity === 'block').map(f => `${f.code}:${f.detail}`).join('; ')}` };
      const wall = { ...pl.planDay, hh: p.scheduleWall.hh, mm: p.scheduleWall.mm };
      const due = resolveLocal(wall, p.brandTz, { gap: 'shift_forward', fold: 'earlier' });
      const refs = [{ kind: 'experiment', ref: exp.id }, ...(snap ? [{ kind: 'post_snapshot', ref: snap.id }] : []), ...(ins ? [insightEvidenceRef(ins.id)] : [])];
      const briefId = await withScope(pool, b.scope, q => q.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,'{instagram}','sim-brief-author') RETURNING id`,
        [b.scope.tenantId, b.brandId, b.productId, `Cycle ${pl.cycle}: ${lesson?.statement ?? 'no lesson'}; therefore lead with the "${chosen.family}" opener (experiment ${exp.decision ?? 'running'}, ${analysis.decision})`, JSON.stringify(refs), p.audience, p.relevance, [p.market], `${chosen.family} opener, chosen by the hook tournament from measured evidence`, p.retention, p.objective]).then(r => r.rows[0].id as string));
      const plan = { cycle: pl.cycle, briefId, family: chosen.family, rationale: chosen.rationale, decision: analysis.decision, effect: analysis.effect, relative: analysis.relative, unitsPerArm: analysis.unitsPerArm, lessonId: lesson?.id ?? null, lessonStatus: lesson?.status ?? null,
        experimentId: exp.id, snapshotRef: snap?.id ?? null, snapshotViews: snap?.v ?? null, insightId: ins?.id ?? null, kpi30d: k.windows.find(x => x.window === '30d') ?? null, dueUtc: due.ok ? due.iso : null, dueResolution: due.ok ? due.resolution : due.error, offsetMinutes: due.ok ? due.offsetMinutes : null, tz: p.brandTz, evidenceRefs: refs };
      { const op = operatorPool(1); try { await humanApproveBrief(op, { tenantId: b.scope.tenantId }, briefId, 'operator'); } finally { await op.end(); } }   // H4/0037: the next cycle generates only from an approved brief
      s.plan = plan; s.briefId = briefId;
      await withScope(pool, b.scope, q => q.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'sim-plan','plan.next_cycle','brief',$3,$4)`, [lease.tenantId, b.brandId, briefId, JSON.stringify(plan)]));
      return { ok: true, result: plan };
    },
  };
  for (const h of Object.values(H)) (h as Handler).brandOnly = true;
  return H;
}
export { PROFILES, similarity };
export const tmpDir = (label: string) => fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), label));
