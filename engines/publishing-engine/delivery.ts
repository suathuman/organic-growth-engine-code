/**
 * Reliable delivery (spec §12.3). Flow:
 *   tx1: fence + preflight + outbox IN_FLIGHT (durable marker BEFORE the network call)
 *   network: adapter.publish (no DB transaction held open)
 *   tx2: fence + record ACKNOWLEDGED / REJECTED / UNKNOWN_REMOTE
 *   reconcile: authoritative readback → PUBLIC_VERIFIED only on exact account/remote/visibility/label match.
 * Never retries an ambiguous write and never switches provider after one.
 */
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { assertFence, cancelRequested, completeFromRemote, failIn, heartbeat, transitionIn, type Lease } from '../orchestrator/tasks.js';
import { release } from '../../guardian/budgets/ledger.js';
import { preflight, type PreflightResult } from './preflight.js';
import { parseCanonical, sha256, type Manifest } from './manifest.js';
import { readVerified, DEFAULT_ROOT } from '../../infrastructure/storage/cas.js';

export interface PublishAck { kind: 'accepted'; remoteId: string }
export interface PublishReject { kind: 'rejected'; code: string }
/**
 * Definitive "the effectful call was never made" (e.g. upload START or byte transfer failed; FINISH not attempted).
 * Only an adapter that can PROVE no publish request left the process may return this; it makes the job retryable.
 */
export interface PublishNotSent { kind: 'not_sent'; code: string; retryable: boolean; retryAfterMs?: number }
export interface PublishHooks {
  /** Durably records a provider object id (e.g. upload container / video id) BEFORE the effectful call. Throws if the lease
   *  was lost — the adapter must then abort without making the effectful call (fencing at the effect boundary). */
  recordHandle(handle: string): Promise<void>;
}
export interface Readback {
  found: boolean; remoteId?: string; accountExternalId?: string;
  /** 'unpublished' = the remote object exists but was never published (e.g. FB container after a lost FINISH). */
  status?: 'published' | 'processing' | 'failed' | 'unpublished';
  visibility?: string;
  /** boolean = observed remotely; null = the platform does not expose this label for readback (request-only). */
  labels?: { own_brand: boolean; synthetic: boolean | null; paid_partnership: boolean | null }; permalink?: string;
  /** How the adapter identified the object (audit M-2): by our remote id, by the pre-effect handle, or by a provider-side
   *  idempotency/client reference that we sent. Anything else (e.g. "latest post of the account") is never adopted. */
  matchedBy?: 'remote_id' | 'handle' | 'idempotency_key';
  /** The provider-issued id we hold (remote_id or remote_handle, e.g. TikTok `share_id`) that `remoteId` resolves to (e.g. the final video id). Reconcile adopts
   *  `remoteId` ONLY when this equals the held id EXACTLY; any other differing id is still a conflict → QUARANTINED. */
  replacesRemoteId?: string;
  /**
   * WP-4 / ADR-025: set ONLY with `found: false`, and ONLY when the provider's own protocol PROVES that the effect was never created
   * (e.g. an Instagram container that EXPIRED/ERRORed without ever being PUBLISHED; a TikTok Business publish whose status is FAILED).
   * `found: false` without `absence` means "could not identify", never "absent": such publications stay UNKNOWN_REMOTE.
   */
  absence?: { basis: string };
}
/** Provider adapter contract. Implementations must not retry internally on ambiguous errors. */
export interface PublishAdapter {
  readonly provider: string;
  /** `media.bytes` are the exact bytes re-verified against the manifest hash inside tx1 (CAS TOCTOU): upload these, never re-read by path. */
  publish(m: Manifest, media: { sha256: string; bytes: Buffer }, idempotencyKey: string, hooks: PublishHooks): Promise<PublishAck | PublishReject | PublishNotSent>; // throws on unknown outcome
  /** remoteHandle = the id recorded via hooks.recordHandle (if any); lets an ambiguous publish be resolved exactly. */
  readback(m: Manifest, remoteId: string | null, remoteHandle?: string | null): Promise<Readback>;
  /** Eventual-consistency window after dispatch during which a proven absence is still not acted on (default ABSENCE_SETTLE_MS). */
  readonly absenceSettleMs?: number;
}
/** ADR-025 defaults: wait at least 15 min after dispatch before trusting an absence proof; at most 2 automatic re-attempts. */
export const ABSENCE_SETTLE_MS = 15 * 60_000;
export const MAX_ABSENCE_RETRIES = 2;

