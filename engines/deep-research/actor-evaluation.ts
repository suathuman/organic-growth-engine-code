/**
 * Actor evaluation harness + adoption decisions (capability audit §6). A candidate runs ONCE on a small bounded sample
 * (budget reserved first, hard maxItems/maxTotalChargeUsd) and is measured on: schema coverage of the fields we require,
 * null-vs-zero correctness, duplicate rate, cost per valid record, latency and failure rate. The result is an immutable
 * evaluation row + a decision row: adopt | reject | needs_approval.
 *   - PAID Actors (anything but store pricing FREE, including unknown pricing) and SCOPE-EXPANDING ones (platform outside the
 *     operator-authorized set) can never be auto-adopted: the decision is needs_approval and only an operator (tenant session)
 *     approval makes the registry row ADOPTED. This is enforced by DB triggers (0023), not only by this code.
 *   - Actors whose input schema requires credentials/cookies are rejected without any run (no spending, no account use).
 */
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { ApifyError, mapPricing } from '../../integrations/apify/client.js';
import { driveRun, ensureRun, loadRun, type RunDeps } from '../../integrations/apify/research-run.js';
import { FIELD_SPECS, MAPPINGS, schemaCoverage, type FieldSpec, type Normalizer } from '../../integrations/apify/mappings.js';
import { sha256Hex } from '../orchestrator/tasks.js';

export interface Thresholds { minCoverage: number; maxDuplicateRate: number; maxCostPerValidUsd: number; maxFailureRate: number; maxLatencyMs: number; minValid: number }
export const DEFAULT_THRESHOLDS: Thresholds = { minCoverage: 0.85, maxDuplicateRate: 0.25, maxCostPerValidUsd: 0.02, maxFailureRate: 0.3, maxLatencyMs: 300_000, minValid: 5 };

export interface EvalMetrics {
  items: number; valid: number; quarantined: number; coverage: number; missingFields: string[];
  nullZero: { ok: boolean; impossibleZeros: number; fieldsAllZero: string[]; sentinelNegatives: number; stringNumbers: number };
  duplicateRate: number; costUsd: number | null; costPerValidUsd: number | null; latencyMs: number | null; failureRate: number; runOutcome: string;
}

/** Pure: sample items + run facts -> metrics. */
export function computeMetrics(o: { items: unknown[]; normalize: Normalizer; spec: FieldSpec[]; costUsd: number | null; latencyMs: number | null; runOutcome: string; stats30d: { runs: number | null; failed: number | null } }): EvalMetrics {
  let valid = 0, quarantined = 0; const ids: string[] = [];
  for (const it of o.items) { const n = o.normalize(it); if (n.ok) { valid++; ids.push(n.post.externalId); } else quarantined++; }
  const dup = ids.length ? 1 - new Set(ids).size / ids.length : 0;
  const cov = schemaCoverage(o.items, o.spec);
  const hist = o.stats30d.runs && o.stats30d.failed !== null ? o.stats30d.failed / o.stats30d.runs : 0;
  const uniqueValid = new Set(ids).size;
  return { items: o.items.length, valid, quarantined, coverage: cov.coverage, missingFields: cov.missingFields, nullZero: { ok: cov.nullZero.ok, impossibleZeros: cov.nullZero.impossibleZeros, fieldsAllZero: cov.nullZero.fieldsAllZero, sentinelNegatives: cov.nullZero.sentinelNegatives, stringNumbers: cov.nullZero.stringNumbers },
    duplicateRate: dup, costUsd: o.costUsd, costPerValidUsd: o.costUsd === null ? null : uniqueValid > 0 ? o.costUsd / uniqueValid : null, latencyMs: o.latencyMs, failureRate: o.runOutcome === 'ok' ? hist : 1, runOutcome: o.runOutcome };
}

