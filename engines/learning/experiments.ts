/**
 * Controlled experiments + lessons (pre-live §10). Learning = randomized comparison with a pre-registered design, not data
 * accumulation. Rules:
 *  - Assignment is RANDOMIZED and deterministic (hash(seed, unit)) and recorded BEFORE the unit is produced/published, stratified
 *    by the experiment's strata keys (e.g. platform × account) so arms are compared within the same context.
 *  - Outcomes are read from the DB at a fixed post age (views/completion at 48 h, orders at 72 h) — never caller-supplied.
 *  - Decision = within-stratum differences pooled by inverse variance; 95 % CI; "treatment_better" only if the CI excludes 0 in
 *    the right direction AND each arm has ≥ min units; otherwise no_detectable_difference / insufficient_data. Only then may a
 *    lesson be "established" (DB-enforced), and only such a lesson may be called causal.
 *  - Lessons expire; rollback: a promoted change whose guardrail metric regresses in a later monitoring window is rolled back.
 */
import crypto from 'node:crypto';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';

export type Metric = 'views_48h' | 'completion_rate_48h' | 'orders_per_1k_views_72h' | 'shares_per_1k_views_48h' | 'comments_per_1k_views_48h' | 'saves_per_1k_views_48h';
/** ENG-01 engagement rates: count of the action at the 48 h snapshot per 1,000 views at the same snapshot (rate, so reach does not mask it). */
const RATE: Partial<Record<Metric, string>> = { shares_per_1k_views_48h: 'shares', comments_per_1k_views_48h: 'comments', saves_per_1k_views_48h: 'saves' };
export interface Design { hypothesis: string; variable: 'prompt_version' | 'hook_family' | 'edit_style' | 'posting_window' | 'caption_style' | 'music' | 'cta' | 'content_format' | 'engagement_mechanic' | 'content_objective'; arms: string[]; controlArm: string; primaryMetric: Metric; guardrailMetric?: Metric; strataKeys?: string[]; minUnitsPerArm: number; createdBy: string; evidenceRefs?: unknown[] }
type BScope = Scope & { brandId: string };

export async function designExperiment(pool: Pool, scope: BScope, d: Design): Promise<string> {
  if (!d.arms.includes(d.controlArm) || new Set(d.arms).size !== d.arms.length) throw new Error('arms must be unique and include the control');
  return withScope(pool, scope, async c => (await c.query(`INSERT INTO oge.experiments(tenant_id, brand_id, hypothesis, variable, arms, control_arm, primary_metric, guardrail_metric, strata_keys, min_units_per_arm, seed, created_by, evidence_refs)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`, [scope.tenantId, scope.brandId, d.hypothesis, d.variable, JSON.stringify(d.arms), d.controlArm, d.primaryMetric, d.guardrailMetric ?? null,
    d.strataKeys ?? ['platform', 'account'], d.minUnitsPerArm, crypto.randomBytes(16).toString('hex'), d.createdBy, JSON.stringify(d.evidenceRefs ?? [])])).rows[0].id);
}
export const startExperiment = (pool: Pool, scope: BScope, id: string) => withScope(pool, scope, c => c.query(`UPDATE oge.experiments SET status='running' WHERE id=$1 AND status='designed'`, [id]));

/** Randomized, stratum-balanced assignment: within a stratum, units are dealt to arms in a seeded random order (blocked
 *  randomization), so arms stay balanced per stratum. Idempotent per unit. */
export async function assign(pool: Pool, scope: BScope, experimentId: string, unitKey: string, stratumValues: Record<string, string>): Promise<string> {
  return withScope(pool, scope, async c => {
    const e = (await c.query(`SELECT arms, seed, strata_keys, status FROM oge.experiments WHERE id=$1 FOR UPDATE`, [experimentId])).rows[0];
    if (!e || e.status !== 'running') throw new Error('experiment not running');
    const prior = (await c.query(`SELECT arm FROM oge.experiment_assignments WHERE experiment_id=$1 AND unit_key=$2`, [experimentId, unitKey])).rows[0];
    if (prior) return prior.arm as string;
    const stratum = (e.strata_keys as string[]).map(k => `${k}=${stratumValues[k] ?? '?'}`).join('|');
    const n = (await c.query(`SELECT count(*)::int n FROM oge.experiment_assignments WHERE experiment_id=$1 AND stratum=$2`, [experimentId, stratum])).rows[0].n as number;
    const arms = e.arms as string[]; const block = Math.floor(n / arms.length);
    // seeded permutation of the arms for this block
    const order = [...arms].sort((a, b) => h(`${e.seed}|${stratum}|${block}|${a}`).localeCompare(h(`${e.seed}|${stratum}|${block}|${b}`)));
    const arm = order[n % arms.length]!;
    await c.query(`INSERT INTO oge.experiment_assignments(tenant_id, brand_id, experiment_id, unit_key, arm, stratum) VALUES ($1,$2,$3,$4,$5,$6)`, [scope.tenantId, scope.brandId, experimentId, unitKey, arm, stratum]);
    return arm;
  });
}
const h = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const linkPublication = (pool: Pool, scope: BScope, experimentId: string, unitKey: string, publicationId: string) =>
  withScope(pool, scope, c => c.query(`UPDATE oge.experiment_assignments SET publication_id=$3 WHERE experiment_id=$1 AND unit_key=$2 AND publication_id IS NULL`, [experimentId, unitKey, publicationId]));