export type DispatchOutcome =
  | { status: 'NOT_READY'; preflight: PreflightResult }
  | { status: 'ACKNOWLEDGED'; remoteId: string } | { status: 'REJECTED'; code: string } | { status: 'UNKNOWN_REMOTE' } | { status: 'NOT_SENT'; code: string; job: string };

export async function dispatch(pool: Pool, scope: Scope, lease: Lease, inp: { publicationId: string; manifestId: string; approvalId: string; signingKey: Buffer; adapter: PublishAdapter; now?: Date; casRoot?: string; budgetReservationId?: string | null; leaseMs?: number; publishDeadlineMs?: number }): Promise<DispatchOutcome> {
  // tx1
  const pre = await withScope(pool, scope, async c => {
    await assertFence(c, lease);
    if (await cancelRequested(c, lease.jobId)) return { pf: { decision: 'DENIED' as const, findings: [{ level: 'DENIED' as const, code: 'cancel_requested' }] }, m: null as Manifest | null, bytes: null as Buffer | null };
    const pf = await preflight(c, { publicationId: inp.publicationId, manifestId: inp.manifestId, approvalId: inp.approvalId, signingKey: inp.signingKey, jobId: lease.jobId, campaignId: lease.campaignId,
      budgetReservationId: inp.budgetReservationId ?? null, recordWarmup: true, ...(inp.now && { now: inp.now }), ...(inp.casRoot && { casRoot: inp.casRoot }) });
    if (pf.decision !== 'READY') return { pf, m: null as Manifest | null, bytes: null as Buffer | null };
    const m = pf.manifest!;
    if (m.provider !== inp.adapter.provider) throw new Error('adapter/provider mismatch');
    if (lease.brandId !== m.brandId) throw new Error('job brand does not match manifest brand'); // review #1
    const bytes = readVerified(m.tenantId, m.brandId, m.assetSha256, inp.casRoot ?? DEFAULT_ROOT); // throws → rollback, no effect
    const payload = JSON.stringify({ manifestDigest: pf.digest });
    const ins = await c.query(
      `INSERT INTO oge.outbox(tenant_id, brand_id, job_id, logical_effect_key, provider, operation, payload, payload_sha256, state, fencing_token, budget_reservation_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'IN_FLIGHT',$9,$10)
       ON CONFLICT (tenant_id, logical_effect_key) DO UPDATE SET state='IN_FLIGHT', fencing_token=EXCLUDED.fencing_token, job_id=EXCLUDED.job_id, budget_reservation_id=EXCLUDED.budget_reservation_id
         WHERE oge.outbox.state='PENDING' AND oge.outbox.payload_sha256 = EXCLUDED.payload_sha256
       RETURNING id`,
      [m.tenantId, m.brandId, lease.jobId, m.logicalEffectKey, m.provider, m.operation, payload, sha256(payload), lease.token, inp.budgetReservationId ?? null]);
    if (!ins.rowCount) throw new Error('outbox conflict: effect already dispatched or payload changed');
    const up = await c.query(`UPDATE oge.publications SET state='IN_FLIGHT', dispatched_at=now() WHERE id=$1 AND manifest_id=$2 AND state IN ('RELEASED','LOCAL_SCHEDULED','PREFLIGHT')`, [inp.publicationId, inp.manifestId]);
    if (up.rowCount !== 1) throw new Error('publication not releasable'); // rolls back the outbox insert (review #1)
    await transitionIn(c, lease, 'RUNNING');
    return { pf, m, bytes };
  });
  if (!pre.m || !pre.bytes) return { status: 'NOT_READY', preflight: pre.pf };
  const m = pre.m;

  // network — outside any transaction
  let res: PublishAck | PublishReject | PublishNotSent | null = null;
  const hooks: PublishHooks = {
    recordHandle: handle => withScope(pool, scope, async c => {
      await assertFence(c, lease); // lease lost → throws → adapter must not make the effectful call
      const u = await c.query(`UPDATE oge.outbox SET remote_handle=$3 WHERE tenant_id=$1 AND logical_effect_key=$2 AND state='IN_FLIGHT'`, [m.tenantId, m.logicalEffectKey, handle]);
      if (u.rowCount !== 1) throw new Error('outbox not in flight');
    }),
  };
  // Audit H3: keep the lease alive for the whole (possibly slow) upload; a lost heartbeat does not abort the call (that could
  // itself be ambiguous) but the outcome is then recorded under the outbox fencing token instead of the job lease (below).
  const leaseMs = inp.leaseMs ?? 30_000;
  const hb = setInterval(() => { heartbeat(pool, lease, leaseMs).catch(() => undefined); }, Math.max(1000, Math.floor(leaseMs / 3)));
  // Adapter receives a private copy of bytes and a frozen manifest copy: it can mutate neither what we hashed nor what tx2 uses.
  const mFrozen = Object.freeze(structuredClone(m)) as Manifest;
  // Overall deadline (audit H3 follow-up): a hung adapter cannot hold the lease forever — past the deadline the outcome is
  // ambiguous (UNKNOWN_REMOTE), the heartbeat stops and normal recovery applies. Never retried automatically.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>(r => { timer = setTimeout(() => r(null), inp.publishDeadlineMs ?? 15 * 60_000); });
  try { res = await Promise.race([inp.adapter.publish(mFrozen, { sha256: m.assetSha256, bytes: Buffer.from(pre.bytes) }, m.logicalEffectKey, hooks), deadline]); } catch { res = null; }
  finally { clearTimeout(timer); clearInterval(hb); }
  // Audit M-2: an "accepted" without a usable remote id is not an acknowledgement.
  if (res?.kind === 'accepted' && (typeof res.remoteId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(res.remoteId))) res = null;

  // tx2
  const out = await withScope(pool, scope, async c => {
    const fenced = await assertFence(c, lease).then(() => true, () => false);
    if (!fenced) {
      // Lease lost while the call ran. The effect is still ours: the outbox row carries our fencing token and no one else can
      // dispatch this logical effect. Record what we KNOW against that token; the job itself is left to lease recovery.
      if (res && res.kind === 'accepted') {
        await c.query(`UPDATE oge.outbox SET state='ACKNOWLEDGED', remote_id=$4 WHERE tenant_id=$1 AND logical_effect_key=$2 AND fencing_token=$3::bigint AND state IN ('IN_FLIGHT','UNKNOWN_REMOTE')`, [m.tenantId, m.logicalEffectKey, lease.token, res.remoteId]);
        await c.query(`UPDATE oge.publications SET state='ACKNOWLEDGED', remote_id=$2 WHERE id=$1 AND state IN ('IN_FLIGHT','UNKNOWN_REMOTE')`, [inp.publicationId, res.remoteId]);
        return { status: 'ACKNOWLEDGED' as const, remoteId: res.remoteId, leaseLost: true };
      }
      return { status: 'UNKNOWN_REMOTE' as const, leaseLost: true };
    }
    const one = async (sql: string, params: unknown[]) => { const r = await c.query(sql, params); if (r.rowCount !== 1) throw new Error('tx2: expected exactly one row'); };
    if (res === null) {
      await c.query(`UPDATE oge.outbox SET state='UNKNOWN_REMOTE' WHERE tenant_id=$1 AND logical_effect_key=$2`, [m.tenantId, m.logicalEffectKey]);
      await c.query(`UPDATE oge.publications SET state='UNKNOWN_REMOTE' WHERE id=$1`, [inp.publicationId]);
      await transitionIn(c, lease, 'UNKNOWN_REMOTE', { error: 'publish outcome unknown (network/timeout)' });
      return { status: 'UNKNOWN_REMOTE' as const };
    }
    if (res.kind === 'not_sent') {
      // Proven pre-effect failure: the effect is released for a later, fresh attempt (same logical effect key → no duplicate).
      await c.query(`UPDATE oge.outbox SET state='PENDING', remote_status=$3 WHERE tenant_id=$1 AND logical_effect_key=$2 AND state='IN_FLIGHT'`, [m.tenantId, m.logicalEffectKey, `not_sent:${res.code}`]);
      await c.query(`UPDATE oge.publications SET state='RELEASED', dispatched_at=NULL WHERE id=$1 AND state='IN_FLIGHT'`, [inp.publicationId]);
      const job = await failIn(c, lease, `not_sent: ${res.code}`, { retryable: res.retryable, ...(res.retryAfterMs !== undefined && { retryAfterMs: res.retryAfterMs }) });
      return { status: 'NOT_SENT' as const, code: res.code, job };
    }
    if (res.kind === 'rejected') {
      await one(`UPDATE oge.outbox SET state='REJECTED', remote_status=$3 WHERE tenant_id=$1 AND logical_effect_key=$2 AND state='IN_FLIGHT'`, [m.tenantId, m.logicalEffectKey, res.code]);
      await one(`UPDATE oge.publications SET state='REJECTED' WHERE id=$1 AND state='IN_FLIGHT'`, [inp.publicationId]);
      await transitionIn(c, lease, 'FAILED_TERMINAL', { error: `rejected: ${res.code}` });
      return { status: 'REJECTED' as const, code: res.code };
    }
    await one(`UPDATE oge.outbox SET state='ACKNOWLEDGED', remote_id=$3 WHERE tenant_id=$1 AND logical_effect_key=$2 AND state='IN_FLIGHT'`, [m.tenantId, m.logicalEffectKey, res.remoteId]);
    await one(`UPDATE oge.publications SET state='ACKNOWLEDGED', remote_id=$2 WHERE id=$1 AND state='IN_FLIGHT'`, [inp.publicationId, res.remoteId]);
    await transitionIn(c, lease, 'WAIT_REMOTE'); // ack != published; releases the lease (WAIT_REMOTE is not lease-held)
    return { status: 'ACKNOWLEDGED' as const, remoteId: res.remoteId };
  });
  // Audit M-3: a rejected paid effect gives its reservation back (otherwise it stays locked: one reservation ↔ one effect).
  if (out.status === 'REJECTED' && inp.budgetReservationId) await release(pool, scope, inp.budgetReservationId).catch(() => undefined);
  if ('leaseLost' in out) { const { leaseLost: _l, ...rest } = out; return rest as DispatchOutcome; }
  return out;
}

