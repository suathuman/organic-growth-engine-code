/**
 * O9 owner-delegated release approver — a PRINCIPAL like approver.ts, not a bypass. It signs a release_approval_request ONLY when all hold:
 *  1. a recorded owner delegation exists for THIS principal and brand: permission scope operation 'approve_release' (A2), unrevoked, unexpired,
 *     covering the manifest's market and provider (apps/operator/release-delegation.ts; operator-only, 0041);
 *  2. the brief's creative passed the critic (latest `creative.draft` audit record, pass=true) AND the hard creative gates re-run now on the stored
 *     draft with the brand's CURRENT owner rules (AI result shots labelled + disclosed + not framed as real; no price; effect beat);
 *  3. an AI-disclosed draft goes out with `disclosures.synthetic = true` in the manifest (preflight also denies an undisclosed synthetic asset);
 *  3b. a draft with AI result shots: the rendered asset (the CAS bytes being signed) shows the burned-in "Dramatisation" plate at every AI-shot
 *     span the renderer recorded — re-verified here from decoded frames, not taken from a worker flag;
 *  4. the preflight preview is READY (HOLD / ASSISTED / DENIED stay for the owner) — signApprovalRequest then re-runs the FULL preflight with the
 *     real approval in one transaction and rolls back on any denial.
 * The key and the role are the boundary: the caller passes this principal's Ed25519 private key (registered via scripts/approver.ts register) and an
 * oge_approver pool. Anything not approved stays open for the owner (never declined here).
 */
import type crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readVerified } from '../../infrastructure/storage/cas.js';
import { verifyBurnedLabel, type LabelMeta, type LabelVerdict } from '../../engines/editing/label.js';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { creativeGates, isEffectShot, type CreativeRules, type Draft } from '../../engines/creative-intelligence/creative-critic.js';
import { creativeRulesOf, parseOwnerOverrides } from '../../engines/planning/owner-overrides.js';
import { RELEASE_DELEGATION_OPERATION } from '../operator/release-delegation.js';
import { listApprovalRequests, reviewApprovalRequest, signApprovalRequest, type ApprovalReview } from './approver.js';

export interface DelegationRow { id: string; markets: string[]; allowed_providers: string[]; autonomy_class: string; expires_at: Date; revoked_at: Date | null; rate_limit_per_day?: number | null }
export interface CriticRecord { pass: boolean; draft: Draft | null }
export interface DelegatedVerdict { approve: boolean; reasons: string[] }

/** Pure decision (all inputs read by the caller from the DB). */
export function evaluateDelegatedRelease(i: { delegation: DelegationRow | null; review: Pick<ApprovalReview, 'manifest' | 'preflight'>; critic: CriticRecord | null; rules: CreativeRules; now: Date; labelRenderVerified?: boolean }): DelegatedVerdict {
  const r: string[] = []; const m = i.review.manifest;
  const dl = i.delegation;
  if (!dl) r.push('no_owner_delegation');
  else {
    if (dl.autonomy_class !== 'A2') r.push('delegation_not_A2');
    if (dl.revoked_at) r.push('delegation_revoked'); if (dl.expires_at.getTime() <= i.now.getTime()) r.push('delegation_expired');
    if (!dl.markets.includes(m.marketId)) r.push('market_outside_delegation'); if (!dl.allowed_providers.includes(m.provider)) r.push('provider_outside_delegation');
  }
  if (!i.critic) r.push('no_critic_record'); else {
    if (!i.critic.pass) r.push('critic_not_passed');
    if (!i.critic.draft) r.push('no_stored_draft');
    else {
      const blocks = creativeGates(i.critic.draft, i.rules, { assumeSynthetic: m.disclosures.synthetic === true }).filter(f => f.severity === 'block'); for (const b of blocks) r.push(`gate:${b.code}`);
      if (i.critic.draft.disclosure?.aiGenerated === true && m.disclosures.synthetic !== true) r.push('ai_disclosure_missing_in_manifest');
      // the "Dramatisation" plate must be IN THE PIXELS of the asset being signed: the caller decodes the exact CAS bytes of manifest.assetSha256 and
      // checks the plate at every AI-shot span recorded by the renderer (engines/editing/label.ts verifyBurnedLabel); anything else goes to the owner.
      if (i.critic.draft.shots.some(isEffectShot) && i.labelRenderVerified !== true) r.push('effect_label_render_unverified');
    }
  }
  if (i.review.preflight.decision !== 'READY') r.push(`preflight_${i.review.preflight.decision}`);
  return { approve: r.length === 0, reasons: r };
}

