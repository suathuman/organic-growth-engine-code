/**
 * Provider-agnostic generation orchestration (pre-live §6): capability-based model routing, request validation, budget
 * reservation, durable submit, asynchronous tracking, cancellation, reconciliation of ambiguous submits, output ingestion into
 * the CAS by sha256, settlement with the provider-reported cost. Provider specifics live in a GenerationAdapter (Higgsfield
 * adapter: integrations/higgsfield). Nothing here claims output QUALITY — that is the job of independent QA on the stored bytes.
 */
import crypto from 'node:crypto';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import { put as casPut, DEFAULT_ROOT } from '../../infrastructure/storage/cas.js';
import { release, reserve, settle } from '../../guardian/budgets/ledger.js';

export interface ModelCapability {
  provider: string; model: string; kind: 'image' | 'video' | 'audio';
  aspectRatios: string[]; durationsS?: number[]; maxReferenceImages: number; supportsSeed: boolean; supportsEndFrame?: boolean;
  /** quality tier from OUR benchmarks (null until measured — routing then prefers cheaper models for exploration) */
  measuredQuality: number | null; costMinor: (r: GenerationRequest) => number; currency: string; status: 'available' | 'deprecated' | 'unknown';
}
export interface GenerationRequest { kind: 'image' | 'video' | 'audio'; prompt: string; negativePrompt?: string; aspectRatio: string; durationS?: number; referenceSha256?: string[]; endFrameSha256?: string; seed?: number; extra?: Record<string, string | number | boolean> }
export interface RouteRequirement { kind: GenerationRequest['kind']; aspectRatio: string; durationS?: number; referenceImages: number; needsSeed?: boolean; needsEndFrame?: boolean; maxCostMinor: number; minQuality?: number }

export type SubmitResult = { kind: 'accepted'; remoteId: string } | { kind: 'rejected'; code: string } | { kind: 'not_sent'; code: string; retryable: boolean; retryAfterMs?: number };
export interface RemoteStatus { state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'not_found'; outputs?: { url: string; mime: string }[]; costMinor?: number; error?: string }
export interface GenerationAdapter {
  readonly provider: string;
  capabilities(): Promise<ModelCapability[]>;
  /** Must throw on an ambiguous outcome (timeout/5xx after the request may have been accepted). */
  submit(model: string, r: GenerationRequest, refs: Record<string, Buffer>, clientRef: string): Promise<SubmitResult>;
  status(remoteId: string): Promise<RemoteStatus>;
  cancel(remoteId: string): Promise<'cancelled' | 'too_late' | 'not_found'>;
  /** Resolve an ambiguous submit: find a remote job created with this client reference (null = provably none). */
  findByClientRef(clientRef: string): Promise<{ remoteId: string } | null | 'unknown'>;
  download(url: string): Promise<Buffer>;
}

export function validateRequest(r: GenerationRequest, cap: ModelCapability): string[] {
  const e: string[] = [];
  if (r.kind !== cap.kind) e.push(`kind ${r.kind} ≠ model ${cap.kind}`);
  if (!r.prompt || r.prompt.length < 8) e.push('prompt too short'); if (r.prompt.length > 4000) e.push('prompt too long');
  if (!cap.aspectRatios.includes(r.aspectRatio)) e.push(`aspect ${r.aspectRatio} unsupported`);
  if (r.kind === 'video' && (r.durationS === undefined || !(cap.durationsS ?? []).includes(r.durationS))) e.push(`duration ${r.durationS} unsupported`);
  if ((r.referenceSha256?.length ?? 0) > cap.maxReferenceImages) e.push(`too many references (${r.referenceSha256?.length} > ${cap.maxReferenceImages})`);
  for (const s of [...(r.referenceSha256 ?? []), ...(r.endFrameSha256 ? [r.endFrameSha256] : [])]) if (!/^[0-9a-f]{64}$/.test(s)) e.push('reference must be a CAS sha256');
  if (r.endFrameSha256 && !cap.supportsEndFrame) e.push('end frame unsupported');
  if (r.seed !== undefined && (!cap.supportsSeed || !Number.isSafeInteger(r.seed) || r.seed < 0)) e.push('seed unsupported/invalid');
  if (cap.status !== 'available') e.push(`model ${cap.status}`);
  return e;
}

