/**
 * WP-2 release approver principal. Consumes `release_approval_request` jobs (written by release_prepare). The approver sees the
 * FULL manifest and the current preflight verdict (every check except the approval itself) before signing; a manifest whose preflight
 * already DENIES is refused here, so no signature is ever produced for something that cannot ship. The Ed25519 private key is passed in
 * by the caller (scripts/approver.ts and the loopback apps/approver process read it from the admin keychain; tests pass a test key) — the main API and the workers never hold it.
 * Runs on its own DB role oge_approver (0038): only that role may insert oge.approvals (the private key AND the role are needed).
 * Signature claims and verification are guardian/permissions/approval.ts (0020); preflight verifies against the registered public key of
 * `approved_by` = the principal named here.
 */
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { claimIn, failIn, transitionIn } from '../../engines/orchestrator/tasks.js';
import { sign } from '../../guardian/permissions/approval.js';
import { parseCanonical, type Manifest } from '../../engines/publishing-engine/manifest.js';
import { preflight, type Finding } from '../../engines/publishing-engine/preflight.js';

export const APPROVAL_TTL_MS = 12 * 3_600_000;
export class ApproverError extends Error { constructor(public code: string, msg?: string) { super(msg ?? code); this.name = 'ApproverError'; } }
export interface ApprovalRequest { jobId: string; brandId: string; manifestId: string; publicationId: string; platform: string; dueAtUtc: string | null; createdAt: Date }

export async function listApprovalRequests(pool: Pool, tenant: { tenantId: string }, limit = 100): Promise<ApprovalRequest[]> {
  const rows = (await withScope(pool, tenant, c => c.query(`SELECT id, brand_id, payload, created_at FROM oge.jobs WHERE kind='release_approval_request' AND state IN ('QUEUED','RETRYABLE') ORDER BY created_at LIMIT $1`, [limit]))).rows;
  return rows.map(r => ({ jobId: r.id, brandId: r.brand_id, manifestId: r.payload.manifestId, publicationId: r.payload.publicationId, platform: r.payload.platform, dueAtUtc: r.payload.dueAtUtc ?? null, createdAt: r.created_at }));
}

export interface ApprovalReview { request: ApprovalRequest; manifest: Manifest; digest: string; preflight: { decision: string; findings: Finding[] }; scope: { id: string; permissionEpoch: number; policyVersion: number } | null }
/**
 * Everything the approver must see before signing. This is a PREVIEW: preflight runs read-only without an approval, so approval_*
 * findings are dropped and the checks that hang off the approval (scope/epoch/policy/rate limit) are NOT evaluated here — they run with
 * the real approval inside signApprovalRequest, which refuses atomically.
 */
export async function reviewApprovalRequest(pool: Pool, tenant: { tenantId: string }, jobId: string, now = new Date(), casRoot = process.env.OGE_CAS_ROOT || undefined): Promise<ApprovalReview> {
  const req = (await listApprovalRequests(pool, tenant, 1000)).find(r => r.jobId === jobId);
  if (!req) throw new ApproverError('request_not_open', 'no open release_approval_request with that id');
  const S = { tenantId: tenant.tenantId, brandId: req.brandId };
  return withScope(pool, S, async c => {
    const row = (await c.query(`SELECT canonical, digest FROM oge.publication_manifests WHERE id=$1`, [req.manifestId])).rows[0];
    if (!row) throw new ApproverError('manifest_not_found');
    const manifest = parseCanonical(row.canonical).manifest;
    const sc = (await c.query(`SELECT id, permission_epoch, policy_version FROM oge.permission_scopes WHERE account_id=$1 AND operation=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3) ORDER BY created_at DESC LIMIT 1`, [manifest.accountId, manifest.operation, now])).rows[0];
    const pf = await preflight(c, { publicationId: req.publicationId, manifestId: req.manifestId, approvalId: crypto.randomUUID(), now, casRoot });
    // dropped: the approval itself (not signed yet) and the pre-approval state QA_READY (a valid approval is what moves it on)
    const findings = pf.findings.filter(f => !f.code.startsWith('approval_') && f.code !== 'publication_state:QA_READY');
    const decision = findings.some(f => f.level === 'DENIED') ? 'DENIED' : findings.some(f => f.level === 'HOLD') ? 'HOLD' : findings.some(f => f.level === 'ASSISTED') ? 'ASSISTED' : 'READY';
    return { request: req, manifest, digest: row.digest, preflight: { decision, findings },
      scope: sc ? { id: sc.id, permissionEpoch: sc.permission_epoch, policyVersion: sc.policy_version } : null };
  });
}