export interface DelegatedRun { jobId: string; approved: boolean; reasons: string[]; approvalId?: string }
/** One pass over the open requests. `pool` must be an oge_approver pool; `privateKey` is this principal's registered key. */
export async function runDelegatedApprover(pool: Pool, tenant: { tenantId: string }, a: { principal: string; privateKey: crypto.KeyObject; now?: Date; casRoot?: string; limit?: number }): Promise<DelegatedRun[]> {
  const now = a.now ?? new Date(); const out: DelegatedRun[] = [];
  for (const req of await listApprovalRequests(pool, tenant, a.limit ?? 50)) {
    const S = { tenantId: tenant.tenantId, brandId: req.brandId };
    let review: ApprovalReview;
    try { review = await reviewApprovalRequest(pool, tenant, req.jobId, now, a.casRoot); } catch (e) { out.push({ jobId: req.jobId, approved: false, reasons: [`review_failed:${(e as Error).message.slice(0, 80)}`] }); continue; }
    const ctx = await withScope(pool, S, async c => {
      const briefId = (await c.query(`SELECT creative_brief_id FROM oge.publications WHERE id=$1`, [req.publicationId])).rows[0]?.creative_brief_id as string | undefined;
      const rec = briefId ? (await c.query(`SELECT detail FROM oge.audit_events WHERE action='creative.draft' AND object_id=$1 ORDER BY id DESC LIMIT 1`, [briefId])).rows[0]?.detail : undefined;
      const delegation = (await c.query(`SELECT id, markets, allowed_providers, autonomy_class, expires_at, revoked_at, rate_limit_per_day FROM oge.permission_scopes WHERE brand_id=$1 AND operation=$2 AND principal=$3 AND revoked_at IS NULL AND expires_at > $4 ORDER BY created_at DESC LIMIT 1`,
        [req.brandId, RELEASE_DELEGATION_OPERATION, a.principal, now])).rows[0] as DelegationRow | undefined;
      const ov = parseOwnerOverrides((await c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.owner_overrides' ORDER BY at DESC, id DESC LIMIT 1`)).rows[0]?.detail ?? null);
      const usedToday = delegation?.rate_limit_per_day ? (await c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action='release.delegated_approval' AND detail->>'delegationScopeId'=$1 AND at > $2`, [delegation.id, new Date(now.getTime() - 86_400_000)])).rows[0].n as number : 0;
      return { usedToday, briefId, critic: rec ? { pass: rec.critique?.pass === true, draft: (rec.draft ?? null) as Draft | null } : null, delegation: delegation ?? null,
        rules: creativeRulesOf(ov) };
    });
    let labelCheck: LabelVerdict | null = null;
    if (ctx.critic?.draft?.shots.some(isEffectShot)) {
      const sha = review.manifest.assetSha256;
      const rec = await withScope(pool, S, async c => (await c.query(`SELECT detail FROM oge.audit_events WHERE action='production.edit_assembled' AND detail->>'assetSha256'=$1 ORDER BY id DESC LIMIT 1`, [sha])).rows[0]?.detail);
      labelCheck = await verifyAssetLabel(S, sha, (rec?.label ?? null) as LabelMeta | null, a.casRoot);
    }
    const v = evaluateDelegatedRelease({ delegation: ctx.delegation, review, critic: ctx.critic, rules: ctx.rules, now, labelRenderVerified: labelCheck?.ok === true });
    if (labelCheck && !labelCheck.ok) v.reasons.push(...labelCheck.reasons.slice(0, 5).map(x => `label:${x}`));
    if (v.approve && ctx.delegation?.rate_limit_per_day && ctx.usedToday >= ctx.delegation.rate_limit_per_day) { v.approve = false; v.reasons.push('delegation_daily_limit_reached'); }   // the owner's ratePerDay
    if (!v.approve) { out.push({ jobId: req.jobId, approved: false, reasons: v.reasons }); continue; }
    try {
      const s = await signApprovalRequest(pool, tenant, req.jobId, { principal: a.principal, privateKey: a.privateKey, expectDigest: review.digest, now, ...(a.casRoot && { casRoot: a.casRoot }) });
      await withScope(pool, S, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'release.delegated_approval','publication_manifest',$4,$5::jsonb)`,
        [S.tenantId, S.brandId, `approver:${a.principal}`, req.manifestId, JSON.stringify({ jobId: req.jobId, approvalId: s.approvalId, delegationScopeId: ctx.delegation!.id, briefId: ctx.briefId })]));
      out.push({ jobId: req.jobId, approved: true, reasons: [], approvalId: s.approvalId });
    } catch (e) { out.push({ jobId: req.jobId, approved: false, reasons: [`sign_refused:${(e as Error).message.slice(0, 120)}`] }); }
  }
  return out;
}

/** Decode the exact CAS bytes of the asset and verify the burned-in plate against the renderer's record (missing record → unverified). */
export async function verifyAssetLabel(S: { tenantId: string; brandId: string }, assetSha256: string, meta: LabelMeta | null, casRoot?: string): Promise<LabelVerdict> {
  if (!meta) return verifyBurnedLabel('', null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-approver-label-'));
  try {
    const f = path.join(dir, 'asset.mp4');
    const root = casRoot ?? (process.env.OGE_CAS_ROOT || undefined);   // same resolution as approver.ts review/sign
    try { fs.writeFileSync(f, root ? readVerified(S.tenantId, S.brandId, assetSha256, root) : readVerified(S.tenantId, S.brandId, assetSha256)); }
    catch (e) { return { ok: false, reasons: [`asset_unreadable:${(e as Error).message.slice(0, 60)}`], samples: [], thresholds: (await verifyBurnedLabel('', null)).thresholds }; }
    return await verifyBurnedLabel(f, meta);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