/** Fixed-age outcome per assigned unit, measured from DB records only. null = not yet measurable (too young / not exposed). */
async function outcomes(c: import('../../infrastructure/database/db.js').Client, experimentId: string, metric: Metric) {
  const rate = RATE[metric];
  const [hrs, m] = metric === 'orders_per_1k_views_72h' ? [72, 'orders'] : metric === 'completion_rate_48h' ? [48, 'completion_rate'] : rate ? [48, rate] : [48, 'views'];
  const rows = (await c.query(`SELECT a.arm, a.stratum, p.verified_at,
      (SELECT s.value FROM oge.post_snapshots s WHERE s.external_id=p.remote_id AND s.metric=$3 AND s.value IS NOT NULL AND s.observed_at BETWEEN p.verified_at + ($2 || ' hours')::interval - interval '12 hours' AND p.verified_at + ($2 || ' hours')::interval + interval '12 hours' ORDER BY abs(extract(epoch FROM s.observed_at - (p.verified_at + ($2 || ' hours')::interval))) LIMIT 1) AS v,
      (SELECT s.value FROM oge.post_snapshots s WHERE s.external_id=p.remote_id AND s.metric='views' AND s.value IS NOT NULL AND s.observed_at BETWEEN p.verified_at + ($2 || ' hours')::interval - interval '12 hours' AND p.verified_at + ($2 || ' hours')::interval + interval '12 hours' ORDER BY abs(extract(epoch FROM s.observed_at - (p.verified_at + ($2 || ' hours')::interval))) LIMIT 1) AS views,
      (SELECT count(*) FROM oge.orders o WHERE o.attributed_publication_id=p.id AND o.financial_status IN ('paid','partially_refunded') AND o.cancelled_at IS NULL AND NOT o.is_test AND o.ordered_at BETWEEN p.verified_at AND p.verified_at + ($2 || ' hours')::interval) AS orders
    FROM oge.experiment_assignments a JOIN oge.publications p ON p.id=a.publication_id
    WHERE a.experiment_id=$1 AND p.state IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED') AND p.verified_at IS NOT NULL`, [experimentId, String(hrs), m === 'orders' ? 'views' : m])).rows;
  return rows.map(r => ({ arm: r.arm as string, stratum: r.stratum as string,
    y: m === 'orders' ? (r.views && Number(r.views) > 0 ? Number(r.orders) * 1000 / Number(r.views) : null)
      : rate ? (r.v === null || !r.views || Number(r.views) <= 0 ? null : Number(r.v) * 1000 / Number(r.views)) : r.v === null ? null : Number(r.v) / (m === 'completion_rate' ? 10_000 : 1) }))
    .filter(r => r.y !== null) as { arm: string; stratum: string; y: number }[];
}

export interface Analysis { decision: 'treatment_better' | 'no_detectable_difference' | 'treatment_worse' | 'insufficient_data'; arm: string; effect: number | null; ci95: [number, number] | null; relative: number | null; unitsPerArm: Record<string, number>; strataUsed: number; causal: boolean }

/** Inverse-variance pooled within-stratum mean difference (treatment − control) on log1p scale for views (heavy tails). */
export function analyze(rows: { arm: string; stratum: string; y: number }[], control: string, treatment: string, minUnits: number, metric: Metric): Analysis {
  const tf = (y: number) => metric === 'views_48h' ? Math.log1p(y) : y;
  const units: Record<string, number> = {}; for (const r of rows) units[r.arm] = (units[r.arm] ?? 0) + 1;
  const strata = new Map<string, { c: number[]; t: number[] }>();
  for (const r of rows) { if (r.arm !== control && r.arm !== treatment) continue; const s = strata.get(r.stratum) ?? { c: [], t: [] }; (r.arm === control ? s.c : s.t).push(tf(r.y)); strata.set(r.stratum, s); }
  const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  const vr = (a: number[]) => { const m = mean(a); return a.reduce((x, y) => x + (y - m) ** 2, 0) / Math.max(1, a.length - 1); };
  let wsum = 0, wd = 0, used = 0;
  for (const s of strata.values()) {
    if (s.c.length < 2 || s.t.length < 2) continue;
    const se2 = vr(s.c) / s.c.length + vr(s.t) / s.t.length; const w = 1 / Math.max(se2, 1e-9);
    wsum += w; wd += w * (mean(s.t) - mean(s.c)); used++;
  }
  const base = { arm: treatment, unitsPerArm: units, strataUsed: used };
  if ((units[control] ?? 0) < minUnits || (units[treatment] ?? 0) < minUnits || wsum === 0) return { ...base, decision: 'insufficient_data', effect: null, ci95: null, relative: null, causal: false };
  const d = wd / wsum, se = Math.sqrt(1 / wsum), ci: [number, number] = [d - 1.96 * se, d + 1.96 * se];
  const decision = ci[0] > 0 ? 'treatment_better' : ci[1] < 0 ? 'treatment_worse' : 'no_detectable_difference';
  return { ...base, decision, effect: d, ci95: ci, relative: metric === 'views_48h' ? Math.expm1(d) : null, causal: decision !== 'no_detectable_difference' };
}

