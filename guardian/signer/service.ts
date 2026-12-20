/**
 * Guardian signer service (ADR-022). The ONLY principal that can produce trusted automatic approvals / provider-fact evidence:
 *  - its own Ed25519 private key (admin keychain `guardian/decision-signer`; never in oge_app processes),
 *  - its own DB role `oge_guardian` (NOT a member of oge_app; least-privilege grants of 0031; RLS/trigger checks bind the
 *    trust-bearing INSERT/UPDATE to this role),
 *  - a NARROW interface (`GuardianApi`): identifiers only. It never accepts caller-supplied conclusions, thresholds, outputs or
 *    clocks; it RE-READS the database (policy inputs) and the provider (readbacks) itself and then signs/records.
 * `GuardianApi` is implemented in-process by `GuardianService` and over a Unix socket by `GuardianClient` (socket.ts).
 */
import crypto from 'node:crypto';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { evaluateBrief, type AutonomyPolicy, type Decision } from '../policies/brief-autonomy.js';
import { attest } from '../permissions/evidence-attest.js';
import { signBriefDecision } from './decision.js';
import { crosspostSubject, tiktokBusinessSubject } from './subjects.js';
import type { GenerationAdapter } from '../../engines/production/generation.js';
import { executeFactStep, FACT_STEP_KEYS, PLANS, type OnboardingDeps, type Platform, type StepCtx, type StepResult } from '../../engines/account-lifecycle/onboarding.js';

export type BrandScope = Scope & { brandId: string };
export interface GuardianApi {
  /** Re-evaluates the brief policy; if (and only if) it holds, signs the decision, records it (oge_guardian) and approves the brief. */
  decideBrief(scope: BrandScope, briefId: string): Promise<Decision>;
  /** Re-reads the provider and, on success, completes an automatic fact step (ownership_readback | health_check) as oge_guardian. */
  completeFactStep(scope: BrandScope, runId: string, key: string): Promise<StepResult>;
  /** Re-reads the provider's ownership readback for a registered account and records attested `owner` evidence. */
  attestOwnership(scope: BrandScope, accountId: string): Promise<AttestOutcome>;
  /** Re-reads the provider's auto-crosspost setting between two accounts and records attested `policy` evidence + the link state. */
  attestCrosspostPolicy(scope: BrandScope, sourceAccountId: string, targetAccountId: string): Promise<AttestOutcome>;
  /**
   * H4 (0036): re-reads a generation job's remote status from the provider with the Guardian's OWN adapter, downloads the outputs
   * itself and, only if the provider reports success AND every output matches (sha256 + size) an asset the worker ingested for
   * this brand, records the job SUCCEEDED with the provider-reported cost. Identifiers only: the caller supplies no outputs/costs.
   */
  completeGeneration(scope: BrandScope, jobId: string): Promise<GenerationCompletion>;
  /**
   * WP-3: TikTok API for Business publish eligibility. Re-reads token_info with the account's credential: the token must belong to THIS account (open_id)
   * and carry `video.publish`. The media host is the Guardian's OWN configuration (never the request); no provider route exposes the verified URL
   * properties, so the host part is recorded as operator-declared in the evidence source. Records `policy` evidence on tiktokBusinessSubject(account, host).
   */
  attestTiktokBusinessEligibility(scope: BrandScope, accountId: string): Promise<AttestOutcome>;
}
export type GenerationCompletion = { ok: true; outputs: { sha256: string; storageKey: string; byteSize: number; mime: string }[]; actualMinor: number } | { ok: false; reason: string };
/** The provider surface the Guardian needs to verify a generation (its own credentials; never the worker's adapter instance). */
export type GenerationReadback = Pick<GenerationAdapter, 'status' | 'download'>;
export type AttestOutcome = { ok: true; evidenceId: string; validUntil: string; observed: Record<string, unknown> } | { ok: false; reason: string };

