import crypto from 'node:crypto';
/**
 * Combined fail-closed publish preflight (spec §12.2). Runs inside the dispatch transaction, immediately before the
 * external side effect. Composes ALL prior audit generations: V4 real bytes + market, V5 route/approval/epoch,
 * brand-bound capability, plus evidence verified by record (never boolean flags — see docs/research/prior-audit-review.md #5).
 *
 * Decision precedence: DENIED > HOLD > ASSISTED > READY. Every failing check is reported (not just the first).
 */
import type { Client } from '../../infrastructure/database/db.js';
import { readVerified, keyFor, DEFAULT_ROOT } from '../../infrastructure/storage/cas.js';
import { verifyWithApprovers, type ApprovalClaims } from '../../guardian/permissions/approval.js';
import { activeStops } from '../../guardian/emergency-stop/stop.js';
import { parseCanonical, sha256, type Manifest } from './manifest.js';
import { PLATFORM_SPECS, isPlatform } from './platforms.js';
import { verifyWithRegistry, verifyEvidenceRow } from '../../guardian/permissions/evidence-attest.js';
import { verifyBriefDecisionWithRegistry } from '../../guardian/signer/decision.js';
import { warmupGate } from '../warmup/store.js';
import { crosspostSubject, tiktokBusinessSubject } from '../../guardian/signer/subjects.js';

export type Decision = 'READY' | 'ASSISTED' | 'HOLD' | 'DENIED';
export interface Finding { level: Exclude<Decision, 'READY'>; code: string }
export interface PreflightResult { decision: Decision; findings: Finding[]; manifest?: Manifest; digest?: string }

export interface PreflightInput {
  publicationId: string; manifestId: string; approvalId: string;
  /** @deprecated ignored since 0031/ADR-022: automatic brief decisions are Ed25519 (registered public key), no symmetric key is trusted any more. */
  signingKey?: Buffer; now?: Date;
  casRoot?: string; maxStalenessMs?: number; jobId?: string | null; campaignId?: string | null;
  /** Paid routes only: the budget reservation that backs this exact effect (review #10). */
  budgetReservationId?: string | null;
  /** ADR-029: dispatch sets this so the warm-up gate appends its `warmup.decision` ledger row; read-only callers (approver) leave it off. */
  recordWarmup?: boolean;
}
/** Normalization for the lexical caption↔claim check: NFKC, lower case, collapsed whitespace. */
// Audit M-4: evasion-resistant normalization — NFKD + strip combining marks (é→e), strip format chars (zero-width, soft
// hyphen, BOM), fold common Cyrillic/Greek homoglyphs to Latin, treat every non-alphanumeric run as one space.
const HOMO: Record<string, string> = { 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ј': 'j', 'ԁ': 'd', 'ӏ': 'l', 'һ': 'h',
  'α': 'a', 'ο': 'o', 'ρ': 'p', 'ν': 'v', 'τ': 't', 'κ': 'k', 'ι': 'i', 'ε': 'e', 'ѵ': 'v', 'ԝ': 'w', 'ɡ': 'g' };
export const normClaimText = (x: string) => x.normalize('NFKD').replace(/\p{M}+/gu, '').replace(/\p{Cf}+/gu, '').toLowerCase()
  .replace(/./gu, ch => HOMO[ch] ?? ch).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const norm = normClaimText;
/** ADR-025: how long an unclear outcome on an account holds that account's next posts (then a human decides; no permanent lock). */
export const UNCLEAR_HOLD_MS = 6 * 3_600_000;
/** Publication states that consumed a dispatch slot (incl. ambiguous ones: an UNKNOWN_REMOTE may be live). */
const DISPATCHED = ['IN_FLIGHT', 'ACKNOWLEDGED', 'UNKNOWN_REMOTE', 'REMOTE_PROCESSING', 'REMOTE_SCHEDULED', 'PUBLIC_VERIFIED', 'PRIVATE_VERIFIED', 'QUARANTINED', 'ALREADY_PUBLIC', 'CANCEL_UNCERTAIN'];
const RANK: Record<Decision, number> = { READY: 0, ASSISTED: 1, HOLD: 2, DENIED: 3 };
const LIVE = new Set(['LIVE_VERIFIED', 'OPERATIONAL']);

/** G4: the capability must reference PASS, unexpired, same-brand 'policy' evidence whose attested subject is EXACTLY this account on a verified host.
 *  Shared by preflight and the planner (G1) so "can this platform publish?" is ONE predicate. */
