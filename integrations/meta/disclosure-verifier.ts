/**
 * AI-disclosure verification for platforms whose label cannot be read back by the publishing API (Directive 003 §2; Facebook
 * Reels `is_ai_generated` is request-only, ADR-016). The label is ALWAYS requested; this module only decides whether OGE can
 * confirm it automatically.
 * Routes (both compliant, no login bypass, no personal browser profile):
 *  - 'graph_field': an official Graph field that exposes the label — to be discovered in the authorized live pilot (B4).
 *  - 'public_page_render': the PUBLIC reel page rendered by a dedicated, logged-out OGE browser profile; the visible label text
 *    (patterns recorded from the pilot, per locale) is detected. Rendering is injected (Playwright profile under daten/, B4).
 * Each check stores evidence (snapshot hash, page id, reel id, API version). A route becomes 'validated' only after N consecutive
 * pilot checks where the verifier agreed with human confirmation; any disagreement suspends it → exception review.
 */
import crypto from 'node:crypto';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';

export type Presence = 'present' | 'absent' | 'unknown';
export interface RenderResult { finalUrl: string; visibleText: string; snapshot: Buffer }
export interface VerifierConfig { route: 'graph_field' | 'public_page_render'; apiVersion: string; policyVersion: number; labelPatterns: RegExp[];
  render?: (publicUrl: string) => Promise<RenderResult>; readGraphField?: (remoteId: string) => Promise<boolean | null>;
  /** Initial calibration settings — not proof of permanent reliability. */
  validityDays?: number; auditSamplePercent?: number }

export async function detect(cfg: VerifierConfig, t: { pageId: string; remoteId: string; publicUrl: string }): Promise<{ result: Presence; evidenceSha256: string; observedLabel: string | null }> {
  if (cfg.route === 'graph_field') {
    if (!cfg.readGraphField) return { result: 'unknown', evidenceSha256: sha(''), observedLabel: null };
    const v = await cfg.readGraphField(t.remoteId);
    return { result: v === null ? 'unknown' : v ? 'present' : 'absent', evidenceSha256: sha(`${t.remoteId}:${v}`), observedLabel: v === null ? null : String(v) };
  }
  if (!cfg.render || cfg.labelPatterns.length === 0) return { result: 'unknown', evidenceSha256: sha(''), observedLabel: null }; // no patterns until the pilot
  const r = await cfg.render(t.publicUrl);
  const host = new URL(r.finalUrl).hostname;
  if (!/(^|\.)facebook\.com$/.test(host) || !r.finalUrl.includes(t.remoteId)) return { result: 'unknown', evidenceSha256: sha(r.snapshot), observedLabel: null }; // redirected / login wall
  const hit = cfg.labelPatterns.map(p => r.visibleText.match(p)?.[0]).find(Boolean) ?? null;
  return { result: hit ? 'present' : 'absent', evidenceSha256: sha(r.snapshot), observedLabel: hit };
}
/** Deterministic spot-check sample: these posts always go to human review even on a validated route. */
export const auditSampled = (remoteId: string, percent: number) => parseInt(crypto.createHash('sha256').update(remoteId).digest('hex').slice(0, 8), 16) % 100 < percent;
const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');

async function routeRow(pool: Pool, tenant: Scope, cfg: VerifierConfig, platform: string) {
  return withScope(pool, tenant, async c => {
    await c.query(`INSERT INTO oge.disclosure_routes(tenant_id, platform, route, api_version, policy_version) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [tenant.tenantId, platform, cfg.route, cfg.apiVersion, cfg.policyVersion]);
    return (await c.query(`SELECT * FROM oge.disclosure_routes WHERE platform=$1 AND route=$2 AND api_version=$3 AND policy_version=$4`, [platform, cfg.route, cfg.apiVersion, cfg.policyVersion])).rows[0];
  });
}

/** Pilot step: run the verifier AND record the human's own observation; updates the route's validation state. */
export async function pilotCheck(pool: Pool, tenant: Scope, cfg: VerifierConfig, t: { platform: string; pageId: string; remoteId: string; publicUrl: string; publicationId?: string | null; humanSaw: 'present' | 'absent' }) {
  if (tenant.brandId) throw new Error('pilot validation is an operator (tenant) activity');
  const route = await routeRow(pool, tenant, cfg, t.platform);
  const d = await detect(cfg, t);
  const agree = d.result === t.humanSaw;
  return withScope(pool, tenant, async c => {
    await c.query(`INSERT INTO oge.disclosure_checks(tenant_id, route_id, publication_id, page_id, remote_id, api_version, verifier_result, human_result, evidence_sha256, observed_label) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [tenant.tenantId, route.id, t.publicationId ?? null, t.pageId, t.remoteId, cfg.apiVersion, d.result, t.humanSaw, d.evidenceSha256, d.observedLabel]);
    const r = (await c.query(`UPDATE oge.disclosure_routes SET consecutive_agreements = CASE WHEN $2 THEN consecutive_agreements + 1 ELSE 0 END,
        disagreements = disagreements + CASE WHEN $2 THEN 0 ELSE 1 END,
        status = CASE WHEN NOT $2 THEN 'suspended' WHEN status <> 'suspended' AND consecutive_agreements + 1 >= required_agreements THEN 'validated' ELSE status END,
        validated_at = CASE WHEN $2 AND status = 'unvalidated' AND consecutive_agreements + 1 >= required_agreements THEN now() ELSE validated_at END, updated_at = now()
      WHERE id=$1 RETURNING status, consecutive_agreements, disagreements`, [route.id, agree])).rows[0];
    return { verifier: d.result, agree, route: r };
  });
}

/**
 * Production step (used by reconcile for request-only labels): returns `true` only on a VALIDATED route with a 'present'
 * observation; anything else (unvalidated/suspended route, absent, unknown, login wall) → null = exception review.
 */
export async function verifyForAutoCompletion(pool: Pool, tenant: Scope, cfg: VerifierConfig, t: { platform: string; pageId: string; remoteId: string; publicUrl: string; publicationId?: string | null }): Promise<boolean | null> {
  const route = await routeRow(pool, { tenantId: tenant.tenantId }, cfg, t.platform);
  if (route.status !== 'validated') return null;
  // Validation is not permanent: it expires (platforms change UI/labels) → re-pilot required.
  if (!route.validated_at || Date.now() - new Date(route.validated_at).getTime() > (cfg.validityDays ?? 30) * 86_400_000) {
    // expired → back to 'unvalidated' with a fresh agreement count, so a new pilot series can re-validate it
    await withScope(pool, { tenantId: tenant.tenantId }, c => c.query(`UPDATE oge.disclosure_routes SET status='unvalidated', consecutive_agreements=0, validated_at=NULL, updated_at=now() WHERE id=$1 AND status='validated'`, [route.id]));
    return null;
  }
  // Ongoing calibration: a deterministic sample of auto-verifiable posts still goes to human spot-check (disagreements suspend).
  if (auditSampled(t.remoteId, cfg.auditSamplePercent ?? 10)) return null;
  const d = await detect(cfg, t);
  await withScope(pool, { tenantId: tenant.tenantId }, c => c.query(`INSERT INTO oge.disclosure_checks(tenant_id, route_id, publication_id, page_id, remote_id, api_version, verifier_result, evidence_sha256, observed_label) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [tenant.tenantId, route.id, t.publicationId ?? null, t.pageId, t.remoteId, cfg.apiVersion, d.result, d.evidenceSha256, d.observedLabel]));
  return d.result === 'present' ? true : null;
}