export interface Decision { outcome: 'adopt' | 'reject' | 'needs_approval'; paid: boolean; scopeExpanding: boolean; reasons: string[]; failures: string[] }
/** Pure decision rule. `authorizedPlatforms` = platforms the operator has authorized for collection (blocker B1 approval). */
export function decide(c: { storePricingModel: string; platforms: string[]; inputFlags: { loginRequired: boolean } }, m: EvalMetrics | null, t: Thresholds, authorizedPlatforms: string[]): Decision {
  const paid = c.storePricingModel !== 'FREE';                                         // unknown pricing counts as paid
  const scopeExpanding = c.platforms.length === 0 || c.platforms.some(p => !authorizedPlatforms.includes(p));
  const failures: string[] = [];
  if (c.inputFlags.loginRequired) failures.push('requires_credentials_or_login');
  if (m) {
    if (m.runOutcome !== 'ok') failures.push(`run_${m.runOutcome}`);
    if (m.valid < t.minValid) failures.push(`valid_records<${t.minValid}`);
    if (m.coverage < t.minCoverage) failures.push(`schema_coverage ${m.coverage.toFixed(2)}<${t.minCoverage}`);
    if (m.missingFields.length) failures.push(`missing_required_fields:${m.missingFields.join(',')}`);
    if (!m.nullZero.ok) failures.push(`null_vs_zero_violation(impossibleZeros=${m.nullZero.impossibleZeros},allZero=${m.nullZero.fieldsAllZero.join('|')})`);
    if (m.duplicateRate > t.maxDuplicateRate) failures.push(`duplicate_rate ${m.duplicateRate.toFixed(2)}>${t.maxDuplicateRate}`);
    if (m.costPerValidUsd === null) failures.push('cost_not_measurable'); else if (m.costPerValidUsd > t.maxCostPerValidUsd) failures.push(`cost_per_valid ${m.costPerValidUsd.toFixed(4)}>${t.maxCostPerValidUsd}`);
    if (m.failureRate > t.maxFailureRate) failures.push(`failure_rate ${m.failureRate.toFixed(2)}>${t.maxFailureRate}`);
    if (m.latencyMs !== null && m.latencyMs > t.maxLatencyMs) failures.push(`latency ${m.latencyMs}>${t.maxLatencyMs}`);
  } else failures.push('not_evaluated');
  if (failures.length) return { outcome: 'reject', paid, scopeExpanding, reasons: failures, failures };
  const reasons = ['measured thresholds met'];
  if (paid) reasons.push(`paid Actor (${c.storePricingModel}): operator approval required`);
  if (scopeExpanding) reasons.push(`scope-expanding (platforms ${c.platforms.join(',') || 'unknown'} not all in authorized set): operator approval required`);
  return { outcome: paid || scopeExpanding ? 'needs_approval' : 'adopt', paid, scopeExpanding, reasons, failures };
}

export interface EvalRequest { candidateId: string; sampleInput: unknown; leafAccountId: string; authorizedPlatforms: string[]; platform?: string; maxItems?: number; maxChargeUsd?: number; thresholds?: Partial<Thresholds>; normalize?: Normalizer; spec?: FieldSpec[]; decidedBy?: string }
export interface EvalOutcome { evaluationId: string; decisionId: string; registryId: string | null; decision: Decision; metrics: EvalMetrics | null; actorRunId: string | null }