/** Deterministic routing: hard constraints first, then measured quality (desc), then cost (asc). Unmeasured models rank below
 *  measured ones that meet minQuality; with no measurements at all the cheapest satisfying model is chosen (exploration). */
export function routeModel(caps: ModelCapability[], req: RouteRequirement, probe: GenerationRequest): { model: ModelCapability | null; rationale: Record<string, unknown> } {
  const rejected: Record<string, string> = {};
  const ok = caps.filter(c => {
    const why = c.kind !== req.kind ? 'kind' : c.status !== 'available' ? c.status : !c.aspectRatios.includes(req.aspectRatio) ? 'aspect'
      : req.durationS !== undefined && !(c.durationsS ?? []).includes(req.durationS) ? 'duration' : req.referenceImages > c.maxReferenceImages ? 'references'
      : req.needsSeed && !c.supportsSeed ? 'seed' : req.needsEndFrame && !c.supportsEndFrame ? 'end_frame' : c.costMinor(probe) > req.maxCostMinor ? 'cost'
      : req.minQuality !== undefined && c.measuredQuality !== null && c.measuredQuality < req.minQuality ? 'quality' : null;
    if (why) rejected[`${c.provider}/${c.model}`] = why; return !why;
  });
  ok.sort((a, b) => (b.measuredQuality ?? -1) - (a.measuredQuality ?? -1) || a.costMinor(probe) - b.costMinor(probe) || a.model.localeCompare(b.model));
  const m = ok[0] ?? null;
  return { model: m, rationale: { chosen: m ? `${m.provider}/${m.model}` : null, measuredQuality: m?.measuredQuality ?? null, estMinor: m ? m.costMinor(probe) : null, candidates: ok.map(c => `${c.provider}/${c.model}`), rejected } };
}

export async function planGeneration(pool: Pool, scope: Scope & { brandId: string }, i: { adapter: GenerationAdapter; requirement: RouteRequirement; request: GenerationRequest; leafAccountId: string; promptVersionId?: string; briefId: string }) {
  // H4 / 0037: generation only for an APPROVED brief of this brand — refused here, before any budget is reserved (the DB trigger
  // enforces the same rule for any other writer).
  const brief = await withScope(pool, scope, async c => (await c.query(`SELECT status FROM oge.creative_briefs WHERE id=$1 AND brand_id=$2`, [i.briefId, scope.brandId])).rows[0] as { status: string } | undefined);
  if (!brief || !['approved', 'produced'].includes(brief.status)) return { status: 'NO_BRIEF' as const, rationale: { briefId: i.briefId, briefStatus: brief?.status ?? 'not_found' } };
  const caps = await i.adapter.capabilities();
  const { model, rationale } = routeModel(caps, i.requirement, i.request);
  if (!model) return { status: 'NO_ROUTE' as const, rationale };
  const errs = validateRequest(i.request, model);
  if (errs.length) return { status: 'INVALID' as const, errors: errs, rationale };
  const clean = JSON.parse(JSON.stringify(i.request)) as GenerationRequest;           // drop undefined fields before hashing
  const reqJson = canonicalJson(clean as never); const reqSha = crypto.createHash('sha256').update(reqJson).digest('hex');
  const idem = crypto.createHash('sha256').update(`${scope.tenantId}|${scope.brandId}|${model.provider}|${model.model}|${reqSha}`).digest('hex');
  const est = model.costMinor(i.request);
  const res = await reserve(pool, scope, { leafAccountId: i.leafAccountId, idempotencyKey: idem, amountMinor: Math.max(1, est), currency: model.currency });
  const status = res.status === 'RESERVED' || res.status === 'EXISTS' ? 'PLANNED' : 'WAIT_BUDGET';
  const row = await withScope(pool, scope, async c => {
    const ins = await c.query(`INSERT INTO oge.generation_jobs(tenant_id, brand_id, provider, model, kind, request, request_sha256, idempotency_key, route_rationale, estimated_minor, currency, reservation_id, status, prompt_version_id, creative_brief_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING id, status`,
      [scope.tenantId, scope.brandId, model.provider, model.model, i.request.kind, reqJson, reqSha, idem, JSON.stringify(rationale), est, model.currency, res.reservationId ?? null, status, i.promptVersionId ?? null, i.briefId ?? null]);
    return ins.rows[0] ?? (await c.query(`SELECT id, status FROM oge.generation_jobs WHERE idempotency_key=$1`, [idem])).rows[0];
  });
  return { status: row.status as string, jobId: row.id as string, model: model.model, estimatedMinor: est, rationale, budget: res.status };
}

