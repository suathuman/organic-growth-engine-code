/**
 * Production chain for the autonomous runtime (brief → prompt → generation → edit + QC → independent QA → release → scheduled publish).
 * Every stage is a brand job, RE-ENTRANT and idempotent; it enqueues its successor with a deterministic logical id, and `production_tick`
 * (tenant, scheduled) heals any missing link from DB state — so a crash or restart between stages never loses or duplicates work.
 * Stage ledger = append-only audit events `production.<stage>` with object_id = brief id (no migration).
 *
 * Principal separation (nothing here may self-attest):
 *   - edit_assemble records the MEASURED QC report; it signs nothing.
 *   - qa_independent only REQUESTS evaluation (job kind `qa_review_request`, consumed by the evidence-signer principal, which writes the
 *     Ed25519-attested `quality_independent` / `quality_technical` / `rights` evidence).
 *   - release_prepare builds the manifest + publication, REQUESTS the release approval (`release_approval_request`, consumed by the policy
 *     service), and only after a valid approval exists schedules the `publish` job at the brand-local due time.
 * Nothing here calls a provider except generation_plan (budget-reserved planning; submission is generation_tick).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { compile, type SceneSpec } from '../../engines/creative-intelligence/prompt-compiler.js';
import { createVersion } from '../../engines/creative-intelligence/prompt-lab.js';
import { planGeneration, type GenerationAdapter } from '../../engines/production/generation.js';
import { editVideo } from '../../engines/editing/pipeline.js';
import type { LabelMeta } from '../../engines/editing/label.js';
import { isEffectShot, type Draft } from '../../engines/creative-intelligence/creative-critic.js';
import type { Objective } from '../../engines/editing/types.js';
import { createRunDir, cleanupRun } from '../../infrastructure/storage/guardian.js';
import { put, readVerified, keyFor } from '../../infrastructure/storage/cas.js';
import { verifyWithRegistry } from '../../guardian/permissions/evidence-attest.js';
import { canonicalize, sha256, type Manifest } from '../../engines/publishing-engine/manifest.js';
import { resolveLocal } from '../../engines/global-market/schedule.js';
import { localDate } from '../../engines/sales-attribution/kpi.js';
import { assign, linkPublication } from '../../engines/learning/experiments.js';
import { humanTask } from './diagnosis.js';
import { warmupAdjustDue } from '../../engines/warmup/store.js';
import { nextFreeSlot } from '../../engines/planning/posting-slots.js';
import { ownerCadenceOf, parseOwnerOverrides } from '../../engines/planning/owner-overrides.js';
import type { Handler, Schedule } from './runner.js';

export type Editor = (i: { sources: string[]; outFile: string; style: string; platform: 'instagram' | 'youtube_short' | 'tiktok'; targetDurationS: number; headline?: string; seed: number; aiSourceShas?: string[] }) => Promise<{ pass: boolean; failed: string[]; durationS: number; report?: unknown; label?: LabelMeta | null }>;
/** Which edit sources get the burned-in Dramatisation plate: every AI source (synthetic / ai_generated) when the draft has an AI result shot. */
export function labelSourcesFor(draft: Pick<Draft, 'shots'> | null | undefined, src: { sha256: string; synthetic: boolean; origin: string }[]): { labelRequired: boolean; aiSourceShas: string[] } {
  const labelRequired = !!draft?.shots?.some(isEffectShot);
  return { labelRequired, aiSourceShas: labelRequired ? src.filter(a => a.synthetic || a.origin === 'ai_generated').map(a => a.sha256) : [] };
}
/** Default editor = the real pipeline (ffmpeg); injected in tests. */
export const pipelineEditor: Editor = async i => {
  const o = await editVideo({ style: i.style as Objective['style'], targetDurationS: i.targetDurationS, platform: i.platform as Objective['platform'], hookWindowS: 1.5, captionsFromSpeech: false, seed: i.seed, ...(i.headline && { headline: i.headline }), ...(i.aiSourceShas?.length && { dramatisationLabel: { aiSourceShas: i.aiSourceShas } }) }, i.sources, i.outFile);
  return { pass: o.qc.pass, failed: o.qc.failed, durationS: o.edl.durationS, report: { checks: o.qc.checks.map(c => ({ id: c.id, status: c.status, severity: c.severity })), specStatus: o.qc.specStatus }, label: o.render.label };
};

export interface PostingWindow { hh: number; mm: number; durationMin?: number; label?: string }
export interface ProductionDeps {
  clock?: () => Date; casRoot?: string;
  /** Sandbox/dev only, explicit: compile unverified routes as dry-run and CARRY that fact (verified=false) instead of holding. Default false = hold visibly. */
  allowUnverifiedRoutes?: boolean; routeId?: string;
  genAdapter?: () => GenerationAdapter | null;
  genLeaf: (brandId: string) => Promise<string | null>;
  editor?: Editor; workRoot?: string; storageGuard?: (bytes: number) => void;
  maxRepairs?: number; maxRegenerations?: number; maxGenCostMinor?: number; evidenceMaxAgeMs?: number;
  /** Fallback window when neither an experiment arm nor a planner decision names one. */
  defaultWindow?: PostingWindow;
  /** Guardian signer client (socket). Absent → no auto approvals are issued (briefs wait for the operator): fail closed, never in-process signing. */
  guardian?: import('../../guardian/signer/service.js').GuardianApi;
  /** production_tick work bound (G9): max briefs examined per brand and per tick. */
  tick?: { perBrand?: number; max?: number };
}
type S = { tenantId: string; brandId: string };
const REPAIR_STYLES = ['fast_hook', 'calm_story', 'product_demo'];

const ledger = async (c: Client, briefId: string, stage: string): Promise<{ detail: Record<string, any>; id: number }[]> =>
  (await c.query(`SELECT id, detail FROM oge.audit_events WHERE action=$1 AND object_type='creative_brief' AND object_id=$2 ORDER BY id`, [`production.${stage}`, briefId])).rows.map(r => ({ id: Number(r.id), detail: r.detail }));