/**
 * Signs ONE reviewed request. `expectDigest` must equal the digest the approver was shown (no sign-what-you-did-not-see).
 * ONE transaction: claim the request, insert the signed approval, run the FULL preflight with that real approval id (scope, epoch,
 * policy, rate limits — everything dispatch will check), and close the request. Any DENIED finding (other than the pre-approval state
 * QA_READY) rolls the whole transaction back: no approval row, the request stays open, nothing is lost.
 */
export async function signApprovalRequest(pool: Pool, tenant: { tenantId: string }, jobId: string, a: { principal: string; privateKey: crypto.KeyObject; expectDigest: string; ttlMs?: number; now?: Date; casRoot?: string }): Promise<{ approvalId: string; expiresAt: string }> {
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(a.principal)) throw new ApproverError('bad_principal');
  const now = a.now ?? new Date(); const casRoot = a.casRoot ?? (process.env.OGE_CAS_ROOT || undefined);
  const r = await reviewApprovalRequest(pool, tenant, jobId, now, casRoot);
  if (r.digest !== a.expectDigest) throw new ApproverError('digest_changed', 'the manifest is not the one you reviewed');
  if (r.preflight.decision === 'DENIED') throw new ApproverError('preflight_denied', r.preflight.findings.filter(f => f.level === 'DENIED').map(f => f.code).join(','));
  if (!r.scope) throw new ApproverError('no_permission_scope');
  const exp = new Date(now.getTime() + Math.min(a.ttlMs ?? APPROVAL_TTL_MS, APPROVAL_TTL_MS)); const m = r.manifest; const S = { tenantId: tenant.tenantId, brandId: r.request.brandId }; const sc = r.scope;
  const sig = sign({ manifestDigest: r.digest, tenantId: S.tenantId, brandId: S.brandId, accountId: m.accountId, provider: m.provider, platform: m.platform, operation: m.operation,
    scopeId: sc.id, permissionEpoch: sc.permissionEpoch, policyVersion: sc.policyVersion, expiresAt: exp.toISOString() }, a.privateKey, now);   // pure: before any write
  return withScope(pool, S, async c => {
    const lease = await claimIn(c, `approver:${a.principal}`, 60_000, ['release_approval_request'], { jobId });
    if (!lease) throw new ApproverError('request_taken', 'request was claimed or closed meanwhile');
    const approvalId = (await c.query(`INSERT INTO oge.approvals(tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [S.tenantId, S.brandId, r.request.manifestId, r.digest, sc.id, sc.permissionEpoch, sc.policyVersion, sig, a.principal, exp])).rows[0].id as string;
    const pf = await preflight(c, { publicationId: r.request.publicationId, manifestId: r.request.manifestId, approvalId, now, casRoot });
    const denied = pf.findings.filter(f => f.level === 'DENIED' && f.code !== 'publication_state:QA_READY');
    if (denied.length) throw new ApproverError('preflight_denied', denied.map(f => f.code).join(','));   // rolls back claim + approval
    await transitionIn(c, lease, 'RUNNING'); await transitionIn(c, lease, 'SUCCEEDED', { result: { approvalId, approvedBy: a.principal } });
    return { approvalId, expiresAt: exp.toISOString() };
  });
}

/** Explicit, audited refusal: closes the request (FAILED_TERMINAL with the reason); the publication is never approved by it. */
export async function declineApprovalRequest(pool: Pool, tenant: { tenantId: string }, jobId: string, a: { principal: string; reason: string }): Promise<{ declined: true }> {
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(a.principal)) throw new ApproverError('bad_principal');
  if (typeof a.reason !== 'string' || a.reason.trim().length < 10) throw new ApproverError('reason_required', 'a reason (>= 10 chars) is required');
  const req = (await listApprovalRequests(pool, tenant, 1000)).find(r => r.jobId === jobId);
  if (!req) throw new ApproverError('request_not_open', 'no open release_approval_request with that id');
  return withScope(pool, { tenantId: tenant.tenantId, brandId: req.brandId }, async c => {
    const lease = await claimIn(c, `approver:${a.principal}`, 60_000, ['release_approval_request'], { jobId });
    if (!lease) throw new ApproverError('request_taken', 'request was claimed or closed meanwhile');
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'release.approval_declined','publication_manifest',$4,$5::jsonb)`,
      [tenant.tenantId, req.brandId, `approver:${a.principal}`, req.manifestId, JSON.stringify({ jobId, publicationId: req.publicationId, reason: a.reason.trim() })]);
    await failIn(c, lease, `declined by ${a.principal}: ${a.reason.trim()}`, { retryable: false });
    return { declined: true as const };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Approve-all (console button). A thin loop over the EXISTING single-item path: signApprovalRequest is called once per item, strictly
// in order, so every guard it has (digest, preflight incl. caps / synthetic-media / AI-label checks, scope, atomic rollback) applies to
// each item unchanged. Nothing here reads, derives or changes a disclosure: the synthetic flag is shown exactly as the manifest has it.
// Scope: release_approval_request only. Brief approval and QA review have their own principals and per-item confirmations; not batched.
// ---------------------------------------------------------------------------------------------------------------------------------
export const APPROVE_ALL_MAX = 100;
export interface ApproveAllPreviewItem { jobId: string; brandId: string; brandName: string; platform: string; caption: string; captionTruncated: boolean; dueAtUtc: string | null; timezone: string | null;
  synthetic: boolean | null; digest: string | null; preflight: { decision: string; codes: string[] } | null; error?: string;
  /** local calendar day (manifest timezone) the item is scheduled for; null when there is no usable time */ day: string | null;
  /** false = shown as "eksik" and NOT sent in a batch; `missing` says why. Nothing is ever invented to fill a gap. */ ready: boolean; missing: string[] }
export interface ApproveAllDay { day: string; count: number; ready: number }
export interface ApproveAllPreview { count: number; ready: number; truncated: boolean; horizonDays: number; beyondHorizon: number; days: ApproveAllDay[]; items: ApproveAllPreviewItem[] }
export const APPROVE_ALL_DEFAULT_DAYS = 7;
const localDay = (iso: string, tz: string): string | null => { const d = new Date(iso); if (Number.isNaN(d.getTime())) return null; try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); } catch { return d.toISOString().slice(0, 10); } };
const CAPTION_PREVIEW = 120;

/**
 * Read-only. Everything the owner sees before the one confirm; each item carries the digest it will be signed against.
 * Horizon: items scheduled within `days` (default 7) from now PLUS anything already due; later ones are only counted. Overdue items sit in today's group.
 * Fields come straight from the manifest (caption, dueAtUtc, one platform per manifest = one eligible account); nothing is filled in here.
 */
export async function previewApproveAll(pool: Pool, tenant: { tenantId: string }, now = new Date(), casRoot = process.env.OGE_CAS_ROOT || undefined, days = APPROVE_ALL_DEFAULT_DAYS): Promise<ApproveAllPreview> {
  const horizonDays = Math.min(Math.max(Math.floor(days) || APPROVE_ALL_DEFAULT_DAYS, 1), 30); const horizon = now.getTime() + horizonDays * 86_400_000;
  const reqs = await listApprovalRequests(pool, tenant, 1000);
  const brands = new Map((await withScope(pool, tenant, c => c.query(`SELECT id, name FROM oge.brands`))).rows.map(r => [r.id as string, r.name as string]));
  const items: ApproveAllPreviewItem[] = []; let beyondHorizon = 0; let truncated = false;
  for (const r of reqs) {
    if (r.dueAtUtc && Date.parse(r.dueAtUtc) > horizon) { beyondHorizon++; continue; }
    if (items.length >= APPROVE_ALL_MAX) { truncated = true; continue; }
    const base = { jobId: r.jobId, brandId: r.brandId, brandName: brands.get(r.brandId) ?? r.brandId, platform: r.platform };
    try {
      const rv = await reviewApprovalRequest(pool, tenant, r.jobId, now, casRoot); const m = rv.manifest;
      if (Date.parse(m.dueAtUtc) > horizon) { beyondHorizon++; continue; }
      const missing = [...(m.caption.trim() ? [] : ['caption']), ...(Number.isNaN(Date.parse(m.dueAtUtc)) ? ['scheduled_time'] : []), ...(m.platform ? [] : ['platform'])];
      const due = Date.parse(m.dueAtUtc) < now.getTime() ? now.toISOString() : m.dueAtUtc;
      items.push({ ...base, platform: m.platform, caption: m.caption.slice(0, CAPTION_PREVIEW), captionTruncated: m.caption.length > CAPTION_PREVIEW, dueAtUtc: m.dueAtUtc, timezone: m.timezone,
        synthetic: m.disclosures.synthetic, digest: rv.digest, preflight: { decision: rv.preflight.decision, codes: rv.preflight.findings.map(f => f.code) },
        day: localDay(due, m.timezone), ready: missing.length === 0, missing });
    } catch (e) { items.push({ ...base, caption: '', captionTruncated: false, dueAtUtc: r.dueAtUtc, timezone: null, synthetic: null, digest: null, preflight: null, error: (e as Error).message.slice(0, 200), day: null, ready: false, missing: ['unreadable'] }); }
  }
  items.sort((a, b) => (a.day ?? '9999').localeCompare(b.day ?? '9999') || (a.dueAtUtc ?? '').localeCompare(b.dueAtUtc ?? ''));
  const byDay = new Map<string, ApproveAllDay>();
  for (const it of items) { const k = it.day ?? 'eksik'; const d = byDay.get(k) ?? { day: k, count: 0, ready: 0 }; d.count++; if (it.ready) d.ready++; byDay.set(k, d); }
  return { count: items.length, ready: items.filter(i => i.ready).length, truncated, horizonDays, beyondHorizon, days: [...byDay.values()], items };
}

export type ApproveAllResult = { jobId: string; status: 'approved'; approvalId: string } | { jobId: string; status: 'already_handled' | 'skipped'; code: string };
export interface ApproveAllReport { auditId: string | null; approved: number; skipped: number; alreadyHandled: number; results: ApproveAllResult[] }

/**
 * `items` are what the owner SAW (jobId + digest from the preview); each digest is the single path's expectDigest, so the server never
 * signs something it chose itself. Items no longer open (second click, someone else acted) are reported as already_handled, never re-signed.
 * An item whose single-path checks refuse it is skipped with the refusal code and the rest continue. One batch audit row at the end.
 */
export async function signAllApprovalRequests(pool: Pool, tenant: { tenantId: string }, items: { jobId: string; digest: string }[],
  a: { principal: string; privateKey: crypto.KeyObject; actor: string; ttlMs?: number; now?: Date; casRoot?: string }): Promise<ApproveAllReport> {
  if (!items.length || items.length > APPROVE_ALL_MAX || new Set(items.map(i => i.jobId)).size !== items.length) throw new ApproverError('bad_batch', `1..${APPROVE_ALL_MAX} distinct items required`);
  const startedAt = new Date(); const results: ApproveAllResult[] = [];
  for (const it of items) {                                                  // strictly sequential: caps / rate limits see earlier commits
    try { const s = await signApprovalRequest(pool, tenant, it.jobId, { principal: a.principal, privateKey: a.privateKey, expectDigest: it.digest, ...(a.ttlMs && { ttlMs: a.ttlMs }), ...(a.now && { now: a.now }), ...(a.casRoot && { casRoot: a.casRoot }) });
      results.push({ jobId: it.jobId, status: 'approved', approvalId: s.approvalId }); }
    catch (e) {
      const code = e instanceof ApproverError ? e.code : 'error'; const msg = (e as Error).message.slice(0, 200);
      results.push(code === 'request_not_open' || code === 'request_taken' ? { jobId: it.jobId, status: 'already_handled', code } : { jobId: it.jobId, status: 'skipped', code: code === 'error' ? `error:${msg}` : code === 'preflight_denied' ? `preflight_denied:${msg}` : code });
    }
  }
  const approved = results.filter(r => r.status === 'approved').length, alreadyHandled = results.filter(r => r.status === 'already_handled').length;
  const skipped = results.length - approved - alreadyHandled;
  const detail = { principal: a.principal, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), itemIds: items.map(i => i.jobId), approved, alreadyHandled, skipped, results };
  const ar = await withScope(pool, tenant, c => c.query(`INSERT INTO oge.audit_events(tenant_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'release.approve_all','release_approval_batch',$3,$4::jsonb) RETURNING id`,
    [tenant.tenantId, a.actor, crypto.randomUUID(), JSON.stringify(detail)]));
  const auditId = (ar.rows[0]?.id as string | undefined) ?? null;
  return { auditId, approved, skipped, alreadyHandled, results };
}