export type ReconcileOutcome = 'PUBLIC_VERIFIED' | 'PRIVATE_VERIFIED' | 'REMOTE_PROCESSING' | 'UNRESOLVED' | 'QUARANTINED' | 'ABSENT_RETRY';

/** Authoritative readback. HTTP 200 / ack alone never counts as published. */
export async function reconcile(pool: Pool, scope: Scope, inp: { publicationId: string; adapter: PublishAdapter;
  /** Directive 003 §2: confirms a request-only AI label through a VALIDATED verification route; null → exception review. */
  disclosureCheck?: (m: Manifest, remoteId: string) => Promise<boolean | null>; now?: Date }): Promise<ReconcileOutcome> {
  // Review #12: the manifest is loaded from the publication row and digest-verified, never taken from the caller.
  const cur = await withScope(pool, scope, async c => (await c.query(
    `SELECT p.state, p.remote_id, p.dispatched_at, m.canonical, m.digest, o.remote_handle, o.job_id FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id
       LEFT JOIN oge.outbox o ON o.tenant_id=p.tenant_id AND o.logical_effect_key = m.logical_effect_key WHERE p.id=$1`, [inp.publicationId])).rows[0]);
  if (!cur || !['ACKNOWLEDGED', 'UNKNOWN_REMOTE', 'REMOTE_PROCESSING', 'IN_FLIGHT'].includes(cur.state)) return 'UNRESOLVED';
  const parsed = parseCanonical(cur.canonical);
  if (parsed.digest !== cur.digest) return 'UNRESOLVED';
  const m = parsed.manifest;
  let rb: Readback;
  try { rb = await inp.adapter.readback(m, cur.remote_id, cur.remote_handle ?? null); } catch { return 'UNRESOLVED'; }
  const set = async (state: string, outbox: string, extra: { remoteId?: string; vis?: string; labels?: unknown } = {}) =>
    withScope(pool, scope, async c => {
      await c.query(`UPDATE oge.publications SET state=$2, remote_id=COALESCE($3, remote_id), observed_visibility=$4, observed_labels=$5::jsonb, verified_at = CASE WHEN $2 LIKE '%VERIFIED' THEN now() ELSE verified_at END WHERE id=$1`,
        [inp.publicationId, state, extra.remoteId ?? null, extra.vis ?? null, extra.labels === undefined ? null : JSON.stringify(extra.labels)]);
      await c.query(`UPDATE oge.outbox SET state=$3, remote_id=COALESCE($4, remote_id) WHERE tenant_id=$1 AND logical_effect_key=$2`, [m.tenantId, m.logicalEffectKey, outbox, extra.remoteId ?? null]);
      // Audit H3: the job follows the remote truth (no limbo in WAIT_REMOTE/UNKNOWN_REMOTE, no re-claim after verification).
      if (state.endsWith('VERIFIED')) await completeFromRemote(c, cur.job_id ?? null, 'SUCCEEDED', 'verified');
      else if (state === 'QUARANTINED') await completeFromRemote(c, cur.job_id ?? null, 'QUARANTINED', 'readback mismatch');
    });
  if (!rb.found) {
    // ADR-025: only a provider-PROVEN absence (after the settle window, within the retry budget) re-opens the SAME logical effect.
    // Anything else stays UNKNOWN_REMOTE/ACK for provider/human reconciliation — never an automatic re-post on "not found".
    if (rb.absence && cur.state !== 'IN_FLIGHT') return reopenAfterProvenAbsence(pool, scope, { publicationId: inp.publicationId, m, jobId: cur.job_id ?? null,
      dispatchedAt: cur.dispatched_at ?? null, basis: rb.absence.basis, settleMs: inp.adapter.absenceSettleMs ?? ABSENCE_SETTLE_MS, now: inp.now ?? new Date() });
    return 'UNRESOLVED';
  }
  // Audit M-2: without remote_id AND handle, only a provider-side idempotency-key match may be adopted.
  if (!cur.remote_id && !cur.remote_handle && rb.matchedBy !== 'idempotency_key') return 'UNRESOLVED';
  // Audit M-2: with no remote_id yet, the readback must be the exact object we recorded before the effect (remote_handle).
  const swapFrom = !!rb.replacesRemoteId && !!rb.remoteId && (rb.replacesRemoteId === cur.remote_id || (!cur.remote_id && rb.replacesRemoteId === cur.remote_handle));   // exact held-id → final-id resolution
  const conflicts = (rb.accountExternalId !== m.accountExternalId) || !rb.remoteId || (cur.remote_id && cur.remote_id !== rb.remoteId && !swapFrom)
    || (!cur.remote_id && cur.remote_handle && cur.remote_handle !== rb.remoteId && !swapFrom);
  if (conflicts) { await set('QUARANTINED', 'QUARANTINED'); return 'QUARANTINED'; }
  if (rb.status === 'unpublished') return 'UNRESOLVED'; // container exists, never published: human/provider decision, no auto re-finish
  if (rb.status === 'processing') { await set('REMOTE_PROCESSING', 'ACKNOWLEDGED', { remoteId: rb.remoteId! }); return 'REMOTE_PROCESSING'; }
  if (rb.status !== 'published') { await set('QUARANTINED', 'QUARANTINED', { remoteId: rb.remoteId! }); return 'QUARANTINED'; }
  // A label we REQUIRE (true) must be observed true. A label we did not set (false) must not be observed true; null ("not readable
  // via API") is acceptable only for a false label. A required label that cannot be read back → QUARANTINED for human check.
  if (rb.labels && rb.labels.synthetic === null && m.disclosures.synthetic && inp.disclosureCheck && rb.remoteId) {
    const v = await inp.disclosureCheck(m, rb.remoteId).catch(() => null);
    if (v === true) rb = { ...rb, labels: { ...rb.labels, synthetic: true } };       // confirmed via validated route (evidence stored)
  }
  const lab = (want: boolean, got: unknown) => typeof got === 'boolean' ? got === want : (got === null && want === false);
  const labelsOk = !!rb.labels && typeof rb.labels.own_brand === 'boolean' && rb.labels.own_brand === m.disclosures.own_brand
    && lab(m.disclosures.synthetic, rb.labels.synthetic) && lab(m.disclosures.paid_partnership, rb.labels.paid_partnership);
  if (!labelsOk || rb.visibility !== m.visibility) { await set('QUARANTINED', 'QUARANTINED', { remoteId: rb.remoteId!, vis: rb.visibility ?? 'unknown', labels: rb.labels ?? null }); return 'QUARANTINED'; }
  const state = m.visibility === 'public' ? 'PUBLIC_VERIFIED' : 'PRIVATE_VERIFIED';
  await set(state, 'VERIFIED', { remoteId: rb.remoteId!, vis: rb.visibility, labels: rb.labels });
  return state;
}