/** Provider readbacks the Guardian performs ITSELF (credentials for these live with the Guardian, not with oge_app). */
export interface GuardianProviderDeps extends Omit<OnboardingDeps, 'guardian'> {
  /** Provider-observed state of automatic sharing source → target ("on" | "off" | "unknown"). */
  readCrosspostSetting?(scope: Scope, source: { platform: string; subjectId: string }, target: { platform: string; subjectId: string }): Promise<'on' | 'off' | 'unknown'>;
  /** TikTok API for Business token_info readback for the account's own credential (null = the provider does not show this account for the token). */
  readbackTiktokBusiness?(scope: Scope, subjectId: string): Promise<{ subjectId: string; scopes: string[] } | null>;
}
export interface GuardianConfig {
  pool: Pool;                       // connected as oge_guardian
  privateKey: crypto.KeyObject;     // Ed25519; registered (public half) under purposes guardian_decision + guardian_fact
  principal?: string;               // registry principal, default 'guardian-signer'
  policy?: AutonomyPolicy;          // fixed at construction — NOT request-controlled
  deps?: GuardianProviderDeps;      // provider readbacks; absent → fact operations refuse
  generation?: (provider: string) => GenerationReadback | null;   // generation readbacks (H4); absent → completion refuses (jobs wait)
  maxOutputBytes?: number;          // per output, default 512 MiB
  now?: () => Date;
  factTtlMs?: number;               // validity of attested owner/policy facts (default 14 days)
  tiktokMediaHost?: string;         // WP-3: the verified media host (Guardian's own config: OGE_TIKTOK_BUSINESS_MEDIA_BASE); absent → eligibility refuses
}
export const GUARDIAN_PRINCIPAL = 'guardian-signer';
export { crosspostSubject };

export class GuardianService implements GuardianApi {
  private principal: string; private now: () => Date; private ttl: number;
  constructor(private cfg: GuardianConfig) {
    if (cfg.privateKey?.type !== 'private' || cfg.privateKey.asymmetricKeyType !== 'ed25519') throw new Error('guardian needs an Ed25519 private key');
    this.principal = cfg.principal ?? GUARDIAN_PRINCIPAL; this.now = cfg.now ?? (() => new Date()); this.ttl = cfg.factTtlMs ?? 14 * 24 * 3600_000;
  }