export async function tiktokBusinessEligible(c: Client, cap: { evidence_ids?: string[] | null }, who: { brandId: string; accountId: string }, now: Date): Promise<boolean> {
  const ids = cap.evidence_ids ?? []; if (!ids.length) return false;
  const rows = (await c.query(`SELECT tenant_id, brand_id, kind, subject_ref, verdict, valid_until, valid_from, verified_by, attestation FROM oge.evidence_records WHERE id = ANY($1::uuid[]) AND brand_id=$2 AND kind='policy' AND verdict='PASS' AND valid_from <= $3 AND valid_until > $3`, [ids, who.brandId, now])).rows;
  for (const r of rows) {
    const mm = new RegExp(`^${who.accountId}:([a-z0-9.-]{3,253})$`).exec(String(r.subject_ref).replace(/^tiktok_business_publish:/, ''));
    if (String(r.subject_ref).startsWith('tiktok_business_publish:') && mm && r.subject_ref === tiktokBusinessSubject(who.accountId, mm[1]!) && await verifyEvidenceRow(c, r)) return true;
  }
  return false;
}


/** What a single publication pins (its manifest). Absent = account-level view: expectations are derived from the account itself and the
 *  capability is the account's current `publish_short_video` capability; market and disclosure checks are per publication and are skipped. */
