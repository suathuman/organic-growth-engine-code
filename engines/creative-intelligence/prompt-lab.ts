/**
 * Autonomous Prompt Learning Lab (Extension 002 §9):
 * discover → extract → classify → original variant → compatibility (compile) → benchmark → compare → version → canary → active
 * → measure → rollback. Versions are immutable (DB trigger); only status moves along a fixed path.
 * Promotion rules (fail closed):
 *  - benchmarking → canary: enough benchmark runs AND success-rate + primary technical metric beat the active baseline by a
 *    margin AND no guard metric (cost per success, failure rate) gets worse beyond tolerance. Technical scores alone never
 *    reach 'active'.
 *  - canary → active: measured ORGANIC/COMMERCIAL outcomes of canary publications (e.g. retention, shares, orders per 1k views)
 *    not worse than the baseline beyond tolerance with a minimum sample. Visual quality ≠ virality ≠ conversion (§9).
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { compile, type SceneSpec } from './prompt-compiler.js';

export class LabError extends Error { constructor(public code: string, msg: string) { super(`${code}: ${msg}`); this.name = 'LabError'; } }

export async function createVersion(pool: Pool, tenant: Scope, v: { family: string; spec: SceneSpec; routeId: string; sourceKind: 'original' | 'derived_from_research' | 'user_supplied';
  sourceRefs?: { kind: string; ref: string }[]; rightsNote: string; parentId?: string | null }): Promise<{ id: string; version: number }> {
  if (tenant.brandId) throw new LabError('tenant_session_required', 'prompt versions are tenant knowledge');
  const compiled = compile(v.spec, v.routeId, { dryRun: true });                    // compatibility check before it exists
  return withScope(pool, tenant, async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7))', [`${tenant.tenantId}:${v.family}`]);
    const n = (await c.query(`SELECT coalesce(max(version),0)+1 AS n FROM oge.prompt_versions WHERE family=$1`, [v.family])).rows[0].n as number;
    const r = await c.query(`INSERT INTO oge.prompt_versions(tenant_id, family, version, parent_id, task, scene_spec, compiled, source_kind, source_refs, rights_note)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9::jsonb,$10) RETURNING id`,
      [tenant.tenantId, v.family, n, v.parentId ?? null, v.spec.task, JSON.stringify(v.spec), JSON.stringify(compiled), v.sourceKind, JSON.stringify(v.sourceRefs ?? []), v.rightsNote]);
    return { id: r.rows[0].id, version: n };
  });
}

export interface RunInput { promptVersionId: string; brandId?: string | null; kind: 'benchmark' | 'canary' | 'production'; benchmarkSpecId?: string; provider: string; modelVersion: string;
  settings?: Record<string, unknown>; costMinor?: number | null; currency?: string | null; outputSha256?: string | null; success: boolean; failureCategory?: string | null;
  scores?: Record<string, number>; scoreSource: 'rule_synthetic' | 'machine_metric' | 'model_review' | 'human_review'; evidenceId?: string | null; budgetReservationId?: string | null }
export async function recordRun(pool: Pool, scope: Scope, r: RunInput): Promise<string> {
  return withScope(pool, scope, async c => (await c.query(`INSERT INTO oge.prompt_runs(tenant_id, brand_id, prompt_version_id, benchmark_spec_id, kind, provider, model_version, settings, cost_minor, currency, output_sha256, success, failure_category, scores, score_source, evidence_id, budget_reservation_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17) RETURNING id`,
    [scope.tenantId, r.brandId ?? scope.brandId ?? null, r.promptVersionId, r.benchmarkSpecId ?? null, r.kind, r.provider, r.modelVersion, JSON.stringify(r.settings ?? {}),
     r.costMinor ?? null, r.currency ?? null, r.outputSha256 ?? null, r.success, r.failureCategory ?? null, JSON.stringify(r.scores ?? {}), r.scoreSource, r.evidenceId ?? null, r.budgetReservationId ?? null])).rows[0].id);
}

interface Stats { runs: number; verifiedRuns: number; successRate: number; successLow: number; metric: number | null; metricSE: number | null; costPerSuccess: number | null; costVerified: boolean }
const wilsonLow = (k: number, n: number, z = 1.96) => n === 0 ? 0 : (k / n + z * z / (2 * n) - z * Math.sqrt((k / n) * (1 - k / n) / n + z * z / (4 * n * n))) / (1 + z * z / n);
/**
 * Directive 003 §5: only VERIFIED runs count —
 *  - machine_metric: output_sha256 must be a registered media asset of the tenant (the scored bytes exist),
 *  - human_review / model_review: evidence_id must be an ATTESTED quality_independent record about exactly that output.
 * Caller-supplied numbers without such lineage are ignored (reported as runs − verifiedRuns). Cost comes from the settled ledger
 * reservation when linked (costVerified), otherwise it is reported unverified and cannot justify a cost-based promotion.
 */
