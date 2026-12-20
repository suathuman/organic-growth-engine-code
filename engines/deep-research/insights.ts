/**
 * Research -> creative transfer: evidence-linked insights that creative briefs can cite.
 * An insight = mechanism-level pattern + supporting records (research_inventory / trend_signal / research_comment ids of THIS brand)
 * + counter-examples + confidence + expiry. A brief cites it as evidence_refs [{kind:'research_insight', ref:<insight id>}]
 * (accepted by oge.brief_guard since 0023, only while the insight is active and unexpired at creation/approval).
 * Re-deriving the same pattern_key supersedes the previous active insight (history is kept; content is immutable).
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';

export type EvidenceKind = 'research_inventory' | 'trend_signal' | 'research_comment';
export interface EvidenceRef { kind: EvidenceKind; ref: string }
export interface InsightInput { patternKey: string; category: 'outlier_mechanism' | 'content_comparison' | 'comment_demand' | 'sound_trend' | 'geo' | 'competitor'; pattern: string; evidence: EvidenceRef[]; counterExamples?: EvidenceRef[]; confidence: number; ttlDays: number; now: Date; sourceRunId?: string | null }
type Brand = Scope & { brandId: string };
export const insightEvidenceRef = (id: string) => ({ kind: 'research_insight' as const, ref: id });

const dedupe = (xs: EvidenceRef[]) => { const seen = new Set<string>(); return xs.filter(x => { const k = `${x.kind}|${x.ref}`; if (seen.has(k)) return false; seen.add(k); return true; }); };
export async function upsertInsight(pool: Pool, scope: Brand, i: InsightInput): Promise<{ id: string; superseded: string | null; unchanged: boolean }> {
  const evidence = dedupe(i.evidence); if (!evidence.length) throw new Error('an insight needs at least one supporting record');
  if (!(i.confidence >= 0 && i.confidence <= 1)) throw new Error('confidence out of range');
  return withScope(pool, scope, async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`insight:${scope.tenantId}:${scope.brandId}:${i.patternKey}`]);   // concurrent analyses of one brand must not race on the active-pattern index
    const prev = (await c.query(`SELECT id, pattern, evidence_refs, status FROM oge.research_insights WHERE brand_id=$1 AND pattern_key=$2 AND status='active' FOR UPDATE`, [scope.brandId, i.patternKey])).rows[0];
    if (prev && prev.pattern === i.pattern && canonicalJson(prev.evidence_refs) === canonicalJson(evidence)) return { id: prev.id as string, superseded: null, unchanged: true };
    if (prev) await c.query(`UPDATE oge.research_insights SET status='superseded' WHERE id=$1`, [prev.id]);
    const ins = await c.query(`INSERT INTO oge.research_insights(tenant_id, brand_id, pattern_key, category, pattern, evidence_refs, counter_examples, confidence, expires_at, source_run_id, created_at)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11) RETURNING id`, [scope.tenantId, scope.brandId, i.patternKey, i.category, i.pattern, JSON.stringify(evidence), JSON.stringify(dedupe(i.counterExamples ?? [])), i.confidence.toFixed(3), new Date(i.now.getTime() + i.ttlDays * 86_400_000), i.sourceRunId ?? null, i.now]);
    const id = ins.rows[0].id as string; if (prev) await c.query(`UPDATE oge.research_insights SET superseded_by=$2 WHERE id=$1`, [prev.id, id]);
    return { id, superseded: prev?.id ?? null, unchanged: false };
  });
}
export async function expireInsights(pool: Pool, scope: Brand, now: Date): Promise<number> {
  return withScope(pool, scope, async c => (await c.query(`UPDATE oge.research_insights SET status='expired' WHERE brand_id=$1 AND status='active' AND expires_at <= $2`, [scope.brandId, now])).rowCount ?? 0);
}
export async function activeInsights(pool: Pool, scope: Brand, now: Date, o: { category?: string } = {}) {
  return withScope(pool, scope, async c => (await c.query(`SELECT id, pattern_key, category, pattern, evidence_refs, counter_examples, confidence::float8 AS confidence, expires_at FROM oge.research_insights WHERE brand_id=$1 AND status='active' AND expires_at > $2 AND ($3::text IS NULL OR category=$3) ORDER BY confidence DESC, created_at DESC`, [scope.brandId, now, o.category ?? null])).rows);
}