export interface ReadinessBinding {
  tenantId: string; brandId: string; platform: string; accountExternalId: string; permissionEpoch: number;
  capabilityId: string; provider: string; operation: string; capabilityRevision: number; marketId: string;
  disclosures: { own_brand?: boolean; synthetic?: boolean; paid_partnership?: boolean };
}
export interface AccountReadinessOpts {
  bind?: ReadinessBinding;
  /** Dispatch transaction only: lock the account row (serializes per-account cap counting). Read models must not lock. */
  lock?: boolean; campaignId?: string | null; jobId?: string | null;
  /** The publication being decided (excluded from cap / unclear-outcome counting). */
  excludePublicationId?: string | null;
}
export interface AccountReadiness {
  decision: Decision; findings: Finding[];
  /** Rows the caller (preflight) needs for its later, publication-specific checks. */
  acct?: any; cap?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Account-level publish readiness: brand, stops, account status/identity/epoch/credential, ownership evidence, provider cap,
 * unknown-outcome hold, and the account's capability. THE single source of truth: `preflight` calls it for every publish
 * (with the manifest binding and the account row locked) and the Command Wall calls it per account (no binding, no lock).
 * Findings are returned in the exact order preflight reports them.
 */
export async function accountReadiness(c: Client, accountId: string, now: Date, o: AccountReadinessOpts = {}): Promise<AccountReadiness> {
  const f: Finding[] = [];
  const deny = (code: string) => f.push({ level: 'DENIED', code });
  const hold = (code: string) => f.push({ level: 'HOLD', code });
  const assist = (code: string) => f.push({ level: 'ASSISTED', code });
  const fin = (extra: Partial<AccountReadiness> = {}): AccountReadiness => ({ decision: f.reduce<Decision>((d, x) => (RANK[x.level] > RANK[d] ? x.level : d), 'READY'), findings: f, ...extra });
  const excl = o.excludePublicationId ?? NIL_UUID;
  let tenantId: string, brandId: string;
  if (o.bind) ({ tenantId, brandId } = o.bind);
  else {
    const r = (await c.query(`SELECT tenant_id, brand_id FROM oge.account_registry WHERE id=$1`, [accountId])).rows[0];
    if (!r) { deny('account_not_visible'); return fin(); }
    tenantId = r.tenant_id; brandId = r.brand_id;
  }
  let B = o.bind;
  // 1. Brand, stops, account identity + epoch.
  const brand = (await c.query(`SELECT status, is_reference FROM oge.brands WHERE id=$1`, [brandId])).rows[0];
  if (!brand) deny('brand_not_visible');
  else { if (brand.is_reference) deny('reference_brand_not_publishable'); if (brand.status !== 'ACTIVE') deny('brand_not_active'); }
  const stops = await activeStops(c, { tenantId: tenantId, brandId: brandId, accountId: accountId, campaignId: o.campaignId ?? null, jobId: o.jobId ?? null });
  if (stops.length) deny(`stopped:${stops.map(s => s.level).join(',')}`);
  const acct = (await c.query(`SELECT a.brand_id, a.platform, a.provider_subject_id, a.status, a.permission_epoch, a.token_ref, a.challenge_open, a.ownership_verified_at,
      e.id AS own_id, e.tenant_id AS own_tenant, e.brand_id AS own_brand, e.kind AS own_kind, e.verdict AS own_verdict, e.valid_until AS own_valid_until, e.subject_ref AS own_subject, e.verified_by AS own_by, e.attestation AS own_att
      FROM oge.account_registry a LEFT JOIN oge.evidence_records e ON e.id = a.ownership_evidence_id WHERE a.id=$1${o.lock ? ' FOR UPDATE OF a' : ''}`, [accountId])).rows[0]; // UPDATE: serializes per-account cap counting
  if (!acct) deny('account_not_visible');
  else {
    B ??= { tenantId, brandId, platform: acct.platform, accountExternalId: acct.provider_subject_id, permissionEpoch: acct.permission_epoch } as ReadinessBinding;
    if (acct.brand_id !== brandId) deny('account_brand_mismatch');
    if (acct.platform !== B.platform) deny('account_platform_mismatch');
    if (acct.provider_subject_id !== B.accountExternalId) deny('account_subject_mismatch');
    if (acct.status !== 'ACTIVE') deny(`account_status:${acct.status}`);
    if (acct.challenge_open) deny('account_challenge_open');
    if (acct.permission_epoch !== B.permissionEpoch) deny('permission_epoch_changed');
    if (!acct.token_ref) deny('no_credential_ref');
    // Extension 001 §2: every account (incl. each brand's own Facebook Page) needs verified ownership backed by same-brand evidence.
    if (!acct.ownership_verified_at) deny('account_ownership_unverified');
    else if (acct.own_kind !== 'owner' || acct.own_verdict !== 'PASS' || !(acct.own_valid_until instanceof Date) || acct.own_valid_until.getTime() <= now.getTime()) deny('account_ownership_evidence_invalid');
    // H3: the ownership fact must be about THIS account, the same brand, and attested by a registered signer (Guardian readback or reviewer).
    else if (acct.own_brand !== acct.brand_id || acct.own_subject !== acct.provider_subject_id) deny('account_ownership_evidence_invalid');
    else if (!(await verifyEvidenceRow(c, { tenant_id: acct.own_tenant, brand_id: acct.own_brand, kind: acct.own_kind, subject_ref: acct.own_subject, verdict: acct.own_verdict, valid_until: acct.own_valid_until, verified_by: acct.own_by, attestation: acct.own_att }))) deny('account_ownership_evidence_unattested');
    if (isPlatform(B.platform) && !PLATFORM_SPECS[B.platform].subjectPattern.test(acct.provider_subject_id)) deny('account_subject_format');
    // Provider cap on API-published posts per account per rolling 24 h (Facebook Reels: 30). Ambiguous effects count as used.
    const cap24 = isPlatform(B.platform) ? PLATFORM_SPECS[B.platform].maxApiPublishesPer24h : null;
    if (cap24 !== null) {
      const used = (await c.query(`SELECT count(*)::int AS n FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id
         WHERE p.brand_id=$1 AND p.id<>$2 AND p.dispatched_at > $3 AND pm.canonical::jsonb->>'accountId' = $4
           AND p.state NOT IN ('REJECTED','CANCELED_CONFIRMED','RELEASED','DRAFT')`, [brandId, excl, new Date(now.getTime() - 24 * 3600_000), accountId])).rows[0].n;
      if (used >= cap24) hold('platform_daily_publish_cap');
    }
    // ADR-025: while another post of THIS account has an unclear outcome (dispatched < UNCLEAR_HOLD_MS ago), hold new posts: the
    // reconciler needs that window to resolve it and an unknown outcome can mean provider/account trouble. HOLD, never DENIED, and
    // bounded: after the window the hold lifts (the unclear post goes to a human), so one ambiguous post never locks an account.
    const unclear = (await c.query(`SELECT count(*)::int AS n FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id
       WHERE p.brand_id=$1 AND p.id<>$2 AND p.state IN ('UNKNOWN_REMOTE','CANCEL_UNCERTAIN') AND p.dispatched_at > $3 AND pm.canonical::jsonb->>'accountId' = $4`,
      [brandId, excl, new Date(now.getTime() - UNCLEAR_HOLD_MS), accountId])).rows[0].n;
    if (unclear > 0) hold('account_outcome_unclear');
  }


  // 2. Capability: exact brand/account/provider/platform/operation/revision; live-verified; not expired; market; labels.
  const capFindings = async (cap: any, bound: boolean): Promise<Finding[]> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const out = f.splice(0, f.length);   // evaluate into the shared deny/hold/assist helpers, then hand the result back
    const bb = B as ReadinessBinding | undefined; const plat = bb?.platform ?? cap.platform; const prov = bb?.provider ?? cap.provider;
    if (bound && bb) {
      if (cap.brand_id !== brandId || cap.account_id !== accountId || cap.provider !== bb.provider || cap.platform !== bb.platform || cap.operation !== bb.operation || cap.revision !== bb.capabilityRevision)
        deny('capability_binding_mismatch'); // regression: route capability used for wrong provider
    }
    // Review finding #2: a manifest pinned to an older capability revision is stale once a newer revision exists.
    const latest = (await c.query(`SELECT max(revision) AS r FROM oge.capability_registry WHERE account_id=$1 AND provider=$2 AND operation=$3`, [cap.account_id, cap.provider, cap.operation])).rows[0];
    if (latest.r !== cap.revision) deny('capability_revision_superseded');
    if (cap.status === 'BLOCKED') deny('capability_blocked');
    if (!(cap.valid_until instanceof Date) || cap.valid_until.getTime() <= now.getTime()) deny('capability_expired');
    if (bound && bb && !cap.markets.includes(bb.marketId)) deny('capability_market_not_covered');
    // spec §11.3, S01: the unaudited Content Posting "Direct Post" (private-only) stays denied. G4: TikTok is deny-by-default and passes ONLY through the
    // official Business API route, and only for an account with ATTESTED eligibility evidence on its capability (default OFF = no record = denied).
    if (plat === 'tiktok') {
      if (prov !== 'tiktok_business') deny('tiktok_private_direct_post_not_allowed');
      else if (!(await tiktokBusinessEligible(c, cap, { brandId, accountId }, now))) deny('tiktok_business_not_eligible');
    }
    if (!LIVE.has(cap.status)) assist(`capability_not_live:${cap.status}`);
    if (cap.allowed_automation !== 'true') assist(`automation_${cap.allowed_automation}`); // unknown never maps to true
    if (bound && bb) {
      const dis = bb.disclosures;
      if (dis.own_brand && cap.own_brand_label_supported !== 'true') hold('own_brand_label_unverified');
      if (dis.synthetic && cap.ai_label_supported !== 'true') hold('ai_label_unverified');
      if (dis.paid_partnership && cap.paid_partnership_label_supported !== 'true') hold('paid_partnership_label_unverified'); // review #10
      // A disclosure the platform API cannot set at all means the post cannot be published lawfully by API (e.g. FB Reels branded content).
      if (isPlatform(bb.platform) && dis.paid_partnership && PLATFORM_SPECS[bb.platform].disclosure.paid_partnership === 'none') deny('paid_partnership_unsupported_on_platform');
      if (isPlatform(bb.platform) && dis.synthetic && PLATFORM_SPECS[bb.platform].disclosure.ai_label === 'none') deny('ai_label_unsupported_on_platform');
    }
    const mine = f.splice(0, f.length); f.push(...out);
    return mine;
  };
  let cap: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (o.bind) {
    cap = (await c.query(`SELECT * FROM oge.capability_registry WHERE id=$1`, [o.bind.capabilityId])).rows[0];
    if (!cap) deny('capability_not_found');
    else f.push(...await capFindings(cap, true));
  } else if (acct) {
    // Account view: the newest revision per provider of the publish operation; the best candidate (least severe, then fewest findings) speaks for the account.
    const cands = (await c.query(`SELECT DISTINCT ON (provider) * FROM oge.capability_registry WHERE account_id=$1 AND operation='publish_short_video' ORDER BY provider, revision DESC`, [accountId])).rows;
    if (!cands.length) deny('capability_not_found');
    else {
      let best: { cap: any; fs: Finding[] } | null = null; // eslint-disable-line @typescript-eslint/no-explicit-any
      for (const k of cands) {
        const fs = await capFindings(k, false);
        const sev = fs.reduce((d, x) => Math.max(d, RANK[x.level]), 0);
        const bsev = best ? best.fs.reduce((d, x) => Math.max(d, RANK[x.level]), 0) : 99;
        if (!best || sev < bsev || (sev === bsev && fs.length < best.fs.length)) best = { cap: k, fs };
      }
      cap = best!.cap; f.push(...best!.fs);
    }
  }
  return fin({ acct, cap });
}