export async function evaluateCandidate(d: RunDeps, tenantId: string, r: EvalRequest): Promise<EvalOutcome> {
  const T = { tenantId }; const t = { ...DEFAULT_THRESHOLDS, ...r.thresholds };
  const cand = (await withScope(d.pool, T, c => c.query(`SELECT * FROM oge.actor_candidates WHERE id=$1`, [r.candidateId]))).rows[0]; if (!cand) throw new Error('candidate not found');
  const flags = cand.input_flags as { loginRequired: boolean };
  const store = { storePricingModel: cand.store_pricing_model as string, platforms: cand.platforms as string[], inputFlags: flags };
  const persist = async (metrics: EvalMetrics | null, registryId: string | null, runId: string | null, build: string, dec: Decision): Promise<EvalOutcome> => withScope(d.pool, T, async c => {
    // the registry row must exist for the decision FK; a credential-rejected candidate gets a REJECTED registry row without any run
    const reg = registryId ?? (await c.query(`INSERT INTO oge.actor_registry(tenant_id, actor_id, pinned_build, pricing_model, permitted_uses, status) VALUES ($1,$2,$3,$4,'{}','REJECTED')
      ON CONFLICT (tenant_id, actor_id, pinned_build) DO UPDATE SET status = oge.actor_registry.status RETURNING id`, [tenantId, cand.actor_id, build, cand.mapped_pricing_model])).rows[0].id as string;
    const ev = (await c.query(`INSERT INTO oge.actor_evaluations(tenant_id, candidate_id, registry_id, build, actor_run_id, sample, metrics, passed, failures) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9) RETURNING id`,
      [tenantId, r.candidateId, reg, build, runId, JSON.stringify({ maxItems: r.maxItems ?? 20, maxChargeUsd: r.maxChargeUsd ?? 0.5, inputSha256: sha256Hex(JSON.stringify(r.sampleInput ?? {})) }), JSON.stringify(metrics ?? { skipped: true }), dec.failures.length === 0, dec.failures])).rows[0].id as string;
    const dc = (await c.query(`INSERT INTO oge.actor_decisions(tenant_id, candidate_id, evaluation_id, registry_id, outcome, paid, scope_expanding, reasons, decided_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) RETURNING id`,
      [tenantId, r.candidateId, ev, reg, dec.outcome, dec.paid, dec.scopeExpanding, JSON.stringify(dec.reasons), r.decidedBy ?? 'evaluation-harness'])).rows[0].id as string;
    if (dec.outcome === 'adopt') { await c.query(`UPDATE oge.actor_registry SET status='ADOPTED', permitted_uses='{competitor_research}' WHERE id=$1`, [reg]); await c.query(`UPDATE oge.actor_candidates SET status='ADOPTED' WHERE id=$1`, [r.candidateId]); }
    else if (dec.outcome === 'needs_approval') await c.query(`UPDATE oge.actor_candidates SET status='NEEDS_APPROVAL' WHERE id=$1`, [r.candidateId]);
    else { await c.query(`UPDATE oge.actor_registry SET status='REJECTED' WHERE id=$1 AND status <> 'ADOPTED'`, [reg]); await c.query(`UPDATE oge.actor_candidates SET status='REJECTED' WHERE id=$1`, [r.candidateId]); }
    return { evaluationId: ev, decisionId: dc, registryId: reg, decision: dec, metrics, actorRunId: runId };
  });

  const build = (cand.latest_build_id as string | null) ?? 'unpinned';
  if (flags.loginRequired || !cand.latest_build_id) return persist(null, null, null, build, decide(store, null, t, r.authorizedPlatforms));   // no run, no spend
  const reg = (await withScope(d.pool, T, c => c.query(`INSERT INTO oge.actor_registry(tenant_id, actor_id, pinned_build, pricing_model, permitted_uses, status) VALUES ($1,$2,$3,$4,'{evaluation}','EVALUATING')
      ON CONFLICT (tenant_id, actor_id, pinned_build) DO UPDATE SET pricing_model=EXCLUDED.pricing_model RETURNING id`, [tenantId, cand.actor_id, cand.latest_build_id, cand.mapped_pricing_model ?? mapPricing(cand.store_pricing_model)]))).rows[0].id as string;
  await withScope(d.pool, T, c => c.query(`UPDATE oge.actor_candidates SET status='EVALUATING' WHERE id=$1`, [r.candidateId]));
  const limits = { maxItems: r.maxItems ?? 20, maxTotalChargeUsd: r.maxChargeUsd ?? 0.5, timeoutSecs: 120, memoryMbytes: 512 };
  const en = await ensureRun(d, T, { runKey: randomUUID(), actorRegistryId: reg, input: r.sampleInput, limits, leafAccountId: r.leafAccountId, purpose: 'evaluation' });
  if (en.kind !== 'ready') throw new Error(`evaluation run not started: ${en.kind}:${'reason' in en ? en.reason : ''}`);
  const drv = await driveRun(d, T, en.actorRunId, limits);
  if (drv.state !== 'terminal') throw new Error(`evaluation run not terminal: ${drv.state}`);
  const row = (await loadRun(d.pool, T, en.actorRunId))!; const items: unknown[] = [];
  if (row.remote_dataset_id && drv.outcome !== 'actor_failed') {
    for (let off = 0; off < limits.maxItems;) { let p; try { p = await d.client.fetchDatasetPage(row.remote_dataset_id, off, Math.min(100, limits.maxItems - off)); } catch (e) { if (e instanceof ApifyError) break; throw e; }
      if (!p.items.length) break; items.push(...p.items); off += p.items.length; if (p.total !== null && off >= p.total) break; }
  }
  const mp = MAPPINGS[cand.actor_id]; const spec = r.spec ?? FIELD_SPECS[cand.actor_id]; const normalize = r.normalize ?? mp?.normalize;
  if (!spec || !normalize) throw new Error(`no field spec / normalizer for ${cand.actor_id}: cannot measure schema coverage`);
  const startedAt = (await withScope(d.pool, T, c => c.query(`SELECT started_at FROM oge.actor_runs WHERE id=$1`, [en.actorRunId]))).rows[0]?.started_at as Date | null | undefined;
  const lat = row.finished_at && startedAt ? row.finished_at.getTime() - startedAt.getTime() : null;
  const st = cand.stats as { runs30d?: number | null; failed30d?: number | null };
  const metrics = computeMetrics({ items, normalize, spec, costUsd: drv.usageUsd, latencyMs: lat, runOutcome: drv.outcome, stats30d: { runs: st.runs30d ?? null, failed: st.failed30d ?? null } });
  const dec = decide(store, metrics, t, r.authorizedPlatforms);
  return persist(metrics, reg, en.actorRunId, row.build ?? build, dec);
}