/** PLANNED → SUBMITTING (durable) → network → SUBMITTED / REJECTED / PLANNED(retry later) / UNKNOWN_REMOTE. */
export async function submitGeneration(pool: Pool, scope: Scope & { brandId: string }, jobId: string, adapter: GenerationAdapter, refs: (sha: string) => Buffer) {
  const j = await withScope(pool, scope, async c => {
    const r = (await c.query(`UPDATE oge.generation_jobs SET status='SUBMITTING', attempts=attempts+1 WHERE id=$1 AND status='PLANNED' AND (not_before IS NULL OR not_before <= now()) RETURNING *`, [jobId])).rows[0];
    if (r && !(await c.query(`SELECT 1 FROM oge.stops s WHERE s.active AND (s.level='global' OR (s.level='tenant' AND s.tenant_id=$1) OR (s.level='brand' AND s.target_id=$2))`, [r.tenant_id, r.brand_id])).rowCount) return r;
    if (r) { await c.query(`UPDATE oge.generation_jobs SET status='PLANNED', error='emergency stop active' WHERE id=$1`, [jobId]); return null; }
    return null;
  });
  if (!j) return { status: 'NOT_SUBMITTABLE' as const };
  if (j.provider !== adapter.provider) throw new Error('adapter/provider mismatch');
  const req = j.request as GenerationRequest;
  const bytes: Record<string, Buffer> = {};
  for (const s of [...(req.referenceSha256 ?? []), ...(req.endFrameSha256 ? [req.endFrameSha256] : [])]) bytes[s] = refs(s);
  let r: SubmitResult | null;
  try { r = await adapter.submit(j.model, req, bytes, j.idempotency_key); } catch { r = null; }
  return withScope(pool, scope, async c => {
    if (r === null) { await c.query(`UPDATE oge.generation_jobs SET status='UNKNOWN_REMOTE', error='submit outcome unknown' WHERE id=$1`, [jobId]); return { status: 'UNKNOWN_REMOTE' as const }; }
    if (r.kind === 'accepted') { await c.query(`UPDATE oge.generation_jobs SET status='SUBMITTED', remote_id=$2, submitted_at=now(), error=NULL WHERE id=$1`, [jobId, r.remoteId]); return { status: 'SUBMITTED' as const, remoteId: r.remoteId }; }
    if (r.kind === 'rejected') {
      await c.query(`UPDATE oge.generation_jobs SET status='REJECTED', error=$2, finished_at=now() WHERE id=$1`, [jobId, r.code]);
      return { status: 'REJECTED' as const, code: r.code, release: true };
    }
    const terminal = !r.retryable || j.attempts >= 5;
    await c.query(`UPDATE oge.generation_jobs SET status=$2, error=$3, not_before=$4, finished_at=CASE WHEN $2='FAILED' THEN now() END WHERE id=$1`, [jobId, terminal ? 'FAILED' : 'PLANNED', `not_sent:${r.code}`, new Date(Date.now() + (r.retryAfterMs ?? 30_000))]);
    return { status: terminal ? 'FAILED' as const : 'RETRY_LATER' as const, code: r.code, release: terminal };
  }).then(async out => { if ('release' in out && out.release && j.reservation_id) await release(pool, scope, j.reservation_id); return out; });
}

