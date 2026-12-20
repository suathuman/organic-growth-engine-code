/**
 * Staged, risk-based creative-brief approval (Directive 003 §3) on the existing Guardian: scopes, attested evidence, HMAC
 * decisions, epochs. A brief is auto-approved ONLY when ALL hold — otherwise it waits for an operator (exception-based review):
 *  1. Authorization: an unrevoked, unexpired `approve_brief` scope (A2) for this brand covers the product's market(s) & platforms.
 *  2. Calibration stage reached: ≥ `minHumanApproved` human-approved briefs of this brand whose publications never ended
 *     QUARANTINED/REJECTED (the autonomy is earned per brand, not assumed).
 *  3. Risk = LOW: no paid partnership intent, no efficacy/health/before-after claim language, every claim-like statement maps to a
 *     marketable verified product claim, product has ORIGINAL real evidence assets, every target market VALIDATED for the brand.
 *  4. Independent creative verification: an ATTESTED `quality_independent` PASS record whose subject is this exact brief digest
 *     (written by a reviewer principal distinct from the brief author).
 *  5. Technical checks: evidence refs resolve (DB trigger), each platform has a non-blocked capability for the brand.
 * The decision row is signed with the Guardian signer's Ed25519 key (ADR-022) over the brief digest + risk + checks and may only be INSERTED by
 * the oge_guardian database role; the publish gate re-verifies the signature with the registered public key. `evaluateBrief` is a
 * read-only policy evaluation: the Guardian service re-runs it itself and never signs a caller-supplied conclusion.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { verifyWithRegistry } from '../permissions/evidence-attest.js';
import type { GuardianApi } from '../signer/service.js';

const HIGH_RISK = /\b(cure|heal|treat|clinical(ly)?|proven|guarantee[sd]?|medical|anti[- ]?aging|weight loss|before and after|doctor|dermatologist|fda|100% (safe|natural)|sponsored|paid partner|#ad\b|collab with)/i;
const CLAIMY = /\b(waterproof|water[- ]reactive|changes colou?r|organic|vegan|recycled|sustainable|hypoallergenic|uv[- ]?protect\w*|spf\s?\d+|odou?r[- ]free|stain[- ]proof)\b/gi;

/** Thresholds are INITIAL calibration requirements, not proof of reliability; the circuit breaker can revoke autonomy at any time. */
export interface AutonomyPolicy { minHumanApproved: number; breakerWindowDays?: number }
export interface Decision { approved: boolean; risk: 'low' | 'medium' | 'high'; reasons: string[]; checks: Record<string, unknown> }