export async function preflight(c: Client, inp: PreflightInput): Promise<PreflightResult> {
  const now = inp.now ?? new Date();
  const f: Finding[] = [];
  const deny = (code: string) => f.push({ level: 'DENIED', code });
  const hold = (code: string) => f.push({ level: 'HOLD', code });
  const assist = (code: string) => f.push({ level: 'ASSISTED', code });
  const done = (extra: Partial<PreflightResult> = {}): PreflightResult => {
    const decision = f.reduce<Decision>((d, x) => (RANK[x.level] > RANK[d] ? x.level : d), 'READY');
    return { decision, findings: f, ...extra };
  };

  // 0. Manifest integrity: stored canonical text, strict parse, digest.
  const mrow = (await c.query(`SELECT tenant_id, brand_id, logical_effect_key, revision, canonical, digest FROM oge.publication_manifests WHERE id=$1`, [inp.manifestId])).rows[0];
  if (!mrow) { deny('manifest_not_found'); return done(); }
  let m: Manifest, digest: string;
  try { ({ manifest: m, digest } = parseCanonical(mrow.canonical)); } catch { deny('manifest_invalid'); return done(); }
  if (digest !== mrow.digest) { deny('manifest_digest_mismatch'); return done(); }
  if (m.tenantId !== mrow.tenant_id || m.brandId !== mrow.brand_id || m.logicalEffectKey !== mrow.logical_effect_key.trim() || m.revision !== mrow.revision) deny('manifest_row_binding_mismatch');
  // Review finding #1: the publication row must exist, belong to this manifest, and be in a releasable state.
  const pub = (await c.query(`SELECT manifest_id, brand_id, state, creative_brief_id FROM oge.publications WHERE id=$1 FOR UPDATE`, [inp.publicationId])).rows[0];
  if (!pub) deny('publication_not_found');
  else {
    if (pub.manifest_id !== inp.manifestId || pub.brand_id !== m.brandId) deny('publication_manifest_mismatch');
    if (!['RELEASED', 'LOCAL_SCHEDULED', 'PREFLIGHT'].includes(pub.state)) deny(`publication_state:${pub.state}`);
    // Extension 004: no content without an approved, evidence-backed creative brief for this product / platform / market.
    if (!pub.creative_brief_id) hold('no_creative_brief');
    else {
      const br = (await c.query(`SELECT status, product_id, platforms, geo_markets FROM oge.creative_briefs WHERE id=$1`, [pub.creative_brief_id])).rows[0];
      if (!br) deny('creative_brief_not_visible');
      else {
        if (!['approved', 'produced'].includes(br.status)) hold(`creative_brief_status:${br.status}`);
        // Directive 003 §3 + ADR-022 (H1): an approved brief needs at least one VALID approval for its CURRENT content: a human row (insertable
        // only by the oge_operator role, 0025) or an automatic Guardian row — Ed25519 signature by the registered 'guardian_decision' key
        // over the exact claims, inserted by the oge_guardian role (0031 policy) — whose independent review is ALSO an Ed25519 attestation
        // by a registered reviewer other than the brief author. Legacy HMAC rows (64 hex) can never verify.
        const aps = (await c.query(`SELECT a.mode, a.content_digest, a.checks, a.signature, a.decided_by, a.risk_class, a.tenant_id, a.brand_id, a.brief_id, oge.brief_digest(b) AS cur, b.created_by FROM oge.brief_approvals a JOIN oge.creative_briefs b ON b.id=a.brief_id WHERE a.brief_id=$1 ORDER BY a.created_at DESC`, [pub.creative_brief_id])).rows;
        let validApproval = false;
        for (const ap of aps) {
          if (ap.content_digest !== ap.cur) continue;
          if (ap.mode === 'human') { validApproval = true; break; }
          if (ap.risk_class !== 'low' || !(await verifyBriefDecisionWithRegistry(c, { tenantId: ap.tenant_id, brandId: ap.brand_id, briefId: ap.brief_id, digest: ap.content_digest, risk: 'low', checks: ap.checks, decidedBy: ap.decided_by }, ap.signature))) continue;
          const rev = (await c.query(`SELECT tenant_id, brand_id, kind, subject_ref, verdict, valid_until, verified_by, attestation FROM oge.evidence_records WHERE kind='quality_independent' AND subject_ref=$1 AND verdict='PASS' AND valid_until > $2 AND verified_by <> $3`, [ap.cur, now, ap.created_by])).rows;
          for (const e of rev) if (await verifyWithRegistry(c, { tenantId: e.tenant_id, brandId: e.brand_id ?? null, kind: e.kind, subjectRef: e.subject_ref, verdict: e.verdict, validUntil: (e.valid_until as Date).toISOString(), verifiedBy: e.verified_by }, e.attestation)) { validApproval = true; break; }
          if (validApproval) break;
        }
        if (['approved', 'produced'].includes(br.status) && !validApproval) deny('creative_brief_approval_invalid');
        if (br.product_id !== m.productId) deny('creative_brief_product_mismatch');
        if (!br.platforms.includes(m.platform)) hold('creative_brief_platform_not_planned');
        if (!br.geo_markets.includes(m.marketId)) hold('creative_brief_market_not_planned');
      }
    }
  }

  // 1+2. Brand, stops, account identity + epoch, ownership, caps, unclear-outcome hold, capability: ONE shared account-level gate.
  const ar = await accountReadiness(c, m.accountId, now, {
    bind: { tenantId: m.tenantId, brandId: m.brandId, platform: m.platform, accountExternalId: m.accountExternalId, permissionEpoch: m.permissionEpoch, capabilityId: m.capabilityId,
      provider: m.provider, operation: m.operation, capabilityRevision: m.capabilityRevision, marketId: m.marketId, disclosures: m.disclosures },
    lock: true, campaignId: inp.campaignId ?? null, jobId: inp.jobId ?? null, excludePublicationId: inp.publicationId });
  f.push(...ar.findings);
  const acct = ar.acct, cap = ar.cap;
  // 1b. ADR-029 new-account warm-up (quiet days, cadence, spacing, windows, content restrictions; owner override wins over policy defaults). HOLD with exact reasons.
  // Lives HERE (dispatch path), not in accountReadiness: the wall and the approver call that and must stay side-effect free.
  if (acct) for (const code of await warmupGate(c, { accountId: m.accountId, publicationId: inp.publicationId, caption: m.caption, now, record: inp.recordWarmup === true })) hold(code);

  // 3. Market registry + brand market validated (regression: invalid country ZZ).
  const mk = (await c.query(`SELECT m.id, bm.status FROM oge.markets m LEFT JOIN oge.brand_markets bm ON bm.market_id=m.id AND bm.brand_id=$2 WHERE m.id=$1`, [m.marketId, m.brandId])).rows[0];
  if (!mk) deny('market_unknown');
  else if (mk.status !== 'VALIDATED') deny('brand_market_not_validated');

  // 4. Real bytes (regression: identifier instead of bytes) + asset registration + disclosure honesty.
  const asset = (await c.query(`SELECT storage_key, synthetic, origin FROM oge.media_assets WHERE brand_id=$1 AND sha256=$2`, [m.brandId, m.assetSha256])).rows[0];
  if (!asset) deny('asset_not_registered');
  else {
    if (asset.storage_key !== keyFor(m.tenantId, m.brandId, m.assetSha256)) deny('asset_storage_key_mismatch'); // audit M-9
    try { readVerified(m.tenantId, m.brandId, m.assetSha256, inp.casRoot ?? DEFAULT_ROOT); } catch { deny('asset_bytes_missing_or_tampered'); }
    if ((asset.synthetic || asset.origin === 'ai_generated') && m.disclosures.synthetic !== true) deny('synthetic_media_undisclosed');
    // H4 / 0037 (ADR-026): provenance chain. Walk the append-only lineage from the published bytes to its leaves (depth-bounded).
    // Every ai_generated node needs a Guardian-SUCCEEDED generation job of THIS brand that output exactly these bytes; an 'edited'
    // node needs recorded sources. Owned / licensed leaves stay under the rights evidence below.
    const chain = (await c.query(`WITH RECURSIVE n(sha, depth) AS (SELECT $2::char(64), 0
        UNION SELECT l.source_sha256, n.depth + 1 FROM oge.asset_lineage l JOIN n ON l.derived_sha256 = n.sha WHERE l.brand_id = $1 AND n.depth < 8)
      SELECT n.sha, max(n.depth) AS depth, a.origin,
        EXISTS (SELECT 1 FROM oge.asset_lineage l WHERE l.brand_id = $1 AND l.derived_sha256 = n.sha) AS has_sources,
        EXISTS (SELECT 1 FROM oge.generation_jobs g WHERE g.brand_id = $1 AND g.status = 'SUCCEEDED' AND g.outputs @> jsonb_build_array(jsonb_build_object('sha256', n.sha::text))) AS generated
      FROM n LEFT JOIN oge.media_assets a ON a.brand_id = $1 AND a.sha256 = n.sha GROUP BY n.sha, a.origin`, [m.brandId, m.assetSha256])).rows as { sha: string; depth: number; origin: string | null; has_sources: boolean; generated: boolean }[];
    for (const n of chain) {
      if (n.depth >= 8 && n.has_sources) deny('asset_lineage_too_deep');
      if (n.origin === 'edited' && !n.has_sources) deny('asset_edit_without_lineage');
      if (n.origin === 'ai_generated' && !n.generated) deny('asset_generation_unproven');
    }
  }

  // 5. Evidence by record: independent + technical QA and rights bound to these exact bytes, PASS, unexpired.
  const ev = (await c.query(`SELECT id, tenant_id, brand_id, kind, subject_ref, verdict, valid_until, valid_from, verified_by, attestation FROM oge.evidence_records WHERE id = ANY($1::uuid[])`,
    [[...m.qaEvidenceIds, ...m.rightsEvidenceIds]])).rows;
  const byId = new Map(ev.map(r => [r.id, r]));
  // H2/C1b: QA/rights evidence counts only with a valid Ed25519 attestation by a registered, unrevoked reviewer (public key).
  const attestedIds = new Set<string>();
  for (const r of ev) if (await verifyWithRegistry(c, { tenantId: r.tenant_id, brandId: r.brand_id ?? null, kind: r.kind, subjectRef: r.subject_ref, verdict: r.verdict, validUntil: (r.valid_until as Date).toISOString(), verifiedBy: r.verified_by }, r.attestation)) attestedIds.add(r.id);
  const attested = (r: Record<string, unknown>) => attestedIds.has(r.id as string);
  const good = (id: string, kinds: string[]) => { const r = byId.get(id); return !!r && r.brand_id === m.brandId && kinds.includes(r.kind) && r.subject_ref === m.assetSha256 && r.verdict === 'PASS' && r.valid_from <= now && r.valid_until > now && attested(r); };
  for (const id of [...m.qaEvidenceIds, ...m.rightsEvidenceIds]) if (!byId.has(id)) hold(`evidence_missing:${id}`);
  if (!m.qaEvidenceIds.some(id => good(id, ['quality_independent']))) hold('no_valid_independent_qa');
  if (!m.qaEvidenceIds.some(id => good(id, ['quality_technical']))) hold('no_valid_technical_qa');
  if (!m.rightsEvidenceIds.every(id => good(id, ['rights']))) hold('rights_evidence_invalid');
  for (const id of m.qaEvidenceIds) if (byId.has(id) && !good(id, ['quality_independent', 'quality_technical'])) hold(`qa_evidence_invalid:${id}`);

  // 6. Product truth: exact revision, stock, fulfillment, price.
  const p = (await c.query(`SELECT brand_id, revision, stock_state, fulfillment_state, price_minor FROM oge.products WHERE id=$1`, [m.productId])).rows[0];
  if (!p || p.brand_id !== m.brandId) deny('product_not_bound');
  else {
    if (p.revision !== m.productRevision) hold('product_revision_changed');
    if (!['IN_STOCK', 'LOW'].includes(p.stock_state)) hold(`stock:${p.stock_state}`);
    if (p.fulfillment_state !== 'READY') hold(`fulfillment:${p.fulfillment_state}`);
    if (p.price_minor === null) hold('price_unknown');
  }

  // 7. Caption bound to hash (also checked by schema).
  if (sha256(m.caption) !== m.captionSha256) deny('caption_hash_mismatch');
  // 7b. Review #10: caption must not state a registered claim of this product revision that is not marketable
  // (unverified, without evidence, or expired). LIMITATION: lexical — proves that no *registered* unverified claim text
  // appears; it cannot prove the caption makes no *unregistered* claim (that stays with independent QA evidence).
  const claims = (await c.query(`SELECT claim, allowed_for_marketing, valid_until FROM oge.product_claims WHERE product_id=$1 AND product_revision=$2 AND brand_id=$3`,
    [m.productId, m.productRevision, m.brandId])).rows;
  const capText = norm(m.caption);
  for (const cl of claims) {
    const usable = cl.allowed_for_marketing && (!cl.valid_until || (cl.valid_until as Date).getTime() > now.getTime());
    if (!usable && norm(cl.claim).length > 0 && ` ${capText} `.includes(` ${norm(cl.claim)} `)) { deny('caption_unverified_claim'); break; }
  }

  // 8. Approval: signed by policy service, scope-bound, finite, current epoch + active policy.
  const ap = (await c.query(`SELECT manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at FROM oge.approvals WHERE id=$1`, [inp.approvalId])).rows[0];
  if (!ap) deny('approval_not_found');
  else {
    if (ap.manifest_id !== inp.manifestId || ap.manifest_digest !== digest) deny('approval_manifest_mismatch');
    const claims: ApprovalClaims = { manifestDigest: digest, tenantId: m.tenantId, brandId: m.brandId, accountId: m.accountId, provider: m.provider, platform: m.platform,
      operation: m.operation, scopeId: ap.scope_id, permissionEpoch: ap.permission_epoch, policyVersion: ap.policy_version, expiresAt: (ap.expires_at as Date).toISOString() };
    const v = await verifyWithApprovers(c, claims, ap.signature, ap.approved_by, now);
    if (!v.ok) deny(`approval_${v.reason.replace(/\s+/g, '_')}`);
    if (ap.permission_epoch !== m.permissionEpoch || (acct && ap.permission_epoch !== acct.permission_epoch)) deny('approval_epoch_stale');
    if (ap.policy_version !== m.policyVersion) deny('approval_policy_mismatch');
    const pol = (await c.query(`SELECT version FROM oge.policy_versions WHERE active ORDER BY version DESC LIMIT 1`)).rows[0];
    if (!pol || pol.version !== m.policyVersion) deny('policy_not_current');
    // FOR UPDATE serializes concurrent dispatches under one scope so the rate-limit count below cannot be raced (review #10).
    const sc = (await c.query(`SELECT * FROM oge.permission_scopes WHERE id=$1 FOR UPDATE`, [ap.scope_id])).rows[0];
    if (!sc) deny('scope_not_found');
    else {
      if (sc.revoked_at) deny('scope_revoked');
      if (sc.expires_at.getTime() <= now.getTime()) deny('scope_expired');
      if (sc.brand_id !== m.brandId || (sc.account_id && sc.account_id !== m.accountId)) deny('scope_binding_mismatch');
      if (sc.operation !== m.operation) deny('scope_operation_mismatch');
      if (!sc.allowed_providers.includes(m.provider)) deny('scope_provider_not_allowed');
      if (!sc.markets.includes(m.marketId)) deny('scope_market_not_allowed');
      if (sc.autonomy_class !== 'A2') assist('scope_not_routine_publish');
      if (sc.permission_epoch !== m.permissionEpoch) deny('scope_epoch_stale');
      if (sc.rate_limit_per_day) {
        const used = (await c.query(`SELECT count(DISTINCT p.id)::int AS n FROM oge.publications p JOIN oge.approvals a ON a.manifest_id = p.manifest_id
          WHERE a.scope_id = $1 AND p.id <> $2 AND p.dispatched_at > $3 AND p.state = ANY($4::text[])`,
          [sc.id, inp.publicationId, new Date(now.getTime() - 24 * 3600_000), DISPATCHED])).rows[0].n;
        if (used >= sc.rate_limit_per_day) hold('scope_rate_limit_reached');
      }
    }
    // 9. Paid route requires an active budget reservation bound to this effect.
    // Review #10: the reservation is passed explicitly, must be RESERVED, of this brand, within the scope's max amount and
    // currency, and not already backing another effect. Unknown cost = no reservation = HOLD (never spend blind).
    if (cap?.paid) {
      const br = inp.budgetReservationId ? (await c.query(`SELECT state, brand_id, amount_minor::text AS amount, currency FROM oge.budget_reservations WHERE id=$1 FOR UPDATE`, [inp.budgetReservationId])).rows[0] : undefined;
      if (!br || br.state !== 'RESERVED') hold('paid_route_without_budget_reservation');
      else {
        if (br.brand_id !== m.brandId) deny('reservation_brand_mismatch');
        if (sc) {
          if (!sc.currency || sc.currency.trim() !== br.currency.trim()) deny('reservation_currency_mismatch');
          if (BigInt(br.amount) > BigInt(sc.max_amount_minor)) deny('reservation_exceeds_scope_max');
        }
        // Audit M-3: the reservation's account chain must be for THIS provider (and campaign, if the chain has one) and in period.
        const chain = (await c.query(`WITH RECURSIVE ch AS (SELECT a.id, a.parent_id, a.scope_kind, a.scope_ref, a.period_start, a.period_end, 0 d FROM oge.budget_accounts a
              JOIN oge.budget_reservations r ON r.leaf_account_id = a.id WHERE r.id = $1
            UNION ALL SELECT a.id, a.parent_id, a.scope_kind, a.scope_ref, a.period_start, a.period_end, ch.d+1 FROM oge.budget_accounts a JOIN ch ON a.id = ch.parent_id WHERE ch.d < 16)
          SELECT scope_kind, scope_ref, period_start, period_end FROM ch`, [inp.budgetReservationId])).rows;
        const prov = chain.find(x => x.scope_kind === 'provider');
        if (!prov || prov.scope_ref !== m.provider) deny('reservation_provider_mismatch');
        const camp = chain.find(x => x.scope_kind === 'campaign');
        if (camp && inp.campaignId && camp.scope_ref !== inp.campaignId) deny('reservation_campaign_mismatch');
        if (chain.some(x => !(x.period_start <= now && x.period_end > now))) deny('reservation_out_of_period');
        const other = await c.query(`SELECT 1 FROM oge.outbox WHERE budget_reservation_id=$1 AND logical_effect_key<>$2`, [inp.budgetReservationId, m.logicalEffectKey]);
        if (other.rowCount) deny('reservation_already_bound');
      }
    }
  }

  // 10. Timing: due and not stale (re-plan rather than post an outdated offer).
  const due = Date.parse(m.dueAtUtc);
  if (due > now.getTime()) hold('not_due');
  else if (now.getTime() - due > (inp.maxStalenessMs ?? 6 * 3600_000)) deny('stale_plan');

  // 10b. Extension 001 §3: automatic cross-sharing (e.g. Instagram → Facebook) + an independent publish of the SAME bytes
  // would post twice. Any other live/planned publication of these bytes on a linked platform HOLDs unless the auto-share link
  // between the two accounts is evidenced OFF. 'unknown' or a missing link row counts as ON.
  if (isPlatform(m.platform)) {
    const others = (await c.query(`SELECT p.id, (pm.canonical::jsonb->>'accountId') AS acc, (pm.canonical::jsonb->>'platform') AS plat
        FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id = p.manifest_id
       WHERE p.brand_id=$1 AND p.id<>$2 AND pm.canonical::jsonb->>'assetSha256' = $3
         AND p.state NOT IN ('DRAFT','REJECTED','CANCELED_CONFIRMED')`, [m.brandId, inp.publicationId, m.assetSha256])).rows;
    for (const o of others) {
      const plat: unknown = o.plat;
      if (!isPlatform(plat) || o.acc === m.accountId) continue;
      const pairs: [string, string][] = [];
      if (PLATFORM_SPECS[m.platform].autoCrosspostSources.includes(plat)) pairs.push([o.acc, m.accountId]);
      if (PLATFORM_SPECS[plat].autoCrosspostSources.includes(m.platform)) pairs.push([m.accountId, o.acc]);
      for (const [src, dst] of pairs) {
        const l = (await c.query(`SELECT l.state, e.tenant_id, e.brand_id, e.kind, e.verdict, e.valid_until, e.subject_ref, e.verified_by, e.attestation FROM oge.account_links l LEFT JOIN oge.evidence_records e ON e.id = l.evidence_id
            WHERE l.source_account_id=$1 AND l.target_account_id=$2 AND l.link_kind='auto_crosspost'`, [src, dst])).rows[0];
        // H3: "off" counts only with PASS, unexpired, same-brand policy evidence whose attested subject is EXACTLY this link in state off.
        const evidencedOff = !!l && l.state === 'false' && l.kind === 'policy' && l.verdict === 'PASS' && l.valid_until instanceof Date && l.valid_until.getTime() > now.getTime()
          && l.brand_id === m.brandId && l.subject_ref === crosspostSubject(src, dst, 'off') && await verifyEvidenceRow(c, l);
        if (!evidencedOff) { hold('possible_auto_crosspost_duplicate'); break; }
      }
    }
  }

  // 11. No unresolved prior external effect for this logical publication.
  const ob = (await c.query(`SELECT state FROM oge.outbox WHERE logical_effect_key=$1`, [m.logicalEffectKey])).rows[0];
  if (ob && ob.state !== 'PENDING') deny(`prior_effect:${ob.state}`);

  return done({ manifest: m, digest });
}