/** Concludes when every arm has enough measured units; records the result. Lessons are created separately and DB-checked. */
export async function evaluateExperiment(pool: Pool, scope: BScope, experimentId: string, o: { conclude?: boolean } = {}): Promise<Analysis[]> {
  return withScope(pool, scope, async c => {
    const e = (await c.query(`SELECT * FROM oge.experiments WHERE id=$1`, [experimentId])).rows[0];
    if (!e) throw new Error('experiment not visible');
    const rows = await outcomes(c, experimentId, e.primary_metric);
    const res = (e.arms as string[]).filter(a => a !== e.control_arm).map(t => analyze(rows, e.control_arm, t, e.min_units_per_arm, e.primary_metric));
    if (o.conclude && e.status === 'running' && res.every(r => r.decision !== 'insufficient_data')) {
      const best = res.find(r => r.decision === 'treatment_better') ?? res.find(r => r.decision === 'treatment_worse') ?? res[0]!;
      await c.query(`UPDATE oge.experiments SET status='concluded', decision=$2, result=$3, concluded_at=now() WHERE id=$1`, [experimentId, best.decision, JSON.stringify(res)]);
    }
    return res;
  });
}

/** Writes a lesson. 'established'/'refuted' require a concluded experiment (DB trigger); everything else is a hypothesis. */
export async function recordLesson(pool: Pool, scope: BScope, l: { statement: string; status: 'hypothesis' | 'established' | 'refuted'; experimentId?: string; scope?: Record<string, unknown>; effect?: unknown; validDays: number; supersedes?: string }) {
  return withScope(pool, scope, async c => {
    const id = (await c.query(`INSERT INTO oge.lessons(tenant_id, brand_id, statement, status, experiment_id, scope, effect, supersedes, valid_until) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + ($9 || ' days')::interval) RETURNING id`,
      [scope.tenantId, scope.brandId, l.statement, l.status, l.experimentId ?? null, JSON.stringify(l.scope ?? {}), l.effect === undefined ? null : JSON.stringify(l.effect), l.supersedes ?? null, String(l.validDays)])).rows[0].id as string;
    if (l.supersedes) await c.query(`UPDATE oge.lessons SET status='superseded' WHERE id=$1`, [l.supersedes]);
    return id;
  });
}

/** Lessons usable for planning: unexpired, not superseded; established ones first. Expired lessons are marked as such. */
export async function activeLessons(pool: Pool, scope: BScope) {
  return withScope(pool, scope, async c => {
    await c.query(`UPDATE oge.lessons SET status='expired' WHERE status IN ('hypothesis','established') AND valid_until <= now()`);
    return (await c.query(`SELECT id, statement, status, experiment_id, effect FROM oge.lessons WHERE status IN ('hypothesis','established') ORDER BY (status='established') DESC, created_at DESC`)).rows;
  });
}

/** Post-promotion monitoring: if the guardrail metric of the promoted arm drops below the control-era baseline by more than
 *  `tolerance` (relative, median of measured units in the window), the experiment is rolled back and its lesson refuted. */
export async function monitorAndRollback(pool: Pool, scope: BScope, experimentId: string, recent: number[], baseline: number[], tolerance = 0.15): Promise<'ok' | 'rolled_back' | 'insufficient'> {
  if (recent.length < 5 || baseline.length < 5) return 'insufficient';
  const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
  if (med(recent) >= med(baseline) * (1 - tolerance)) return 'ok';
  await withScope(pool, scope, async c => {
    await c.query(`UPDATE oge.experiments SET status='rolled_back' WHERE id=$1 AND status='concluded'`, [experimentId]);
    await c.query(`UPDATE oge.lessons SET status='superseded' WHERE experiment_id=$1 AND status='established'`, [experimentId]);
  });
  return 'rolled_back';
}