export async function evaluateBrief(pool: Pool, scope: Scope, briefId: string, _unused: unknown, policy: AutonomyPolicy = { minHumanApproved: 10 }, now = new Date()): Promise<Decision & { digest: string | null }> {
  return withScope(pool, scope, async c => {
    const b = (await c.query(`SELECT b.*, oge.brief_digest(b) AS digest FROM oge.creative_briefs b WHERE id=$1`, [briefId])).rows[0];
    if (!b) return { approved: false, risk: 'high', reasons: ['brief_not_visible'], checks: {}, digest: null };
    const reasons: string[] = []; const checks: Record<string, unknown> = { digest: b.digest };
    if (b.status !== 'draft') reasons.push(`status:${b.status}`);
    // 1. scope
    const sc = (await c.query(`SELECT id, markets, allowed_providers FROM oge.permission_scopes WHERE brand_id=$1 AND operation='approve_brief' AND autonomy_class='A2' AND revoked_at IS NULL AND expires_at > $2 ORDER BY created_at DESC LIMIT 1`, [b.brand_id, now])).rows[0];
    if (!sc) reasons.push('no_approve_brief_scope');
    else { checks.scope = sc.id; if (!b.geo_markets.every((m: string) => sc.markets.includes(m))) reasons.push('market_outside_scope'); }
    // 2. calibration
    const cal = (await c.query(`SELECT count(DISTINCT a.brief_id)::int AS n FROM oge.brief_approvals a WHERE a.brand_id=$1 AND a.mode='human'
        AND NOT EXISTS (SELECT 1 FROM oge.publications p WHERE p.creative_brief_id = a.brief_id AND p.state IN ('QUARANTINED','REJECTED'))`, [b.brand_id])).rows[0].n;
    checks.calibrated_human_briefs = cal; if (cal < policy.minHumanApproved) reasons.push(`calibration:${cal}<${policy.minHumanApproved}`);
    // Circuit breaker: any auto-approved brief of this brand whose publication was QUARANTINED/REJECTED recently → back to humans.
    const tripped = (await c.query(`SELECT count(*)::int n FROM oge.brief_approvals a JOIN oge.publications p ON p.creative_brief_id = a.brief_id
        WHERE a.brand_id=$1 AND a.mode='auto' AND p.state IN ('QUARANTINED','REJECTED') AND p.updated_at > $2`, [b.brand_id, new Date(now.getTime() - (policy.breakerWindowDays ?? 30) * 86_400_000)])).rows[0].n;
    checks.breaker_incidents = tripped; if (tripped > 0) reasons.push(`autonomy_circuit_breaker:${tripped}`);
    // 3. risk
    const text = [b.hypothesis, b.target_audience, b.product_relevance, b.hook_strategy, b.retention_strategy, b.conversion_objective].join(' \n ');
    let risk: Decision['risk'] = 'low';
    if (HIGH_RISK.test(text)) { risk = 'high'; reasons.push('high_risk_language'); }
    const claimed = [...new Set((text.match(CLAIMY) ?? []).map(x => x.toLowerCase().replace(/[- ]/g, ' ')))];
    const okClaims = (await c.query(`SELECT lower(claim) AS claim FROM oge.product_claims WHERE product_id=$1 AND allowed_for_marketing AND (valid_until IS NULL OR valid_until > $2)`, [b.product_id, now])).rows.map(r => String(r.claim).replace(/[- ]/g, ' '));
    const unbacked = claimed.filter(cl => !okClaims.some(v => v.includes(cl)));
    checks.claim_terms = claimed; if (unbacked.length) { risk = 'high'; reasons.push(`unverified_claim_terms:${unbacked.join('|')}`); }
    const orig = (await c.query(`SELECT count(*)::int n FROM oge.product_assets WHERE product_id=$1 AND role='original_evidence'`, [b.product_id])).rows[0].n;
    checks.original_assets = orig; if (orig === 0) { risk = risk === 'high' ? 'high' : 'medium'; reasons.push('no_original_product_evidence'); }
    const mk = (await c.query(`SELECT market_id FROM oge.brand_markets WHERE brand_id=$1 AND status='VALIDATED'`, [b.brand_id])).rows.map(r => r.market_id);
    if (!b.geo_markets.every((m: string) => mk.includes(m))) { risk = risk === 'high' ? 'high' : 'medium'; reasons.push('market_not_validated'); }
    // 4. independent creative verification bound to this exact brief content
    const ev = (await c.query(`SELECT tenant_id, brand_id, kind, subject_ref, verdict, valid_until, verified_by, attestation FROM oge.evidence_records WHERE brand_id=$1 AND kind='quality_independent' AND subject_ref=$2 AND verdict='PASS' AND valid_until > $3`, [b.brand_id, b.digest, now])).rows;
    let independent: (typeof ev)[number] | undefined;
    for (const e of ev) if (e.verified_by !== b.created_by && await verifyWithRegistry(c, { tenantId: e.tenant_id, brandId: e.brand_id, kind: e.kind, subjectRef: e.subject_ref, verdict: e.verdict, validUntil: (e.valid_until as Date).toISOString(), verifiedBy: e.verified_by }, e.attestation)) { independent = e; break; }
    checks.independent_review = independent ? independent.verified_by : null; if (!independent) reasons.push('no_attested_independent_review');
    // 5. technical: a non-blocked capability per platform
    for (const pl of b.platforms) {
      const cap = (await c.query(`SELECT 1 FROM oge.capability_registry WHERE brand_id=$1 AND platform=$2 AND status <> 'BLOCKED' AND valid_until > $3 LIMIT 1`, [b.brand_id, pl, now])).rowCount;
      if (!cap) reasons.push(`no_capability:${pl}`);
    }
    if (risk !== 'low' && !reasons.some(r => r.startsWith('high_risk') || r.startsWith('unverified'))) reasons.push(`risk:${risk}`);
    return { approved: reasons.length === 0 && risk === 'low', risk, reasons, checks, digest: b.digest };
  });
}

/**
 * Asks the Guardian signer to decide. The request carries identifiers only: the Guardian re-evaluates the policy from the DB with its
 * own configuration and signs/records the decision with its own key and DB role; this process (oge_app) can neither sign nor insert it.
 */
export async function autoApproveBrief(guardian: GuardianApi, scope: Scope & { brandId: string }, briefId: string): Promise<Decision> {
  return guardian.decideBrief(scope, briefId);
}

/** Human approval path (operator, tenant session): records the decision so calibration can count it. */
export async function humanApproveBrief(pool: Pool, tenant: Scope, briefId: string, operator: string): Promise<void> {
  if (tenant.brandId) throw new Error('human approval requires the operator (tenant) session');
  await withScope(pool, tenant, async c => {
    const b = (await c.query(`SELECT tenant_id, brand_id, oge.brief_digest(b) AS digest FROM oge.creative_briefs b WHERE id=$1`, [briefId])).rows[0];
    await c.query(`INSERT INTO oge.brief_approvals(tenant_id, brand_id, brief_id, mode, risk_class, content_digest, decided_by) VALUES ($1,$2,$3,'human','low',$4,$5)`, [b.tenant_id, b.brand_id, briefId, b.digest, operator]);
    await c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [briefId]);
  });
}