async function stats(c: import('../../infrastructure/database/db.js').Client, versionId: string, metric: string, kind: string): Promise<Stats> {
  const rows = (await c.query(`SELECT r.success, r.scores, r.score_source, r.output_sha256, r.cost_minor, rs.settled_minor AS settled, rs.state AS res_state,
      e.tenant_id AS e_t, e.brand_id AS e_b, e.kind AS e_kind, e.subject_ref AS e_subj, e.verdict AS e_verdict, e.valid_until AS e_until, e.verified_by AS e_by, e.attestation AS e_att,
      EXISTS (SELECT 1 FROM oge.media_assets m WHERE m.tenant_id = r.tenant_id AND m.sha256 = r.output_sha256) AS output_registered
    FROM oge.prompt_runs r LEFT JOIN oge.evidence_records e ON e.id = r.evidence_id LEFT JOIN oge.budget_reservations rs ON rs.id = r.budget_reservation_id
    WHERE r.prompt_version_id=$1 AND r.kind=$2`, [versionId, kind])).rows;
  const { verifyWithRegistry } = await import('../../guardian/permissions/evidence-attest.js');
  const ok2 = new Map<number, boolean>();
  for (const [i, r] of rows.entries()) if (r.e_kind) ok2.set(i, await verifyWithRegistry(c, { tenantId: r.e_t, brandId: r.e_b, kind: r.e_kind, subjectRef: r.e_subj, verdict: r.e_verdict, validUntil: (r.e_until as Date).toISOString(), verifiedBy: r.e_by }, r.e_att));
  const verified = rows.filter((r, i) => {
    if (!r.output_sha256) return false;
    if (r.score_source === 'machine_metric') return r.output_registered === true;
    if (r.score_source === 'human_review' || r.score_source === 'model_review')
      return r.e_kind === 'quality_independent' && r.e_subj === r.output_sha256 && ok2.get(i) === true
        && (r.e_verdict === 'PASS') === r.success;                 // the attested verdict must agree with the recorded outcome
    return false;                                                  // rule_synthetic never counts
  });
  const ok = verified.filter(r => r.success); const vals = ok.map(r => Number(r.scores?.[metric])).filter(Number.isFinite);
  const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  const se = vals.length > 1 && mean !== null ? Math.sqrt(vals.reduce((a, v) => a + (v - mean) ** 2, 0) / (vals.length - 1) / vals.length) : null;
  const costVerified = verified.length > 0 && verified.every(r => r.res_state === 'SETTLED');
  const cost = verified.reduce((a, r) => a + Number(r.settled ?? NaN), 0);
  return { runs: rows.length, verifiedRuns: verified.length, successRate: verified.length ? ok.length / verified.length : 0, successLow: wilsonLow(ok.length, verified.length),
    metric: mean, metricSE: se, costPerSuccess: ok.length && costVerified ? cost / ok.length : null, costVerified };
}

export interface PromotionRule { metric: string; minRuns: number; minImprovement: number; maxCostIncrease: number; successMargin?: number }
export async function decideCanary(pool: Pool, tenant: Scope, candidateId: string, rule: PromotionRule): Promise<{ promote: boolean; reasons: string[]; candidate: Stats; baseline: Stats | null }> {
  return withScope(pool, tenant, async c => {
    const v = (await c.query(`SELECT family, status FROM oge.prompt_versions WHERE id=$1`, [candidateId])).rows[0];
    if (!v) throw new LabError('not_found', 'candidate');
    if (v.status !== 'benchmarking') throw new LabError('wrong_state', v.status);
    const cand = await stats(c, candidateId, rule.metric, 'benchmark');
    const act = (await c.query(`SELECT id FROM oge.prompt_versions WHERE family=$1 AND status='active'`, [v.family])).rows[0];
    const base = act ? await stats(c, act.id, rule.metric, 'benchmark') : null;
    const reasons: string[] = [];
    if (cand.verifiedRuns < rule.minRuns) reasons.push(`insufficient_verified_runs:${cand.verifiedRuns}<${rule.minRuns}${cand.runs > cand.verifiedRuns ? ` (unverified ignored: ${cand.runs - cand.verifiedRuns})` : ''}`);
    if (cand.metric === null) reasons.push(`no_metric:${rule.metric}`);
    if (base) {
      if (base.verifiedRuns < rule.minRuns) reasons.push('baseline_not_verified');
      if (cand.metric !== null && base.metric !== null) {
        // uncertainty: the lower 95% bound of the difference must exceed the required improvement
        const se = Math.sqrt((cand.metricSE ?? Infinity) ** 2 + (base.metricSE ?? Infinity) ** 2);
        if (!(cand.metric - base.metric - 1.96 * se >= rule.minImprovement)) reasons.push('metric_improvement_not_significant');
      }
      // non-inferiority on reliability: compare like with like (Wilson lower bounds) with a small margin
      if (cand.successLow < base.successLow - (rule.successMargin ?? 0.05)) reasons.push('success_rate_inferior');
      if (cand.costPerSuccess !== null && base.costPerSuccess !== null && cand.costPerSuccess > base.costPerSuccess * (1 + rule.maxCostIncrease)) reasons.push('cost_regression');
      if (!cand.costVerified) reasons.push('cost_unverified');
    }
    return { promote: reasons.length === 0, reasons, candidate: cand, baseline: base };
  });
}