/** Operator approval of a needs_approval decision (tenant session only — DB trigger enforces). Makes the registry row ADOPTED. */
export async function approveDecision(pool: Pool, tenantId: string, decisionId: string, operator: string, verdict: 'approve' | 'deny' = 'approve'): Promise<{ status: string }> {
  if (!operator.trim()) throw new Error('operator identity required');
  return withScope(pool, { tenantId }, async c => {
    const dc = (await c.query(`UPDATE oge.actor_decisions SET status=$2, approved_by=$3, approved_at=now() WHERE id=$1 AND status='DECIDED' AND outcome='needs_approval' RETURNING registry_id, candidate_id`,
      [decisionId, verdict === 'approve' ? 'APPROVED' : 'DENIED', operator])).rows[0];
    if (!dc) throw new Error('decision not found or not pending approval');
    if (verdict === 'approve') { await c.query(`UPDATE oge.actor_registry SET status='ADOPTED', permitted_uses='{competitor_research}' WHERE id=$1`, [dc.registry_id]); await c.query(`UPDATE oge.actor_candidates SET status='ADOPTED' WHERE id=$1`, [dc.candidate_id]); }
    else { await c.query(`UPDATE oge.actor_registry SET status='REJECTED' WHERE id=$1`, [dc.registry_id]); await c.query(`UPDATE oge.actor_candidates SET status='REJECTED' WHERE id=$1`, [dc.candidate_id]); }
    await c.query(`INSERT INTO oge.audit_events(tenant_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'actor_decision',$4,'{}')`, [tenantId, operator, verdict === 'approve' ? 'actor.adoption_approved' : 'actor.adoption_denied', decisionId]);
    return { status: verdict === 'approve' ? 'APPROVED' : 'DENIED' };
  });
}
export type { Candidate } from './actor-discovery.js';