/**
 * ADR-025: the provider proved the effect was never created. In ONE transaction, and only if the publication is still unresolved,
 * the settle window has passed and the retry budget is not spent: the outbox row of the SAME logical effect returns to PENDING (its
 * handle/remote id cleared), the publication returns to RELEASED (no dispatch slot consumed), and the publish job gets exactly one more
 * attempt. Exhausted budget → QUARANTINED for a human. Every step is audited with the basis. A second dispatch can only happen through
 * dispatch(), i.e. a fresh preflight (approval, epoch, stops, caps) — nothing is re-sent from here.
 */
export async function reopenAfterProvenAbsence(pool: Pool, scope: Scope, a: { publicationId: string; m: Manifest; jobId: string | null; dispatchedAt: Date | null; basis: string; settleMs: number; now: Date; actor?: string;
    /** runs in the SAME transaction once the reopen (or the exhausted-retries quarantine) is written — e.g. the operator path closes its human task + audits there, so a failure rolls both back */
    onApplied?: (c: Client, outcome: 'ABSENT_RETRY' | 'QUARANTINED') => Promise<unknown> }): Promise<ReconcileOutcome> {
  // no dispatch time → cannot prove the settle window has passed → fail closed
  if (!a.dispatchedAt || a.now.getTime() - a.dispatchedAt.getTime() < a.settleMs) return 'UNRESOLVED';
  return withScope(pool, scope, async c => {
    const p = (await c.query(`SELECT state FROM oge.publications WHERE id=$1 FOR UPDATE`, [a.publicationId])).rows[0];
    if (!p || !['UNKNOWN_REMOTE', 'ACKNOWLEDGED'].includes(p.state)) return 'UNRESOLVED';
    // the publish job must be re-runnable too, else a RELEASED publication would have no job to dispatch it: check BEFORE any write
    if (a.jobId) { const j = (await c.query(`SELECT state FROM oge.jobs WHERE id=$1 FOR UPDATE`, [a.jobId])).rows[0];
      if (!j || !['UNKNOWN_REMOTE', 'WAIT_REMOTE'].includes(j.state)) return 'UNRESOLVED'; }
    const prior = (await c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action='publication.absence_reopened' AND object_type='publication' AND object_id=$1`, [a.publicationId])).rows[0].n as number;
    const audit = (action: string, detail: unknown) => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,$4,'publication',$5,$6::jsonb)`,
      [a.m.tenantId, a.m.brandId, a.actor ?? 'reconciler', action, a.publicationId, JSON.stringify(detail)]);
    if (prior >= MAX_ABSENCE_RETRIES) {
      await c.query(`UPDATE oge.publications SET state='QUARANTINED' WHERE id=$1`, [a.publicationId]);
      await c.query(`UPDATE oge.outbox SET state='QUARANTINED', remote_status=$3 WHERE tenant_id=$1 AND logical_effect_key=$2`, [a.m.tenantId, a.m.logicalEffectKey, `absence_retries_exhausted:${a.basis}`.slice(0, 200)]);
      await completeFromRemote(c, a.jobId, 'QUARANTINED', `absence proven ${prior + 1}x (${a.basis}): human decision`);
      await audit('publication.absence_retries_exhausted', { basis: a.basis, retries: prior });
      if (a.onApplied) await a.onApplied(c, 'QUARANTINED');
      return 'QUARANTINED';
    }
    const o = await c.query(`UPDATE oge.outbox SET state='PENDING', remote_id=NULL, remote_handle=NULL, remote_status=$3 WHERE tenant_id=$1 AND logical_effect_key=$2 AND state IN ('UNKNOWN_REMOTE','ACKNOWLEDGED')`,
      [a.m.tenantId, a.m.logicalEffectKey, `absence_proven:${a.basis}`.slice(0, 200)]);
    if (o.rowCount !== 1) return 'UNRESOLVED';
    await c.query(`UPDATE oge.publications SET state='RELEASED', remote_id=NULL, dispatched_at=NULL WHERE id=$1`, [a.publicationId]);
    if (a.jobId) await c.query(`UPDATE oge.jobs SET state='RETRYABLE', run_after=now(), lease_owner=NULL, lease_expires_at=NULL, max_attempts=LEAST(20, GREATEST(max_attempts, attempts + 1)),
        last_error=$2 WHERE id=$1 AND state IN ('UNKNOWN_REMOTE','WAIT_REMOTE')`, [a.jobId, `absence proven (${a.basis}): one more attempt`.slice(0, 500)]);
    await audit('publication.absence_reopened', { basis: a.basis, attempt: prior + 1, logicalEffectKey: a.m.logicalEffectKey });
    if (a.onApplied) await a.onApplied(c, 'ABSENT_RETRY');
    return 'ABSENT_RETRY';
  });
}