export interface OutcomeRule { metric: 'views_per_post' | 'orders_per_1k_views'; minPosts: number; tolerance: number; ageWindowHours?: [number, number]; minPostsPerStratum?: number }
export interface StratumResult { stratum: string; candidate: { posts: number; value: number | null }; baseline: { posts: number; value: number | null } }
/**
 * canary → active from MEASURED outcomes only, controlled for confounders (Directive follow-up):
 *  - strata = product × account × platform × market (from the signed manifest); only strata where BOTH versions have enough posts
 *    are compared — different products/accounts/audiences are never compared with each other;
 *  - post age is fixed: the first view snapshot inside [24 h, 72 h] after verification (no "latest" snapshots of older posts), and
 *    orders count only inside [verified, verified + 72 h] — older posts cannot accumulate more orders;
 *  - robustness: per-stratum value is the MEDIAN views per post (one outlier cannot flip a decision); default ≥ 3 posts per side per stratum;
 *  - per-stratum ratios are pooled by the smaller sample (weights), and the result is labelled ASSOCIATIONAL: attributing commercial
 *    success to a prompt change needs a randomized assignment experiment, which this function never claims.
 */
export async function decideActivation(pool: Pool, tenant: Scope, canaryId: string, rule: OutcomeRule): Promise<{ activate: boolean; reasons: string[]; strata: StratumResult[]; pooledRatio: number | null; causal: false }> {
  const [h0, h1] = rule.ageWindowHours ?? [24, 72]; const minS = rule.minPostsPerStratum ?? 3;
  return withScope(pool, tenant, async c => {
    const v = (await c.query(`SELECT family, status FROM oge.prompt_versions WHERE id=$1`, [canaryId])).rows[0];
    const reasons: string[] = [];
    if (v?.status !== 'canary') reasons.push(`wrong_state:${v?.status}`);
    const measure = async (vid: string) => {
      const rows = (await c.query(`SELECT concat_ws('|', pm.canonical::jsonb->>'productId', pm.canonical::jsonb->>'accountId', pm.canonical::jsonb->>'platform', pm.canonical::jsonb->>'marketId') AS stratum,
          (SELECT s.value FROM oge.post_snapshots s WHERE s.external_id = p.remote_id AND s.metric = 'views' AND s.value IS NOT NULL
             AND s.observed_at >= p.verified_at + ($2 || ' hours')::interval AND s.observed_at <= p.verified_at + ($3 || ' hours')::interval ORDER BY s.observed_at LIMIT 1) AS views,
          (SELECT count(*) FROM oge.orders o WHERE o.attributed_publication_id = p.id AND o.financial_status IN ('paid','partially_refunded') AND o.cancelled_at IS NULL AND NOT o.is_test
             AND o.ordered_at >= p.verified_at AND o.ordered_at <= p.verified_at + ($3 || ' hours')::interval) AS orders
        FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id = p.manifest_id
        WHERE p.prompt_version_id = $1 AND p.state IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED') AND p.verified_at IS NOT NULL`, [vid, String(h0), String(h1)])).rows.filter(r => r.views !== null);
      const by = new Map<string, { posts: number; views: number; orders: number; perPost: number[] }>();
      for (const r of rows) { const x = by.get(r.stratum) ?? { posts: 0, views: 0, orders: 0, perPost: [] }; x.posts++; x.views += Number(r.views); x.orders += Number(r.orders); x.perPost.push(Number(r.views)); by.set(r.stratum, x); }
      return by;
    };
    const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
    const val = (x: { posts: number; views: number; orders: number; perPost: number[] }) => rule.metric === 'views_per_post' ? median(x.perPost) : x.views > 0 ? x.orders * 1000 / x.views : null;
    const cand = await measure(canaryId);
    const act = v ? (await c.query(`SELECT id FROM oge.prompt_versions WHERE family=$1 AND status='active'`, [v.family])).rows[0] : null;
    const base = act ? await measure(act.id) : new Map();
    const strata: StratumResult[] = []; let wsum = 0, wr = 0;
    for (const [k, cx] of cand) {
      const bx = base.get(k); const cv = val(cx), bv = bx ? val(bx) : null;
      strata.push({ stratum: k, candidate: { posts: cx.posts, value: cv }, baseline: { posts: bx?.posts ?? 0, value: bv } });
      if (bx && cx.posts >= minS && bx.posts >= minS && cv !== null && bv !== null && bv > 0) { const w = Math.min(cx.posts, bx.posts); wsum += w; wr += w * (cv / bv); }
    }
    const compared = strata.filter(s => s.candidate.posts >= minS && s.baseline.posts >= minS).reduce((a, s) => a + s.candidate.posts, 0);
    const pooled = wsum > 0 ? wr / wsum : null;
    if (act && pooled === null) reasons.push('no_comparable_strata');
    if (compared < rule.minPosts) reasons.push(`insufficient_comparable_posts:${compared}<${rule.minPosts}`);
    if (pooled !== null && pooled < 1 - rule.tolerance) reasons.push(`outcome_worse:${rule.metric}`);
    return { activate: reasons.length === 0, reasons, strata, pooledRatio: pooled, causal: false as const };
  });
}