  async decideBrief(scope: BrandScope, briefId: string): Promise<Decision> {
    const d = await evaluateBrief(this.cfg.pool, scope, briefId, undefined, this.cfg.policy, this.now());
    if (!d.approved || !d.digest) return d;
    await withScope(this.cfg.pool, scope, async c => {
      const b = (await c.query(`SELECT tenant_id, brand_id, oge.brief_digest(b) AS digest FROM oge.creative_briefs b WHERE id=$1 AND status='draft'`, [briefId])).rows[0];
      if (!b || b.digest !== d.digest) throw new Error('brief changed during evaluation');   // the digest we sign is the digest in the DB right now
      const signature = signBriefDecision({ tenantId: b.tenant_id, brandId: b.brand_id, briefId, digest: d.digest!, risk: 'low', checks: d.checks, decidedBy: this.principal }, this.cfg.privateKey);
      await c.query(`INSERT INTO oge.brief_approvals(tenant_id, brand_id, brief_id, mode, risk_class, content_digest, checks, decided_by, signature) VALUES ($1,$2,$3,'auto','low',$4,$5::jsonb,$6,$7)`,
        [b.tenant_id, b.brand_id, briefId, d.digest, JSON.stringify(d.checks), this.principal, signature]);
      await c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [briefId]);
      await this.audit(c, b.tenant_id, b.brand_id, 'guardian.brief_auto_approved', 'creative_brief', briefId, { digest: d.digest });
    });
    return d;
  }

  async completeFactStep(scope: BrandScope, runId: string, key: string): Promise<StepResult> {
    if (!FACT_STEP_KEYS.has(key)) throw new Error(`not a fact step: ${key}`);
    if (!this.cfg.deps) return { retry: 'guardian_unavailable: guardian has no provider readback configured', afterMs: 60_000 };
    // Re-read everything from the DB: the engine's claim (status running) and the outputs of the steps BEFORE this one.
    const st = await withScope(this.cfg.pool, scope, async c => {
      const run = (await c.query(`SELECT platform, plan_version, status FROM oge.onboarding_runs WHERE id=$1`, [runId])).rows[0];
      if (!run || ['completed', 'failed', 'cancelled'].includes(run.status)) return null;
      const steps = (await c.query(`SELECT key, kind, status, output, operator_input, attempts FROM oge.onboarding_steps WHERE run_id=$1 ORDER BY ordinal`, [runId])).rows;
      const cur = steps.find(s => s.status !== 'done' && s.status !== 'skipped');
      if (!cur || cur.key !== key || cur.status !== 'running') return null;               // only the step the engine claimed, in order
      return { platform: run.platform as Platform, version: run.plan_version as number, attempts: cur.attempts as number,
        // Trust: assisted steps contribute their OPERATOR-confirmed input only (an app session may write `output` when it completes a confirmed step);
        // fact steps contribute their Guardian-written output (guarded by 0031); other auto steps (brand-forgeable) contribute nothing.
        outputs: Object.fromEntries(steps.filter(s => s.status === 'done' && (s.kind === 'assisted' || FACT_STEP_KEYS.has(s.key))).map(s => [s.key, s.kind === 'assisted' ? (s.operator_input ?? {}) : s.output])) as Record<string, Record<string, unknown>>, operatorInput: cur.operator_input };
    });
    if (!st) return { retry: 'step is not the claimed running step of this run', afterMs: 30_000 };
    if (PLANS[st.platform].version !== st.version) return { fail: `plan version mismatch (v${st.version})` };
    const ctx: StepCtx = { scope: { tenantId: scope.tenantId, brandId: scope.brandId }, runId, attempt: st.attempts, previous: {}, outputs: st.outputs, operatorInput: st.operatorInput, deps: { ...this.cfg.deps, guardian: undefined } as OnboardingDeps, pool: this.cfg.pool };
    const r = await executeFactStep(st.platform, key, ctx);
    if ('done' in r) await withScope(this.cfg.pool, scope, async c => {
      const u = await c.query(`UPDATE oge.onboarding_steps SET status='done', output=$3::jsonb, error=NULL WHERE run_id=$1 AND key=$2 AND status='running'`, [runId, key, JSON.stringify(r.output ?? {})]);
      if (!u.rowCount) throw new Error('step was not running');
      await this.audit(c, scope.tenantId, scope.brandId, 'guardian.fact_step_done', 'onboarding_step', `${runId}/${key}`, { platform: st.platform });
    });
    return r;
  }

  async attestOwnership(scope: BrandScope, accountId: string): Promise<AttestOutcome> {
    if (!this.cfg.deps) return { ok: false, reason: 'guardian_unavailable: no provider readback configured' };
    const a = await withScope(this.cfg.pool, scope, async c => (await c.query(`SELECT platform, provider_subject_id, owner_business_ref FROM oge.account_registry WHERE id=$1`, [accountId])).rows[0]);
    if (!a) return { ok: false, reason: 'account not visible in scope' };
    const rb = await this.cfg.deps.readbackAccount(scope, a.platform as Platform, { subjectId: a.provider_subject_id });
    if (!rb) return { ok: false, reason: 'provider does not show the account' };
    if (rb.subjectId !== a.provider_subject_id) return { ok: false, reason: 'provider readback shows a different subject' };
    if (a.owner_business_ref && rb.ownerBusinessId !== a.owner_business_ref) return { ok: false, reason: 'provider readback shows a different owning business' };
    const ev = await this.record(scope, 'owner', 'account', a.provider_subject_id, 'guardian-provider-readback');
    return { ...ev, observed: { subjectId: rb.subjectId, ownerBusinessId: rb.ownerBusinessId ?? null, grantedPermissions: rb.grantedPermissions ?? [] } };
  }

  async attestCrosspostPolicy(scope: BrandScope, sourceAccountId: string, targetAccountId: string): Promise<AttestOutcome> {
    if (!this.cfg.deps?.readCrosspostSetting) return { ok: false, reason: 'no crosspost readback configured' };
    const acc = await withScope(this.cfg.pool, scope, async c => (await c.query(`SELECT id, platform, provider_subject_id FROM oge.account_registry WHERE id = ANY($1::uuid[])`, [[sourceAccountId, targetAccountId]])).rows);
    const src = acc.find(x => x.id === sourceAccountId), dst = acc.find(x => x.id === targetAccountId);
    if (!src || !dst || sourceAccountId === targetAccountId) return { ok: false, reason: 'accounts not visible in scope' };
    const setting = await this.cfg.deps.readCrosspostSetting(scope, { platform: src.platform, subjectId: src.provider_subject_id }, { platform: dst.platform, subjectId: dst.provider_subject_id });
    if (setting === 'unknown') return { ok: false, reason: 'provider did not report the setting' };
    const ev = await this.record(scope, 'policy', 'account_link', crosspostSubject(sourceAccountId, targetAccountId, setting), 'guardian-provider-readback');
    await withScope(this.cfg.pool, scope, async c => {
      const state = setting === 'off' ? 'false' : 'true';
      const up = await c.query(`UPDATE oge.account_links SET state=$3, evidence_id=$4, observed_at=now() WHERE source_account_id=$1 AND target_account_id=$2 AND link_kind='auto_crosspost'`, [sourceAccountId, targetAccountId, state, ev.evidenceId]);
      if (!up.rowCount) await c.query(`INSERT INTO oge.account_links(tenant_id, brand_id, source_account_id, target_account_id, link_kind, state, evidence_id) VALUES ($1,$2,$3,$4,'auto_crosspost',$5,$6)`, [scope.tenantId, scope.brandId, sourceAccountId, targetAccountId, state, ev.evidenceId]);
    });
    return { ...ev, observed: { setting } };
  }

  async attestTiktokBusinessEligibility(scope: BrandScope, accountId: string): Promise<AttestOutcome> {
    if (!this.cfg.deps?.readbackTiktokBusiness) return { ok: false, reason: 'guardian_unavailable: no tiktok business readback configured' };
    const host = (this.cfg.tiktokMediaHost ?? '').toLowerCase();
    if (!/^[a-z0-9.-]{3,253}$/.test(host) || !host.includes('.')) return { ok: false, reason: 'no verified media host configured for the guardian' };
    const a = await withScope(this.cfg.pool, scope, async c => (await c.query(`SELECT platform, provider_subject_id, status FROM oge.account_registry WHERE id=$1`, [accountId])).rows[0]);
    if (!a) return { ok: false, reason: 'account not visible in scope' };
    if (a.platform !== 'tiktok') return { ok: false, reason: 'not a tiktok account' };
    if (['REVOKED', 'BLOCKED_POLICY', 'RECONNECT'].includes(a.status)) return { ok: false, reason: `account is ${a.status}` };
    const rb = await this.cfg.deps.readbackTiktokBusiness(scope, a.provider_subject_id);
    if (!rb || rb.subjectId !== a.provider_subject_id) return { ok: false, reason: 'provider does not show this account for its credential' };
    if (!rb.scopes.includes('video.publish')) return { ok: false, reason: 'provider reports no video.publish scope' };
    const ev = await this.record(scope, 'policy', 'account', tiktokBusinessSubject(accountId, host), 'guardian-provider-readback;host=guardian-config');
    return { ...ev, observed: { subjectId: rb.subjectId, scopes: rb.scopes, host, hostSource: 'guardian-config (no provider route exposes verified URL properties)' } };
  }

  async completeGeneration(scope: BrandScope, jobId: string): Promise<GenerationCompletion> {
    const j = await withScope(this.cfg.pool, scope, async c => (await c.query(`SELECT id, provider, remote_id, status, estimated_minor FROM oge.generation_jobs WHERE id=$1`, [jobId])).rows[0]);
    if (!j) return { ok: false, reason: 'job not visible in scope' };
    if (!['SUBMITTED', 'RUNNING', 'CANCEL_REQUESTED'].includes(j.status)) return { ok: false, reason: `job is ${j.status}` };
    if (!j.remote_id) return { ok: false, reason: 'job has no remote id' };
    const rb = this.cfg.generation?.(j.provider) ?? null;
    if (!rb) return { ok: false, reason: `guardian_unavailable: no generation readback for ${j.provider}` };
    let st: Awaited<ReturnType<GenerationReadback['status']>>;
    try { st = await rb.status(j.remote_id); } catch (e) { return { ok: false, reason: `provider_state:error ${String((e as Error).message).slice(0, 120)}` }; }
    if (st.state !== 'succeeded') return { ok: false, reason: `provider_state:${st.state}` };
    if (!st.outputs?.length) return { ok: false, reason: 'provider reported success without outputs' };
    const seen: { sha256: string; byteSize: number; mime: string }[] = [];
    for (const o of st.outputs) {
      let b: Buffer; try { b = await rb.download(o.url); } catch (e) { return { ok: false, reason: `provider_download:error ${String((e as Error).message).slice(0, 120)}` }; }
      if (b.length === 0 || b.length > (this.cfg.maxOutputBytes ?? 512 * 1024 ** 2)) return { ok: false, reason: 'output size out of bounds' };
      seen.push({ sha256: crypto.createHash('sha256').update(b).digest('hex'), byteSize: b.length, mime: o.mime });
    }
    const assets = await withScope(this.cfg.pool, scope, async c => (await c.query(`SELECT sha256, byte_size, storage_key FROM oge.media_assets WHERE sha256 = ANY($1::text[]) AND origin='ai_generated'`, [seen.map(x => x.sha256)])).rows);
    const bySha = new Map(assets.map(a => [String(a.sha256).trim(), a]));
    const outputs: { sha256: string; storageKey: string; byteSize: number; mime: string }[] = [];
    for (const x of seen) {
      const a = bySha.get(x.sha256);
      if (!a || Number(a.byte_size) !== x.byteSize) return { ok: false, reason: 'outputs_not_ingested: the worker has not stored these exact bytes yet' };
      outputs.push({ sha256: x.sha256, storageKey: a.storage_key, byteSize: x.byteSize, mime: x.mime });
    }
    const cost = st.costMinor ?? Number(j.estimated_minor);
    const done = await withScope(this.cfg.pool, scope, async c => {
      const u = await c.query(`UPDATE oge.generation_jobs SET status='SUCCEEDED', outputs=$2, actual_minor=$3, remote_status='succeeded', finished_at=now() WHERE id=$1 AND status IN ('SUBMITTED','RUNNING','CANCEL_REQUESTED')`, [jobId, JSON.stringify(outputs), cost]);
      if (u.rowCount) await this.audit(c, scope.tenantId, scope.brandId, 'guardian.generation_completed', 'generation_job', jobId, { provider: j.provider, remoteId: j.remote_id, outputs: outputs.map(o => o.sha256), costMinor: cost });
      return (u.rowCount ?? 0) > 0;
    });
    return done ? { ok: true, outputs, actualMinor: cost } : { ok: false, reason: 'job changed concurrently' };
  }

  /** Signs and inserts a PASS evidence record (the Guardian is the verifier). */
  private async record(scope: BrandScope, kind: 'owner' | 'policy', subjectType: string, subjectRef: string, source: string): Promise<{ ok: true; evidenceId: string; validUntil: string }> {
    const validUntil = new Date(this.now().getTime() + this.ttl);
    const attestation = attest({ tenantId: scope.tenantId, brandId: scope.brandId, kind, subjectRef, verdict: 'PASS', validUntil: validUntil.toISOString(), verifiedBy: this.principal }, this.cfg.privateKey);
    const id = await withScope(this.cfg.pool, scope, async c => {
      const r = await c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_from, valid_until, attestation) VALUES ($1,$2,$3,$4,$5,$6,$7,'PASS',$8,$9,$10) RETURNING id`,
        [scope.tenantId, scope.brandId, kind, subjectType, subjectRef, source, this.principal, new Date(this.now().getTime() - 1000), validUntil, attestation]);
      await this.audit(c, scope.tenantId, scope.brandId, `guardian.attest_${kind}`, 'evidence', r.rows[0].id, { subjectRef });
      return r.rows[0].id as string;
    });
    return { ok: true, evidenceId: id, validUntil: validUntil.toISOString() };
  }
  private audit(c: import('../../infrastructure/database/db.js').Client, tenantId: string, brandId: string, action: string, objectType: string, objectId: string, detail: unknown) {
    return c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`, [tenantId, brandId, this.principal, action, objectType, objectId, JSON.stringify(detail)]);
  }
}