/** Ambiguous submit → ask the provider by client reference; never resubmit without proof that nothing was created. */
export async function reconcileUnknown(pool: Pool, scope: Scope & { brandId: string }, jobId: string, adapter: GenerationAdapter) {
  const j = (await withScope(pool, scope, c => c.query(`SELECT * FROM oge.generation_jobs WHERE id=$1 AND status='UNKNOWN_REMOTE'`, [jobId]))).rows[0];
  if (!j) return 'NOT_UNKNOWN';
  const f = await adapter.findByClientRef(j.idempotency_key);
  if (f === 'unknown') return 'STILL_UNKNOWN';
  // a job that already HAD a remote id (e.g. provider later answered 404) can never be re-planned blindly → operator review
  if (j.remote_id && (f === null || f.remoteId !== j.remote_id)) return 'STILL_UNKNOWN';
  await withScope(pool, scope, c => f ? c.query(`UPDATE oge.generation_jobs SET status='SUBMITTED', remote_id=$2, submitted_at=now(), error=NULL WHERE id=$1`, [jobId, f.remoteId])
    : c.query(`UPDATE oge.generation_jobs SET status='PLANNED', error='reconciled: provider has no such job' WHERE id=$1`, [jobId]));
  return f ? 'FOUND' : 'NOT_CREATED';
}

/** SUBMITTED/RUNNING/CANCEL_REQUESTED → provider status; success ingests outputs into CAS and settles the actual cost. */
/** What pollGeneration needs from the Guardian (H4, 0036): completion is a Guardian act after its own provider readback. */
export interface GenerationCompleter { completeGeneration(scope: Scope & { brandId: string }, jobId: string): Promise<{ ok: true; outputs: { sha256: string; storageKey: string; byteSize: number; mime: string }[]; actualMinor: number } | { ok: false; reason: string }> }
export async function pollGeneration(pool: Pool, scope: Scope & { brandId: string }, jobId: string, adapter: GenerationAdapter, o: { casRoot?: string; maxOutputBytes?: number; guardian?: GenerationCompleter } = {}) {
  const j = (await withScope(pool, scope, c => c.query(`SELECT * FROM oge.generation_jobs WHERE id=$1 AND status IN ('SUBMITTED','RUNNING','CANCEL_REQUESTED')`, [jobId]))).rows[0];
  if (!j) return { status: 'NOT_ACTIVE' as const };
  const s = await adapter.status(j.remote_id);
  if (s.state === 'not_found') {
    // security review: a 404 is not proof that nothing was charged → ambiguous, reservation kept, operator/provider reconciliation
    await withScope(pool, scope, c => c.query(`UPDATE oge.generation_jobs SET status='UNKNOWN_REMOTE', error='provider reports job not found' WHERE id=$1`, [jobId]));
    return { status: 'UNKNOWN_REMOTE' as const };
  }
  if (s.state === 'queued' || s.state === 'running') {
    if (j.status !== 'CANCEL_REQUESTED') await withScope(pool, scope, c => c.query(`UPDATE oge.generation_jobs SET status='RUNNING', remote_status=$2 WHERE id=$1`, [jobId, s.state]));
    return { status: 'RUNNING' as const };
  }
  if (s.state === 'succeeded') {
    const outs: { sha256: string; storageKey: string; byteSize: number; mime: string }[] = [];
    for (const out of s.outputs ?? []) {
      const b = await adapter.download(out.url);
      if (b.length === 0 || b.length > (o.maxOutputBytes ?? 512 * 1024 ** 2)) throw new Error('output size out of bounds');
      const p = casPut(j.tenant_id, j.brand_id, b, o.casRoot ?? DEFAULT_ROOT); outs.push({ ...p, mime: out.mime });
    }
    if (!outs.length) throw new Error('provider reported success without outputs');
    // the worker stores the bytes (CAS + media_assets) — it may NOT declare success itself (0036): the Guardian re-reads the provider,
    // re-downloads and matches these exact bytes, then records SUCCEEDED with the provider's cost. No Guardian → the job waits.
    await withScope(pool, scope, async c => {
      for (const x of outs) await c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,$4,$5,$6,'ai_generated',true) ON CONFLICT (tenant_id, brand_id, sha256) DO NOTHING`, [j.tenant_id, j.brand_id, x.sha256, x.byteSize, x.mime, x.storageKey]);
    });
    const done = o.guardian ? await o.guardian.completeGeneration(scope, jobId).catch(e => ({ ok: false as const, reason: `guardian unavailable: ${String((e as Error).message).slice(0, 120)}` }))
      : { ok: false as const, reason: 'guardian_unavailable: no Guardian configured' };
    if (!done.ok) {
      await withScope(pool, scope, c => c.query(`UPDATE oge.generation_jobs SET status=CASE WHEN status='SUBMITTED' THEN 'RUNNING' ELSE status END, remote_status='succeeded_awaiting_guardian', error=$2 WHERE id=$1`, [jobId, done.reason.slice(0, 300)]));
      return { status: 'AWAITING_GUARDIAN' as const, reason: done.reason };
    }
    if (j.reservation_id) {
      const st = await settle(pool, scope, j.reservation_id, done.actualMinor, `${j.provider}:${j.remote_id}`);
      if (st.status !== 'SETTLED' && st.status !== 'OVERAGE') {   // never silent: record it so an operator sees the unabsorbed spend
        await withScope(pool, scope, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'worker','budget.settle_problem','generation_job',$3,$4)`, [j.tenant_id, j.brand_id, jobId, JSON.stringify({ status: st.status })]));
        return { status: 'SUCCEEDED' as const, outputs: done.outputs, settlement: st.status };
      }
    }
    return { status: 'SUCCEEDED' as const, outputs: done.outputs };
  }
  const final = s.state === 'cancelled' ? 'CANCELLED' : 'FAILED';
  await withScope(pool, scope, c => c.query(`UPDATE oge.generation_jobs SET status=$2, error=$3, actual_minor=$4, remote_status=$5, finished_at=now() WHERE id=$1`, [jobId, final, s.error ?? s.state, s.costMinor ?? 0, s.state]));
  if (j.reservation_id) { if (s.costMinor && s.costMinor > 0) await settle(pool, scope, j.reservation_id, s.costMinor, `${j.provider}:${j.remote_id}`); else await release(pool, scope, j.reservation_id); }
  return { status: final as 'CANCELLED' | 'FAILED' };
}