/** Enforced promotion paths (second review): canary/active are reachable ONLY through the decide functions. */
export async function startBenchmark(pool: Pool, tenant: Scope, id: string) { await setStatus(pool, tenant, id, 'benchmarking'); }
export async function promoteToCanary(pool: Pool, tenant: Scope, id: string, rule: PromotionRule) {
  const d = await decideCanary(pool, tenant, id, rule); if (!d.promote) throw new LabError('promotion_refused', d.reasons.join(',')); await setStatus(pool, tenant, id, 'canary'); return d;
}
export async function activate(pool: Pool, tenant: Scope, id: string, rule: OutcomeRule) {
  const d = await decideActivation(pool, tenant, id, rule); if (!d.activate) throw new LabError('activation_refused', d.reasons.join(',')); await setStatus(pool, tenant, id, 'active'); return d;
}
/** First version of a family that never had an active version: becomes the baseline (recorded as such in audit). */
export async function bootstrapBaseline(pool: Pool, tenant: Scope, id: string) {
  await withScope(pool, tenant, async c => {
    const fam = (await c.query(`SELECT family FROM oge.prompt_versions WHERE id=$1`, [id])).rows[0]?.family;
    const had = (await c.query(`SELECT 1 FROM oge.prompt_versions WHERE family=$1 AND status IN ('canary','active','retired','rolled_back') LIMIT 1`, [fam])).rowCount;
    if (had) throw new LabError('baseline_exists', 'family already has a promotion history');
    await c.query(`INSERT INTO oge.audit_events(tenant_id, actor, action, object_type, object_id, detail) VALUES ($1,'prompt-lab','prompt.bootstrap_baseline','prompt_version',$2,'{}')`, [tenant.tenantId, id]);
  });
  for (const s of ['benchmarking', 'canary', 'active'] as const) await setStatus(pool, tenant, id, s);
}
/** Low-level status move: retire / roll back only from outside; canary/active go through the gates above. */
export async function retireOrRollback(pool: Pool, tenant: Scope, id: string, to: 'retired' | 'rolled_back') { await setStatus(pool, tenant, id, to); }
async function setStatus(pool: Pool, tenant: Scope, id: string, to: 'benchmarking' | 'canary' | 'active' | 'retired' | 'rolled_back'): Promise<void> {
  await withScope(pool, tenant, async c => {
    if (to === 'active') { // the previous active version of the family retires in the same transaction
      const fam = (await c.query(`SELECT family FROM oge.prompt_versions WHERE id=$1`, [id])).rows[0]?.family;
      await c.query(`UPDATE oge.prompt_versions SET status='retired' WHERE family=$1 AND status='active'`, [fam]);
    }
    const r = await c.query(`UPDATE oge.prompt_versions SET status=$2 WHERE id=$1`, [id, to]);
    if (r.rowCount !== 1) throw new LabError('not_found', id);
  });
}