const record = (c: Client, S: S, briefId: string, stage: string, detail: unknown) =>
  c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'worker',$3,'creative_brief',$4,$5)`, [S.tenantId, S.brandId, `production.${stage}`, briefId, JSON.stringify(detail)]);
const next = (pool: Pool, S: S, kind: string, briefId: string, key: string, payload: Record<string, unknown>, o: { rev?: number; maxAttempts?: number; runAfter?: Date; a?: 'A1' | 'A2' } = {}) =>
  enqueue(pool, S, { kind, operation: `production.${kind}`, logicalId: `${kind}:${briefId}:${key}`, revision: o.rev ?? 1, payload, autonomyClass: o.a ?? 'A1', maxAttempts: o.maxAttempts ?? 8, ...(o.runAfter && { runAfter: o.runAfter }) });

/** Asset evidence that preflight will accept: PASS, unexpired, bound to these bytes, valid registered-signer attestation. */
export async function attestedEvidence(c: Client, tenantId: string, brandId: string, sha: string, now: Date): Promise<{ independent?: string; technical?: string; rights?: string }> {
  const rows = (await c.query(`SELECT id, tenant_id, brand_id, kind, subject_ref, verdict, valid_until, verified_by, attestation FROM oge.evidence_records
      WHERE brand_id=$1 AND subject_ref=$2 AND kind IN ('quality_independent','quality_technical','rights') AND verdict='PASS' AND valid_from <= $3 AND valid_until > $3 ORDER BY created_at DESC`, [brandId, sha, now])).rows;
  const out: { independent?: string; technical?: string; rights?: string } = {};
  for (const r of rows) {
    const key = r.kind === 'quality_independent' ? 'independent' : r.kind === 'quality_technical' ? 'technical' : 'rights';
    if (out[key]) continue;
    if (await verifyWithRegistry(c, { tenantId: r.tenant_id, brandId: r.brand_id, kind: r.kind, subjectRef: r.subject_ref, verdict: r.verdict, validUntil: (r.valid_until as Date).toISOString(), verifiedBy: r.verified_by }, r.attestation)) out[key] = r.id;
  }
  return out;
}

const parseWindow = (arm: string): PostingWindow | null => { const m = /^w(\d{2})(\d{2})(?:d(\d+))?$/.exec(arm); return m ? { hh: Number(m[1]), mm: Number(m[2]), durationMin: m[3] ? Number(m[3]) : 180, label: arm } : null; };
export const windowArm = (w: PostingWindow) => `w${String(w.hh).padStart(2, '0')}${String(w.mm).padStart(2, '0')}${w.durationMin ? `d${w.durationMin}` : ''}`;

/** DST-aware due time: if `now` is inside today's window (local wall time) → due now; otherwise the next window start. All via resolveLocal. */
export function dueFor(now: Date, tz: string, w: PostingWindow): { dueAtUtc: string; resolution: string; offsetMinutes: number; localDay: string; reason: 'inside_window' | 'next_window' } | null {
  const dur = (w.durationMin ?? 180) * 60_000;
  const wallOn = (day: string) => { const [y, m, d] = day.split('-').map(Number) as [number, number, number]; return resolveLocal({ y, m, d, hh: w.hh, mm: w.mm }, tz, { gap: 'shift_forward', fold: 'earlier' }); };
  const today = localDate(now, tz); const t = wallOn(today); if (!t.ok) return null;
  // a window that started YESTERDAY (local) may still be open after local midnight (e.g. 23:30 + 180 min at 00:15)
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  const yesterday = new Date(Date.UTC(ty, tm - 1, td - 1)).toISOString().slice(0, 10);   // calendar arithmetic, DST-independent
  { const y = wallOn(yesterday);
    if (y.ok && now.getTime() >= y.utcMs && now.getTime() < y.utcMs + dur) return { dueAtUtc: new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString(), resolution: y.resolution, offsetMinutes: y.offsetMinutes, localDay: yesterday, reason: 'inside_window' }; }
  if (now.getTime() >= t.utcMs && now.getTime() < t.utcMs + dur) return { dueAtUtc: new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString(), resolution: t.resolution, offsetMinutes: t.offsetMinutes, localDay: today, reason: 'inside_window' };
  const day = now.getTime() < t.utcMs ? today : localDate(new Date(t.utcMs + 26 * 3_600_000), tz);   // next local day (26 h clears any DST shift)
  const n = day === today ? t : wallOn(day); if (!n.ok) return null;
  return { dueAtUtc: n.iso, resolution: n.resolution, offsetMinutes: n.offsetMinutes, localDay: day, reason: 'next_window' };
}

/** Owner posting slots (O7 follow-up): pick this release's slot INSIDE the caller's transaction, under a per-account advisory lock (concurrent releases on
 *  one account serialise). A new revision of the same logical effect keeps its slot while it is still ahead (or opened < 30 min ago). */
export async function allocateOwnerSlot(c: Client, a: { brandId: string; accountId: string; logicalEffectKey: string; now: Date; tz: string; slots: string[]; minGapMinutes: number }) {
  await c.query(`SELECT pg_advisory_xact_lock(hashtext('oge:release-slot:' || $1::text))`, [a.accountId]);
  const rows = (await c.query(`SELECT logical_effect_key AS k, (canonical::jsonb->>'dueAtUtc')::timestamptz AS due FROM oge.publication_manifests WHERE brand_id=$1 AND canonical::jsonb->>'accountId'=$2 AND (canonical::jsonb->>'dueAtUtc')::timestamptz > $3::timestamptz - interval '1 day'`, [a.brandId, a.accountId, a.now])).rows as { k: string; due: Date }[];
  const own = rows.filter(r => r.k === a.logicalEffectKey && r.due.getTime() >= a.now.getTime() - 30 * 60_000).sort((x, y) => y.due.getTime() - x.due.getTime())[0];
  if (own) return { dueAtUtc: own.due.toISOString(), reason: 'kept_slot_of_previous_revision' } as { dueAtUtc: string; reason: string; slot?: string; localDay?: string };
  return nextFreeSlot(a.now, a.tz, a.slots, rows.filter(r => r.k !== a.logicalEffectKey).map(r => r.due), { minGapMinutes: a.minGapMinutes });
}

export function productionHandlers(d: ProductionDeps): { handlers: Record<string, Handler>; schedules: Schedule[] } {
  const clock = d.clock ?? (() => new Date());
  const routeId = d.routeId ?? 'higgsfield-image';
  const editor = d.editor ?? pipelineEditor;
  const wrap = (h: Handler): Handler => { const w: Handler = async ctx => { try { return await h(ctx); } catch (e) { return { ok: false, retryable: true, error: `unexpected: ${String((e as Error).message).slice(0, 200)}`, retryAfterMs: 5000 }; } }; w.brandOnly = true; return w; };
  const briefOf = async (pool: Pool, S: S, id: string) => withScope(pool, S, async c => (await c.query(`SELECT b.id, b.status, b.product_id, b.hypothesis, b.geo_markets, b.platforms, b.hook_strategy, p.title, p.category, p.revision FROM oge.creative_briefs b JOIN oge.products p ON p.id=b.product_id WHERE b.id=$1`, [id])).rows[0]);

  // ---------------------------------------------------------------- prompt_compile
  const prompt_compile = wrap(async ({ pool, lease }) => {
    const S = { tenantId: lease.tenantId, brandId: lease.brandId! }; const briefId = (lease.payload as { briefId?: string })?.briefId;
    if (!briefId) return { ok: false, retryable: false, error: 'payload needs briefId' };
    const b = await briefOf(pool, S, briefId); if (!b) return { ok: false, retryable: false, error: 'brief not visible for this brand' };
    if (!['approved', 'produced'].includes(b.status)) return { ok: false, retryable: false, error: `brief status ${b.status}: production starts only from an approved brief` };
    const prior = await withScope(pool, S, c => ledger(c, briefId, 'prompt_compiled')); if (prior.length) { await next(pool, S, 'generation_plan', briefId, '1', { briefId, attempt: 1 }); return { ok: true, result: { resumed: true, ...prior.at(-1)!.detail } }; }
    const ctx = await withScope(pool, S, async c => ({
      claims: (await c.query(`SELECT claim FROM oge.product_claims WHERE product_id=$1 AND allowed_for_marketing AND (valid_until IS NULL OR valid_until > now()) LIMIT 3`, [b.product_id])).rows.map(r => r.claim as string),
      shots: (await c.query(`SELECT detail->'draft'->'shots' AS shots FROM oge.audit_events WHERE action='creative.draft' AND object_id=$1 ORDER BY id DESC LIMIT 1`, [briefId])).rows[0]?.shots as { description: string }[] | undefined,
      slug: (await c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [S.brandId])).rows[0].slug as string }));
    const spec: SceneSpec = { schema: 'oge.scene.v1', task: 'image', intent: { objective: String(b.hypothesis).slice(0, 240) }, productCategory: b.category ?? 'general',
      subject: { kind: 'product', description: b.title }, product: { productId: b.product_id, revision: b.revision, mustPreserve: [b.title, ...ctx.claims] },
      ...(ctx.shots?.length && { beats: ctx.shots.slice(0, 3).map(s => ({ text: s.description })) }), scene: { location: 'as described by the brief hook', atmosphere: String(b.hook_strategy).slice(0, 120) }, output: { aspect: '9:16' } };
    let verified = true; let compiled;
    try { compiled = compile(spec, routeId); } catch (e) {
      const msg = String((e as Error).message);
      if (/capability not verified/.test(msg) && d.allowUnverifiedRoutes) { compiled = compile(spec, routeId, { dryRun: true }); verified = false; }
      else if (/capability not verified/.test(msg)) return { ok: false, retryable: false, error: `route_unverified:${routeId} — production compile held (no SANDBOX_VERIFIED route); operator must verify a route or opt in to dry-run` };
      else return { ok: false, retryable: false, error: `invalid scene spec: ${msg.slice(0, 200)}` };
    }
    // createVersion bumps the version on every call: look up an identical spec first so a retry never duplicates
    const family = `${ctx.slug}-brief`.slice(0, 80);
    const T = { tenantId: S.tenantId };
    const have = await withScope(pool, T, async c => (await c.query(`SELECT id, version FROM oge.prompt_versions WHERE family=$1 AND scene_spec=$2::jsonb LIMIT 1`, [family, JSON.stringify(spec)])).rows[0]);
    const v = have ?? await createVersion(pool, T, { family, spec, routeId, sourceKind: 'original', rightsNote: 'original scene spec derived from the approved brief and verified product facts' });
    const detail = { versionId: v.id, version: v.version, routeId, verified, prompt: compiled.prompt, promptSha256: sha256(compiled.prompt), warnings: compiled.warnings };
    await withScope(pool, S, c => record(c, S, briefId, 'prompt_compiled', detail));
    await next(pool, S, 'generation_plan', briefId, '1', { briefId, attempt: 1 });
    const { prompt: _p, ...pub } = detail; return { ok: true, result: pub };
  });

  // ---------------------------------------------------------------- generation_plan
  const generation_plan = wrap(async ({ pool, lease }) => {
    const S = { tenantId: lease.tenantId, brandId: lease.brandId! }; const p = lease.payload as { briefId?: string; attempt?: number }; const attempt = p?.attempt ?? 1;
    if (!p?.briefId) return { ok: false, retryable: false, error: 'payload needs briefId' };
    const pc = (await withScope(pool, S, c => ledger(c, p.briefId!, 'prompt_compiled'))).at(-1)?.detail; if (!pc) return { ok: false, retryable: false, error: 'no compiled prompt for this brief (run prompt_compile first)' };
    if (!pc.verified && !d.allowUnverifiedRoutes) return { ok: false, retryable: false, error: 'route_unverified: compiled prompt is dry-run only' };
    const ad = d.genAdapter?.(); if (!ad) return { ok: false, retryable: true, defer: true, error: 'no generation adapter configured', retryAfterMs: 3_600_000 };
    const leaf = await d.genLeaf(S.brandId); if (!leaf) return { ok: false, retryable: true, defer: true, error: 'no generation budget account for brand', retryAfterMs: 3_600_000 };
    const seed = parseInt(sha256(`${p.briefId}:${attempt}`).slice(0, 7), 16);
    const r = await planGeneration(pool, S, { adapter: ad, requirement: { kind: 'image', aspectRatio: '9:16', referenceImages: 0, needsSeed: true, maxCostMinor: d.maxGenCostMinor ?? 100 },
      request: { kind: 'image', prompt: `${pc.prompt} [attempt ${attempt}]`, aspectRatio: '9:16', seed }, leafAccountId: leaf, promptVersionId: pc.versionId, briefId: p.briefId });
    if (r.status === 'NO_ROUTE' || r.status === 'INVALID' || r.status === 'NO_BRIEF') return { ok: false, retryable: false, error: `generation ${r.status}: ${JSON.stringify(r.rationale).slice(0, 200)} → human review` };
    await withScope(pool, S, c => record(c, S, p.briefId!, 'generation_planned', { attempt, jobId: 'jobId' in r ? r.jobId : null, status: r.status, model: 'model' in r ? r.model : null, budget: 'budget' in r ? r.budget : null }));
    return { ok: true, result: { status: r.status, jobId: 'jobId' in r ? r.jobId : null } };      // generation_tick submits/polls (WAIT_BUDGET stays visible: raise the budget)
  });

  // ---------------------------------------------------------------- edit_assemble
  const edit_assemble = wrap(async ({ pool, lease }) => {
    const S = { tenantId: lease.tenantId, brandId: lease.brandId! }; const p = lease.payload as { briefId?: string; attempt?: number; ownedAssetSha256?: string[] };
    if (!p?.briefId) return { ok: false, retryable: false, error: 'payload needs briefId' }; const attempt = p.attempt ?? 1;
    const done = (await withScope(pool, S, c => ledger(c, p.briefId!, 'edit_assembled'))).find(x => x.detail.attempt === attempt); if (done) return { ok: true, result: { resumed: true, ...done.detail } };
    try { d.storageGuard?.(200 * 1024 * 1024); } catch (e) { return { ok: false, retryable: true, defer: true, error: `storage reserve: ${String((e as Error).message).slice(0, 120)}`, retryAfterMs: 5 * 60_000 }; }
    let genJobId: string | null = null;
    const src = await withScope(pool, S, async c => {
      const gen = (await c.query(`SELECT id, outputs FROM oge.generation_jobs WHERE creative_brief_id=$1 AND status='SUCCEEDED' ORDER BY finished_at DESC, id LIMIT 1`, [p.briefId])).rows[0];   // newest generation = the one a regenerate decision asked for
      genJobId = gen?.id ?? null;
      const shas = [...new Set([...((gen?.outputs ?? []) as { sha256: string }[]).map(o => o.sha256), ...(p.ownedAssetSha256 ?? [])])];
      return (await c.query(`SELECT sha256, mime, origin, synthetic FROM oge.media_assets WHERE sha256 = ANY($1::text[])`, [shas])).rows as { sha256: string; mime: string; origin: string; synthetic: boolean }[];
    });
    if (!src.length) return { ok: false, retryable: true, defer: true, error: 'no generated/owned source assets yet', retryAfterMs: 60_000 };
    // production: Storage Guardian run dir (SSD work root, reserve-checked, owner-marked); tests may pin a work root
    let dir: string; try { dir = d.workRoot ? fs.mkdtempSync(path.join(d.workRoot, 'oge-edit-')) : createRunDir('edit', 200 * 1024 * 1024); } catch (e) { return { ok: false, retryable: true, defer: true, error: `storage reserve: ${String((e as Error).message).slice(0, 120)}`, retryAfterMs: 5 * 60_000 }; }
    try {
      const files = src.map((a, i) => { const f = path.join(dir, `src${i}${a.mime.includes('png') ? '.png' : '.mp4'}`); fs.writeFileSync(f, readVerified(S.tenantId, S.brandId, a.sha256, d.casRoot)); return f; });
      const out = path.join(dir, 'out.mp4'); const style = REPAIR_STYLES[(attempt - 1) % REPAIR_STYLES.length]!;
      const slug = (await withScope(pool, S, c => c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [S.brandId]))).rows[0].slug as string;
      // AI result shots (draft effect shots) → every shot cut from an AI source carries the burned-in Dramatisation plate. Generation
      // outputs carry no draft-shot index, so this labels a SUPERSET of the result shots (never fewer).
      const draft = (await withScope(pool, S, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='creative.draft' AND object_id=$1 ORDER BY id DESC LIMIT 1`, [p.briefId]))).rows[0]?.detail?.draft as Draft | undefined;
      const { labelRequired, aiSourceShas } = labelSourcesFor(draft, src);
      const r = await editor({ sources: files, outFile: out, style, platform: 'instagram', targetDurationS: 8, headline: slug, seed: parseInt(sha256(`${p.briefId}:${attempt}`).slice(0, 6), 16), ...(aiSourceShas.length && { aiSourceShas }) });
      const bytes = fs.readFileSync(out); const stored = put(S.tenantId, S.brandId, bytes, d.casRoot);
      const synthetic = src.some(a => a.synthetic || a.origin === 'ai_generated');                 // an edit of AI material is still synthetic → disclosure
      // H4 / 0037: the edited asset and its lineage edges are ONE transaction (preflight requires the edges to reach proven leaves)
      await withScope(pool, S, async c => {
        await c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,$4,'video/mp4',$5,'edited',$6) ON CONFLICT (tenant_id, brand_id, sha256) DO NOTHING`,
          [S.tenantId, S.brandId, stored.sha256, stored.byteSize, keyFor(S.tenantId, S.brandId, stored.sha256), synthetic]);
        for (const a of src) if (a.sha256 !== stored.sha256) await c.query(`INSERT INTO oge.asset_lineage(tenant_id, brand_id, derived_sha256, source_sha256) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [S.tenantId, S.brandId, stored.sha256, a.sha256]);
      });
      const detail = { attempt, style, genJobId, assetSha256: stored.sha256, bytes: stored.byteSize, synthetic, sources: src.map(a => a.sha256), labelRequired, aiSourceShas, label: r.label ?? null, qc: { pass: r.pass, failed: r.failed, durationS: r.durationS, report: r.report ?? null }, attestation: 'NONE (measured QC only; independent evidence comes from the evidence signer)' };
      let decision = 'pass'; const follow: string[] = [];
      if (r.pass) await next(pool, S, 'qa_independent', p.briefId!, stored.sha256, { briefId: p.briefId, assetSha256: stored.sha256 });
      else {
        const regens = (await withScope(pool, S, c => ledger(c, p.briefId!, 'generation_planned'))).length;
        if (attempt <= (d.maxRepairs ?? 1)) { decision = 'repair'; await next(pool, S, 'edit_assemble', p.briefId!, `a${attempt + 1}`, { briefId: p.briefId, attempt: attempt + 1 }); follow.push(`edit_assemble a${attempt + 1}`); }
        else if (regens <= (d.maxRegenerations ?? 1)) { decision = 'regenerate'; await next(pool, S, 'generation_plan', p.briefId!, `r${regens + 1}`, { briefId: p.briefId, attempt: regens + 1 }); follow.push(`generation_plan r${regens + 1}`); }
        else { decision = 'human_review'; await humanTask(pool, S.tenantId, S.brandId, { type: 'qc_failed_review', subject: p.briefId!, epoch: regens, detail: { briefId: p.briefId, failed: r.failed, attempts: attempt } }); follow.push('human_task'); }
      }
      await withScope(pool, S, async c => { await record(c, S, p.briefId!, 'edit_assembled', { ...detail, decision, follow }); });
      return { ok: true, result: { assetSha256: stored.sha256, qcPass: r.pass, decision } };
    } finally { if (d.workRoot) fs.rmSync(dir, { recursive: true, force: true }); else cleanupRun(dir); }
  });

  // ---------------------------------------------------------------- qa_independent (REQUEST only)
  const qa_independent = wrap(async ({ pool, lease }) => {
    const S = { tenantId: lease.tenantId, brandId: lease.brandId! }; const p = lease.payload as { briefId?: string; assetSha256?: string };
    if (!p?.briefId || !p.assetSha256) return { ok: false, retryable: false, error: 'payload needs briefId + assetSha256' };
    const ed = (await withScope(pool, S, c => ledger(c, p.briefId!, 'edit_assembled'))).find(x => x.detail.assetSha256 === p.assetSha256);
    if (!ed || !ed.detail.qc?.pass) return { ok: false, retryable: false, error: 'asset has no passing measured QC: independent evaluation is not requested for failed edits' };
    const t = await humanTask(pool, S.tenantId, S.brandId, { kind: 'qa_review_request', type: 'qa_review', subject: p.assetSha256, detail: { briefId: p.briefId, assetSha256: p.assetSha256, evidenceKinds: ['quality_independent', 'quality_technical', 'rights'], measuredQc: ed.detail.qc, synthetic: ed.detail.synthetic } });
    if (t.created) await withScope(pool, S, c => record(c, S, p.briefId!, 'qa_requested', { assetSha256: p.assetSha256, requestJob: t.jobId }));
    return { ok: true, result: { requested: true, requestJob: t.jobId, selfAttested: false } };
  });

  // ---------------------------------------------------------------- release_prepare
  const release_prepare = wrap(async ({ pool, lease }) => {
    const S = { tenantId: lease.tenantId, brandId: lease.brandId! }; const p = lease.payload as { briefId?: string; assetSha256?: string; accountId?: string; phase?: 'request' | 'schedule' };
    if (!p?.briefId || !p.assetSha256 || !p.accountId) return { ok: false, retryable: false, error: 'payload needs briefId, assetSha256, accountId' };
    const now = clock(); const phase = p.phase ?? 'request';
    const key = sha256(`release:${p.briefId}:${p.assetSha256}:${p.accountId}`);
    // latest revision of this logical release (a RECONNECT bumps the permission epoch → a new revision is prepared, see below)
    const existing = await withScope(pool, S, async c => (await c.query(`SELECT m.id AS mid, m.digest, m.revision AS rev, (m.canonical::jsonb->>'permissionEpoch')::int AS epoch, p.id AS pid, p.state FROM oge.publication_manifests m JOIN oge.publications p ON p.manifest_id=m.id WHERE m.logical_effect_key=$1 ORDER BY m.revision DESC LIMIT 1`, [key])).rows[0]);
    if (phase === 'schedule') {
      if (!existing) return { ok: false, retryable: false, error: 'no manifest to schedule (request phase never ran)' };
      const ap = await withScope(pool, S, async c => (await c.query(`SELECT id FROM oge.approvals WHERE manifest_id=$1 AND manifest_digest=$2 AND expires_at > $3 ORDER BY created_at DESC LIMIT 1`, [existing.mid, existing.digest, now])).rows[0]);
      if (!ap) return { ok: false, retryable: true, defer: true, error: 'approval not present yet', retryAfterMs: 60_000 };
      const m = parse(await withScope(pool, S, c => c.query(`SELECT canonical FROM oge.publication_manifests WHERE id=$1`, [existing.mid])).then(r => r.rows[0].canonical));
      await withScope(pool, S, c => c.query(`UPDATE oge.publications SET state='LOCAL_SCHEDULED' WHERE id=$1 AND state IN ('QA_READY','DRAFT')`, [existing.pid]));
      const e = await enqueue(pool, S, { kind: 'publish', operation: 'publish_short_video', logicalId: m.logicalEffectKey, revision: 1, payload: { publicationId: existing.pid, manifestId: existing.mid, approvalId: ap.id }, autonomyClass: 'A2', runAfter: new Date(Date.parse(m.dueAtUtc)), maxAttempts: 8 });
      await withScope(pool, S, c => record(c, S, p.briefId!, 'release_scheduled', { publicationId: existing.pid, manifestId: existing.mid, approvalId: ap.id, dueAtUtc: m.dueAtUtc, timezone: m.timezone, publishJob: e.job.id }));
      return { ok: true, result: { scheduled: true, publishJob: e.job.id, dueAtUtc: m.dueAtUtc, created: e.created } };
    }
    let nextRev = 1;
    if (existing) {
      const curEpoch = (await withScope(pool, S, c => c.query(`SELECT permission_epoch FROM oge.account_registry WHERE id=$1`, [p.accountId]))).rows[0]?.permission_epoch;
      const preDispatch = ['DRAFT', 'QA_READY', 'LOCAL_SCHEDULED'].includes(existing.state);
      // same epoch, or already dispatched (never re-release an effect that may exist remotely) → resume
      if (existing.epoch === curEpoch || !preDispatch) return { ok: true, result: { resumed: true, manifestId: existing.mid, publicationId: existing.pid } };
      nextRev = Number(existing.rev) + 1;   // stale approval epoch after RECONNECT: new revision of the SAME logical effect (outbox still allows one effect)
    }
    // ---- request phase: every precondition re-checked from the DB (never from the payload)
    const g = await withScope(pool, S, async c => {
      const ed = (await ledger(c, p.briefId!, 'edit_assembled')).find(x => x.detail.assetSha256 === p.assetSha256);
      const ev = await attestedEvidence(c, S.tenantId, S.brandId, p.assetSha256!, now);
      const brief = (await c.query(`SELECT id, status, product_id, platforms, geo_markets, hook_strategy FROM oge.creative_briefs WHERE id=$1`, [p.briefId])).rows[0];
      const acct = (await c.query(`SELECT id, platform, provider_subject_id, status, permission_epoch FROM oge.account_registry WHERE id=$1`, [p.accountId])).rows[0];
      const cap = acct ? (await c.query(`SELECT id, revision, provider, markets FROM oge.capability_registry WHERE account_id=$1 AND operation='publish_short_video' ORDER BY revision DESC LIMIT 1`, [p.accountId])).rows[0] : null;
      const scope = acct ? (await c.query(`SELECT id, permission_epoch, policy_version FROM oge.permission_scopes WHERE account_id=$1 AND operation='publish_short_video' AND revoked_at IS NULL AND expires_at > $2 ORDER BY created_at DESC LIMIT 1`, [p.accountId, now])).rows[0] : null;
      const product = brief ? (await c.query(`SELECT id, revision FROM oge.products WHERE id=$1`, [brief.product_id])).rows[0] : null;
      const asset = (await c.query(`SELECT synthetic FROM oge.media_assets WHERE sha256=$1`, [p.assetSha256])).rows[0];
      const brand = (await c.query(`SELECT timezone FROM oge.brands WHERE id=$1`, [S.brandId])).rows[0];
      const caption = (await c.query(`SELECT detail->'draft'->>'caption' AS cap FROM oge.audit_events WHERE action='creative.draft' AND object_id=$1 ORDER BY id DESC LIMIT 1`, [p.briefId])).rows[0]?.cap as string | undefined;
      const win = (await c.query(`SELECT detail FROM oge.audit_events WHERE action='plan.window' AND brand_id=$1 ORDER BY id DESC LIMIT 1`, [S.brandId])).rows[0]?.detail as { windows?: Record<string, PostingWindow> } | undefined;
      const exp = (await c.query(`SELECT id FROM oge.experiments WHERE brand_id=$1 AND status='running' AND variable='posting_window' ORDER BY created_at LIMIT 1`, [S.brandId])).rows[0];
      const slots = ownerCadenceOf(parseOwnerOverrides((await c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.owner_overrides' ORDER BY at DESC, id DESC LIMIT 1`)).rows[0]?.detail ?? null));
      return { ed, ev, brief, acct, cap, scope, product, asset, brand, caption, win, exp, slots: slots?.slots ? { slots: slots.slots, minGapMinutes: slots.minGapMinutes ?? 210, source: slots.source } : null };
    });
    const why = !g.ed?.detail.qc?.pass ? 'qc_not_passed' : !g.ev.independent ? 'no_attested_independent_qa' : !g.ev.technical ? 'no_attested_technical_qa' : !g.ev.rights ? 'no_attested_rights'
      : !['approved', 'produced'].includes(g.brief?.status ?? '') ? 'brief_not_approved' : !g.acct || g.acct.status !== 'ACTIVE' ? 'account_not_active' : !g.cap ? 'no_capability' : !g.scope ? 'no_permission_scope' : !g.asset ? 'asset_not_registered' : null;
    if (why) return { ok: false, retryable: false, error: `release preconditions not met: ${why}` };
    const market = (g.brief.geo_markets as string[]).find(x => (g.cap.markets as string[]).includes(x)); if (!market) return { ok: false, retryable: false, error: 'release preconditions not met: no market covered by the capability' };
    if (!(g.brief.platforms as string[]).includes(g.acct.platform)) return { ok: false, retryable: false, error: 'release preconditions not met: platform not in brief' };
    let window: PostingWindow = g.win?.windows?.[market] ?? d.defaultWindow ?? { hh: 18, mm: 30, durationMin: 180 }; let arm: string | null = null; const unitKey = `${p.briefId}:${g.acct.platform}`;
    // owner slots replace the window (and the posting_window experiment: no arm is assigned while the owner's slots apply)
    if (g.exp && !g.slots) { arm = await assign(pool, S, g.exp.id, unitKey, { platform: g.acct.platform, account: g.acct.id }).catch(() => null); const w = arm ? parseWindow(arm) : null; if (w) window = w; }
    const windowDue = g.slots ? null : dueFor(now, g.brand.timezone, window); if (!g.slots && !windowDue) return { ok: false, retryable: false, error: 'release preconditions not met: posting window not resolvable in brand timezone' };
    const mk = (dueAtUtc: string): Manifest => ({ schema: 'oge.publication.v1', logicalEffectKey: key, tenantId: S.tenantId, brandId: S.brandId, marketId: market, platform: g.acct.platform, provider: g.cap.provider, operation: 'publish_short_video',
      capabilityId: g.cap.id, capabilityRevision: g.cap.revision, accountId: g.acct.id, accountExternalId: g.acct.provider_subject_id, assetSha256: p.assetSha256!, caption: g.caption ?? String(g.brief.hook_strategy), captionSha256: sha256(g.caption ?? String(g.brief.hook_strategy)),
      productId: g.product.id, productRevision: g.product.revision, qaEvidenceIds: [g.ev.independent!, g.ev.technical!], rightsEvidenceIds: [g.ev.rights!],
      disclosures: { own_brand: true, paid_partnership: false, synthetic: !!g.asset.synthetic },          // taken from the ASSET row, never assumed
      visibility: 'public', dueAtUtc, timezone: g.brand.timezone, permissionEpoch: g.acct.permission_epoch, policyVersion: g.scope.policy_version, revision: nextRev });
    const ids = await withScope(pool, S, async c => {
      // owner slots: chosen per ACCOUNT inside this transaction under an account lock, so two concurrent releases cannot take the same slot.
      // A new revision of the same logical effect keeps the slot it already had (if still ahead).
      let due: { dueAtUtc: string; reason: string; slot?: string; localDay?: string } | null = windowDue;
      if (g.slots) {
        const pick = await allocateOwnerSlot(c, { brandId: S.brandId, accountId: g.acct.id, logicalEffectKey: key, now, tz: g.brand.timezone, slots: g.slots.slots, minGapMinutes: g.slots.minGapMinutes });
        if (!pick) return null;
        due = pick;
      }
      // ADR-029: never plan a due time the warm-up gate would hold (preflight DENIES `stale_plan` after 6 h, so a HOLD cannot simply wait). Owner slots are already allocated above.
      if (!g.slots) { const w = await warmupAdjustDue(c, { accountId: g.acct.id, logicalEffectKey: key, now, desired: new Date(due!.dueAtUtc), explicitWindow: !!(g.win?.windows?.[market] || d.defaultWindow || g.exp) }); if (w.shifted) due = { ...due!, dueAtUtc: w.due.toISOString() }; }   // keeps the planner's own `reason`
      const m = mk(due!.dueAtUtc); const { canonical, digest } = canonicalize(m);
      const mid = (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,$6,$4,$5) ON CONFLICT DO NOTHING RETURNING id`, [S.tenantId, S.brandId, key, canonical, digest, nextRev])).rows[0]?.id
        ?? (await c.query(`SELECT id FROM oge.publication_manifests WHERE logical_effect_key=$1 AND revision=$2`, [key, nextRev])).rows[0].id;
      const pid = (await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, creative_brief_id) VALUES ($1,$2,$3,'QA_READY',$4) ON CONFLICT (tenant_id, manifest_id) DO NOTHING RETURNING id`, [S.tenantId, S.brandId, mid, p.briefId])).rows[0]?.id
        ?? (await c.query(`SELECT id FROM oge.publications WHERE manifest_id=$1`, [mid])).rows[0].id;
      return { mid: mid as string, pid: pid as string, digest, due: due! };
    });
    if (!ids) return { ok: false, retryable: true, error: 'no free owner posting slot in the next 14 days for this account', retryAfterMs: 3_600_000 };
    const { digest, due } = ids;
    if (g.exp && arm) await linkPublication(pool, S, g.exp.id, unitKey, ids.pid);
    await humanTask(pool, S.tenantId, S.brandId, { kind: 'release_approval_request', type: 'release_approval', subject: ids.mid, detail: { manifestId: ids.mid, digest, publicationId: ids.pid, accountId: g.acct.id, platform: g.acct.platform, dueAtUtc: due.dueAtUtc, timezone: g.brand.timezone, window: g.slots ? `slot:${due.slot ?? 'kept'}` : arm ?? windowArm(window) } });
    await withScope(pool, S, c => record(c, S, p.briefId!, 'release_requested', { manifestId: ids.mid, publicationId: ids.pid, accountId: g.acct.id, dueAtUtc: due.dueAtUtc, timezone: g.brand.timezone, due, window: g.slots ? `slot:${due.slot ?? 'kept'}` : arm ?? windowArm(window), slotsSource: g.slots?.source ?? null, experimentId: g.slots ? null : g.exp?.id ?? null }));
    return { ok: true, result: { phase: 'approval_requested', manifestId: ids.mid, publicationId: ids.pid, dueAtUtc: due.dueAtUtc, dueReason: due.reason } };
  });
  const parse = (canonical: string): Manifest => JSON.parse(canonical) as Manifest;

  // ---------------------------------------------------------------- brief_decide (autonomy through the Guardian socket only)
  const brief_decide = wrap(async ({ pool, lease }) => {
    const S = { tenantId: lease.tenantId, brandId: lease.brandId! }; const briefId = (lease.payload as { briefId?: string })?.briefId;
    if (!briefId || !d.guardian) return { ok: false, retryable: true, defer: true, error: 'guardian signer not available', retryAfterMs: 10 * 60_000 };
    const { autoApproveBrief } = await import('../../guardian/policies/brief-autonomy.js');
    let dec; try { dec = await autoApproveBrief(d.guardian, S, briefId); } catch (e) { return { ok: false, retryable: true, defer: true, error: `guardian unavailable: ${String((e as Error).message).slice(0, 100)}`, retryAfterMs: 5 * 60_000 }; }
    await withScope(pool, S, c => record(c, S, briefId, 'brief_decision', { approved: !!(dec as { approved?: boolean }).approved, reasons: (dec as { reasons?: unknown }).reasons ?? null }));
    return { ok: true, result: { approved: !!(dec as { approved?: boolean }).approved } };
  });

  // ---------------------------------------------------------------- production_tick (tenant): derives what is missing from DB state
  const production_tick: Handler = async ({ pool, lease }) => {
    const T = { tenantId: lease.tenantId }; const now = clock(); const out = { prompt_compile: 0, generation_plan: 0, edit_assemble: 0, qa_independent: 0, release_request: 0, release_schedule: 0, examined: 0, settled: 0 };
    if (d.guardian) {   // draft briefs from the autonomous drafter: ask the Guardian once (it applies scope/calibration/risk rules; no approval = the operator decides)
      const drafts = (await withScope(pool, T, c => c.query(`SELECT b.id, b.brand_id FROM oge.creative_briefs b JOIN oge.brands br ON br.id=b.brand_id WHERE b.status='draft' AND b.created_by='llm:brief_draft' AND br.status='ACTIVE' AND NOT br.is_reference
          AND NOT EXISTS (SELECT 1 FROM oge.audit_events a WHERE a.action='production.brief_decision' AND a.object_id=b.id::text) AND b.created_at > now() - interval '7 days' ORDER BY b.created_at LIMIT 50`))).rows;
      for (const b of drafts) await next(pool, { tenantId: lease.tenantId, brandId: b.brand_id }, 'brief_decide', b.id, '1', { briefId: b.id }, { maxAttempts: 4 });
    }
    // G9: bounded work per tick. The work list is `oge.production_cursor` (0033): only briefs that still have a pending next stage, at most
    // `perBrand` per brand (never-examined first, then least recently examined = fair cursor), interleaved round-robin across brands and capped at `max`.
    // Cost per tick is O(brands × perBrand), independent of how many briefs exist.
    const perBrand = d.tick?.perBrand ?? 12; const maxPerTick = d.tick?.max ?? 48; const windowStart = new Date(now.getTime() - 30 * 86_400_000);
    await withScope(pool, T, c => c.query(`UPDATE oge.production_cursor SET settled=true, settled_reason='expired' WHERE NOT settled AND created_at < $1`, [windowStart]));
    const picked = (await withScope(pool, T, c => c.query(`SELECT x.id, x.brand_id, x.platforms, x.examined_at FROM oge.brands br CROSS JOIN LATERAL (
          SELECT c.brief_id AS id, c.brand_id, b.platforms, c.examined_at, c.created_at FROM oge.production_cursor c JOIN oge.creative_briefs b ON b.id=c.brief_id AND b.tenant_id=c.tenant_id
           WHERE c.brand_id=br.id AND NOT c.settled AND b.status IN ('approved','produced') ORDER BY c.examined_at NULLS FIRST, c.created_at, c.brief_id LIMIT $1) x
        WHERE br.status='ACTIVE' AND NOT br.is_reference`, [perBrand]))).rows as Array<{ id: string; brand_id: string; platforms: string[]; examined_at: Date | null }>;
    const byBrand = new Map<string, typeof picked>(); for (const r of picked) (byBrand.get(r.brand_id) ?? byBrand.set(r.brand_id, []).get(r.brand_id)!).push(r);
    const lanes = [...byBrand.values()].sort((x, y) => (x[0]!.examined_at?.getTime() ?? -1) - (y[0]!.examined_at?.getTime() ?? -1));   // least recently served brand first
    const briefs: typeof picked = []; for (let i = 0; briefs.length < maxPerTick && lanes.some(l => i < l.length); i++) for (const l of lanes) if (i < l.length && briefs.length < maxPerTick) briefs.push(l[i]!);
    const settledIds: string[] = [];
    const examine = async (b: (typeof picked)[number]): Promise<boolean> => {
      const S = { tenantId: lease.tenantId, brandId: b.brand_id as string };
      const st = await withScope(pool, S, async c => ({
        pc: (await ledger(c, b.id, 'prompt_compiled')).length, gp: (await ledger(c, b.id, 'generation_planned')).length, ea: await ledger(c, b.id, 'edit_assembled'), rr: await ledger(c, b.id, 'release_requested'),
        gen: (await c.query(`SELECT id FROM oge.generation_jobs WHERE creative_brief_id=$1 AND status='SUCCEEDED' ORDER BY finished_at DESC, id LIMIT 1`, [b.id])).rows[0]?.id as string | undefined,
        genOpen: (await c.query(`SELECT count(*)::int n FROM oge.generation_jobs WHERE creative_brief_id=$1 AND status NOT IN ('SUCCEEDED','FAILED','REJECTED','CANCELLED')`, [b.id])).rows[0].n as number,
        sched: (await ledger(c, b.id, 'release_scheduled')).length }));
      if (!st.pc) { if ((await next(pool, S, 'prompt_compile', b.id, '1', { briefId: b.id })).created) out.prompt_compile++; return false; }
      if (!st.gp) { if ((await next(pool, S, 'generation_plan', b.id, '1', { briefId: b.id, attempt: 1 })).created) out.generation_plan++; return false; }
      // a succeeded generation nobody has edited yet (first run, or the output of a `regenerate` decision) → next edit attempt
      if (st.gen && !st.genOpen && !st.ea.some(e => e.detail.genJobId === st.gen)) { if ((await next(pool, S, 'edit_assemble', b.id, `g${st.gen}`, { briefId: b.id, attempt: st.ea.length + 1 }, { maxAttempts: 6 })).created) out.edit_assemble++; }
      if (!st.ea.length) return false;
      for (const e of st.ea.filter(x => x.detail.qc?.pass)) {
        const sha = e.detail.assetSha256 as string;
        if ((await next(pool, S, 'qa_independent', b.id, sha, { briefId: b.id, assetSha256: sha })).created) out.qa_independent++;
        const ev = await withScope(pool, S, c => attestedEvidence(c, S.tenantId, S.brandId, sha, now));
        if (!(ev.independent && ev.technical && ev.rights)) continue;
        const accts = (await withScope(pool, S, c => c.query(`SELECT id FROM oge.account_registry WHERE brand_id=$1 AND status='ACTIVE' AND platform = ANY($2::text[]) ORDER BY platform, id`, [S.brandId, b.platforms]))).rows;
        for (const a of accts) if ((await next(pool, S, 'release_prepare', b.id, `${sha}:${a.id}`, { briefId: b.id, assetSha256: sha, accountId: a.id }, { maxAttempts: 4 })).created) out.release_request++;
        // approval present → schedule (revision 2 of the same logical release; a separate job, so approval latency never burns attempts)
        const pend = (await withScope(pool, S, c => c.query(`SELECT m.canonical::jsonb->>'accountId' AS acct FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id
            WHERE p.creative_brief_id=$1 AND p.state='QA_READY' AND m.canonical::jsonb->>'assetSha256'=$2 AND EXISTS (SELECT 1 FROM oge.approvals a WHERE a.manifest_id=m.id AND a.manifest_digest=m.digest AND a.expires_at > $3)`, [b.id, sha, now]))).rows;
        for (const x of pend) if ((await next(pool, S, 'release_prepare', b.id, `${sha}:${x.acct}`, { briefId: b.id, assetSha256: sha, accountId: x.acct, phase: 'schedule' }, { rev: 2, maxAttempts: 4 })).created) out.release_schedule++;
      }
      // settled = every passing asset has a released publication (past QA_READY) on every active target account and nothing is still generating
      const passing = st.ea.filter(x => x.detail.qc?.pass); const targets = (await withScope(pool, S, c => c.query(`SELECT id FROM oge.account_registry WHERE brand_id=$1 AND status='ACTIVE' AND platform = ANY($2::text[])`, [S.brandId, b.platforms]))).rows as Array<{ id: string }>;
      if (!passing.length || !targets.length || st.genOpen) return false;
      const done = (await withScope(pool, S, c => c.query(`SELECT DISTINCT m.canonical::jsonb->>'assetSha256' AS sha, m.canonical::jsonb->>'accountId' AS acct FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id
          WHERE p.creative_brief_id=$1 AND p.state NOT IN ('DRAFT','QA_READY')`, [b.id]))).rows.map(r => `${r.sha}:${r.acct}`); const have = new Set(done);
      return passing.every(e => targets.every(a => have.has(`${e.detail.assetSha256 as string}:${a.id}`)));
    };
    for (const b of briefs) {
      const settled = await examine(b); if (settled) settledIds.push(b.id);
    }
    if (briefs.length) await withScope(pool, T, async c => {
      await c.query(`UPDATE oge.production_cursor SET examined_at=$2 WHERE brief_id = ANY($1::uuid[])`, [briefs.map(x => x.id), now]);
      if (settledIds.length) await c.query(`UPDATE oge.production_cursor SET settled=true, settled_reason='released' WHERE brief_id = ANY($1::uuid[]) AND NOT settled`, [settledIds]);
    });
    out.examined = briefs.length; out.settled = settledIds.length;
    return { ok: true, result: out };
  };
  production_tick.tenantOnly = true;

  return { handlers: { prompt_compile, generation_plan, edit_assemble, qa_independent, release_prepare, production_tick, ...(d.guardian && { brief_decide }) },
    schedules: [{ name: 'production-tick', everyMs: 60_000, kind: 'production_tick', operation: 'production.tick', autonomyClass: 'A1' }] };
}