/** Crash between the durable SUBMITTING mark and recording the outcome → after `staleMs` the submit is ambiguous. */
export async function recoverStaleSubmits(pool: Pool, scope: Scope, staleMs = 10 * 60_000): Promise<number> {
  return withScope(pool, scope, async c => (await c.query(`UPDATE oge.generation_jobs SET status='UNKNOWN_REMOTE', error='submit interrupted (worker lost)' WHERE status='SUBMITTING' AND updated_at < now() - ($1 || ' milliseconds')::interval`, [String(staleMs)])).rowCount ?? 0);
}

export async function cancelGeneration(pool: Pool, scope: Scope & { brandId: string }, jobId: string, adapter: GenerationAdapter) {
  const j = (await withScope(pool, scope, c => c.query(`UPDATE oge.generation_jobs SET status=CASE WHEN status='PLANNED' OR status='WAIT_BUDGET' THEN 'CANCELLED' ELSE 'CANCEL_REQUESTED' END
      WHERE id=$1 AND status IN ('PLANNED','WAIT_BUDGET','SUBMITTED','RUNNING') RETURNING status, remote_id, reservation_id`, [jobId]))).rows[0];
  if (!j) return 'NOT_CANCELLABLE';
  if (j.status === 'CANCELLED') { if (j.reservation_id) await release(pool, scope, j.reservation_id); return 'CANCELLED'; }
  const r = await adapter.cancel(j.remote_id);
  return r === 'too_late' ? 'TOO_LATE' : 'REQUESTED';   // final state comes from pollGeneration (provider truth)
}
