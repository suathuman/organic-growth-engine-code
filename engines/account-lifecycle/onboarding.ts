/**
 * Resumable, assisted account onboarding (pre-live directive §3) on top of the account lifecycle state machine.
 *  - A run is created from a versioned PLAN (ordered steps) for one brand + platform; all state lives in PostgreSQL (0019).
 *  - `advanceOnboarding` executes steps in order until it reaches one that needs a human, fails, or the plan completes.
 *    A crash leaves a step 'running'; on the next advance a stale running step (> staleMs) is retried — handlers must be
 *    idempotent (they receive their previous output and attempt number). Nothing restarts from scratch.
 *  - 'assisted' steps (signup, identity verification, CAPTCHA, MFA, App Review, OAuth consent, UI-only profile fields) stop in
 *    'wait_user' with a concrete instruction. Only the OPERATOR (tenant session, DB-enforced) can confirm them; the confirmation
 *    is then VERIFIED by the step's `verify` (provider readback) before the step counts as done. OGE never bypasses those checks.
 *  - Steps that ASSERT PROVIDER FACTS (`ownership_readback`, `health_check`; FACT_STEP_KEYS) are completed only by the Guardian signer
 *    (ADR-022): the engine asks `deps.guardian.completeFactStep`, which re-reads the provider itself and writes the step as the
 *    oge_guardian DB role (0031 trigger). Without a Guardian the step cannot complete (fail closed, attempts are not consumed).
 *  - Provider operations are injected (`OnboardingDeps`) — real adapters plug in once credentials exist; tests use fakes.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import type { GuardianApi } from '../../guardian/signer/service.js';

export type Platform = 'google' | 'youtube' | 'instagram' | 'tiktok' | 'facebook' | 'meta_business';
export type StepResult =
  | { done: true; output?: Record<string, unknown> }
  | { waitUser: string; output?: Record<string, unknown> }
  | { retry: string; afterMs?: number }
  | { fail: string };
export interface StepCtx { scope: Required<Scope> & { brandId: string }; runId: string; attempt: number; previous: Record<string, unknown>; outputs: Record<string, Record<string, unknown>>; operatorInput: Record<string, unknown> | null; deps: OnboardingDeps; pool: Pool }
export interface StepDef { key: string; kind: 'auto' | 'assisted'; instruction?: (ctx: StepCtx) => string; run?: (ctx: StepCtx) => Promise<StepResult>; verify?: (ctx: StepCtx) => Promise<StepResult> }
export interface Plan { platform: Platform; version: number; steps: StepDef[] }

/** Provider + local operations a plan may call. Each returns facts observed from the provider (never assumed). */
export interface OnboardingDeps {
  validateBrandAssets(scope: Scope, platform: Platform): Promise<{ ok: boolean; problems: string[]; assets: Record<string, unknown> }>;
  provisionWorkspace(scope: Scope, platform: Platform, market: { locale: string; timezone: string; country: string }): Promise<{ profileDir: string }>;
  marketConfig(scope: Scope): Promise<{ locale: string; timezone: string; country: string } | null>;
  /** Readback of the account the operator says they created/connected: provider subject id + owner, or null if not found. */
  readbackAccount(scope: Scope, platform: Platform, hint: Record<string, unknown>): Promise<{ subjectId: string; handle?: string; ownerBusinessId?: string | null; grantedPermissions?: string[] } | null>;
  /** Apply API-settable profile fields; returns the fields the provider reports back afterwards. */
  applyProfile?(scope: Scope, platform: Platform, subjectId: string, fields: Record<string, unknown>): Promise<Record<string, unknown>>;
  readProfile(scope: Scope, platform: Platform, subjectId: string): Promise<Record<string, unknown>>;
  health(scope: Scope, platform: Platform, subjectId: string): Promise<{ ok: boolean; problems: string[] }>;
  /** Guardian signer client (in-process service or Unix-socket client). Absent → fact steps cannot complete. */
  guardian?: GuardianApi;
}

/** Steps whose `done` output is a provider-observed fact; completion is bound to the oge_guardian DB role (0031). */
export const FACT_STEP_KEYS: ReadonlySet<string> = new Set(['ownership_readback', 'health_check']);

/** Guardian side: runs a fact step's `run` with the Guardian's OWN provider deps and pool. Never called with caller-supplied outputs. */
export async function executeFactStep(platform: Platform, key: string, ctx: StepCtx): Promise<StepResult> {
  const def = PLANS[platform]?.steps.find(d => d.key === key);
  if (!def || def.kind !== 'auto' || !def.run || !FACT_STEP_KEYS.has(key)) throw new Error(`not a fact step: ${key}`);
  runPlatform.set(ctx, platform);
  try { return await def.run(ctx); } catch (e) { return { retry: `error: ${String((e as Error).message).slice(0, 200)}` }; }
}

const same = (want: Record<string, unknown>, got: Record<string, unknown>) => Object.keys(want).filter(k => String(got[k] ?? '') !== String(want[k] ?? ''));

/** Common steps; platform plans add their human-only steps and readbacks. */
const assets: StepDef = { key: 'brand_assets', kind: 'auto', run: async c => { const r = await c.deps.validateBrandAssets(c.scope, planPlatform(c)); return r.ok ? { done: true, output: r.assets } : { fail: `assets: ${r.problems.join('; ')}` }; } };
const market: StepDef = { key: 'market_config', kind: 'auto', run: async c => { const m = await c.deps.marketConfig(c.scope); return m ? { done: true, output: m } : { fail: 'no validated market for brand' }; } };
const workspace: StepDef = { key: 'browser_workspace', kind: 'auto', run: async c => ({ done: true, output: await c.deps.provisionWorkspace(c.scope, planPlatform(c), c.outputs.market_config as never) }) };
const readback = (label: string): StepDef => ({ key: 'ownership_readback', kind: 'auto', run: async c => {
  const hint = { ...(c.outputs.account_created ?? {}), ...(c.outputs.oauth_consent ?? {}) };
  const r = await c.deps.readbackAccount(c.scope, planPlatform(c), hint);
  if (!r) return { retry: `${label} not visible to the API yet`, afterMs: 60_000 };
  // Register the provider-observed account for this brand (simulation gap 5). The same provider account already registered to
  // ANOTHER brand is a conflict → human (one identity never serves two brands).
  const pl = planPlatform(c);
  if (['instagram', 'tiktok', 'youtube', 'facebook'].includes(pl)) {
    const reg = await withScope(c.pool, c.scope, async q => {
      const own = (await q.query(`SELECT id FROM oge.account_registry WHERE platform=$1 AND provider_subject_id=$2`, [pl, r.subjectId])).rows[0];
      if (own) return own.id as string;
      try {
        return (await q.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, display_handle, status) VALUES ($1,$2,$3,$4,$5,'OWNERSHIP_READBACK') RETURNING id`,
          [c.scope.tenantId, c.scope.brandId, pl, r.subjectId, r.handle ?? null])).rows[0].id as string;
      } catch (e) { if ((e as { code?: string }).code === '23505') return null; throw e; }   // unique (tenant, platform, subject) held by another brand
    });
    if (!reg) return { fail: `${label} ${r.subjectId} is already registered to another brand (conflict — operator review)` };
    await withScope(c.pool, c.scope, q => q.query(`UPDATE oge.onboarding_runs SET account_id=$2 WHERE id=$1`, [c.runId, reg]));
    return { done: true, output: { ...r, accountId: reg } };
  }
  return { done: true, output: r };
} });
const profile = (apiFields: string[], uiFields: string[]): StepDef[] => [
  { key: 'profile_api', kind: 'auto', run: async c => {
    const want = Object.fromEntries(apiFields.map(f => [f, (c.outputs.brand_assets as Record<string, unknown>)?.[f]]).filter(([, v]) => v !== undefined));
    if (!Object.keys(want).length) return { done: true, output: { applied: [] } };
    const subj = String((c.outputs.ownership_readback as Record<string, unknown>).subjectId);
    if (!c.deps.applyProfile) return { fail: 'profile API not available for platform' };
    const got = await c.deps.applyProfile(c.scope, planPlatform(c), subj, want);
    const diff = same(want, got);
    return diff.length ? { retry: `provider did not reflect: ${diff.join(',')}` } : { done: true, output: { applied: Object.keys(want) } };
  } },
  ...(uiFields.length ? [{ key: 'profile_ui', kind: 'assisted' as const,
    instruction: (c: StepCtx) => `In the dedicated OGE browser profile (${(c.outputs.browser_workspace as { profileDir?: string })?.profileDir}), set: ${uiFields.map(f => `${f} = ${JSON.stringify((c.outputs.brand_assets as Record<string, unknown>)?.[f])}`).join('; ')}. Then confirm here.`,
    verify: async (c: StepCtx): Promise<StepResult> => {
      const subj = String((c.outputs.ownership_readback as Record<string, unknown>).subjectId);
      const want = Object.fromEntries(uiFields.map(f => [f, (c.outputs.brand_assets as Record<string, unknown>)?.[f]]));
      const diff = same(want, await c.deps.readProfile(c.scope, planPlatform(c), subj));
      return diff.length ? { waitUser: `Readback still differs for: ${diff.join(', ')} — please correct and confirm again.` } : { done: true as const, output: { verified: uiFields } };
    } }] : []),
];
const health: StepDef = { key: 'health_check', kind: 'auto', run: async c => {
  const h = await c.deps.health(c.scope, planPlatform(c), String((c.outputs.ownership_readback as Record<string, unknown>).subjectId));
  return h.ok ? { done: true, output: h } : { retry: `health: ${h.problems.join('; ')}`, afterMs: 300_000 };
} };
const human = (key: string, text: string): StepDef => ({ key, kind: 'assisted', instruction: c => `${text} Use ONLY the dedicated OGE browser profile ${(c.outputs.browser_workspace as { profileDir?: string })?.profileDir ?? ''} — never a personal profile. Identity checks, CAPTCHA and MFA are completed by you.` });

export const PLANS: Record<Platform, Plan> = {
  google: { platform: 'google', version: 1, steps: [assets, market, workspace,
    human('account_created', 'Create the brand Google account (or sign in to the existing one) and complete phone/identity verification and 2-step verification.'), readback('Google account'), health] },
  youtube: { platform: 'youtube', version: 1, steps: [assets, market, workspace,
    human('account_created', 'In YouTube, create the Brand Account channel for this brand (channel name/handle from the asset sheet).'),
    human('oauth_consent', 'Open the OGE OAuth consent link and grant the requested YouTube scopes to the brand channel.'),
    readback('YouTube channel'), ...profile(['description', 'keywords', 'country'], ['avatar', 'banner']), health] },
  instagram: { platform: 'instagram', version: 1, steps: [assets, market, workspace,
    human('account_created', 'Create the Instagram account, switch it to a Professional (Business/Creator) account and link it to the brand Facebook Page.'),
    human('oauth_consent', 'Open the OGE Meta login link and grant the Instagram permissions for this account.'),
    readback('Instagram professional account'), ...profile([], ['biography', 'website', 'avatar', 'username']), health] },
  tiktok: { platform: 'tiktok', version: 1, steps: [assets, market, workspace,
    human('account_created', 'Create the TikTok account (switch to a Business account if the brand route requires it).'),
    human('oauth_consent', 'Open the OGE TikTok authorization link and grant the requested scopes.'),
    readback('TikTok account'), ...profile([], ['bio', 'website', 'avatar', 'username']), health] },
  facebook: { platform: 'facebook', version: 1, steps: [assets, market, workspace,
    human('account_created', 'In Meta Business Suite create the brand Facebook Page inside the brand Business Portfolio.'),
    human('oauth_consent', 'Open the OGE Meta login link and grant the Page permissions.'),
    readback('Facebook Page'), ...profile(['about', 'website'], ['avatar', 'cover']), health] },
  meta_business: { platform: 'meta_business', version: 1, steps: [assets, market, workspace,
    human('account_created', 'Create or select the Meta Business Portfolio for the brand and complete business verification if Meta requests it.'),
    readback('Business Portfolio'), health] },
};
const runPlatform = new WeakMap<StepCtx, Platform>();
const planPlatform = (c: StepCtx) => runPlatform.get(c)!;

export async function startOnboarding(pool: Pool, scope: Scope & { brandId: string }, platform: Platform): Promise<string> {
  const plan = PLANS[platform];
  return withScope(pool, scope, async c => {
    const live = (await c.query(`SELECT id FROM oge.onboarding_runs WHERE brand_id=$1 AND platform=$2 AND status IN ('running','wait_user','completed')`, [scope.brandId, platform])).rows[0];
    if (live) return live.id as string;                                        // idempotent: resume, never a second run
    const id = (await c.query(`INSERT INTO oge.onboarding_runs(tenant_id, brand_id, platform, plan_version) VALUES ($1,$2,$3,$4) RETURNING id`, [scope.tenantId, scope.brandId, platform, plan.version])).rows[0].id as string;
    for (const [i, s] of plan.steps.entries())
      await c.query(`INSERT INTO oge.onboarding_steps(tenant_id, brand_id, run_id, ordinal, key, kind) VALUES ($1,$2,$3,$4,$5,$6)`, [scope.tenantId, scope.brandId, id, i, s.key, s.kind]);
    return id;
  });
}

export interface AdvanceResult { status: 'running' | 'wait_user' | 'completed' | 'failed'; step: string | null; instruction?: string; error?: string; executed: string[] }

export async function advanceOnboarding(pool: Pool, scope: Scope & { brandId: string }, runId: string, deps: OnboardingDeps, o: { now?: () => Date; staleMs?: number; maxSteps?: number } = {}): Promise<AdvanceResult> {
  const now = o.now ?? (() => new Date()); const executed: string[] = [];
  for (let n = 0; n < (o.maxSteps ?? 50); n++) {
    // claim the next step (row-locked) and mark it running — durable BEFORE side effects
    const claimed = await withScope(pool, scope, async c => {
      const run = (await c.query(`SELECT platform, plan_version, status FROM oge.onboarding_runs WHERE id=$1 FOR UPDATE`, [runId])).rows[0];
      if (!run) throw new Error('onboarding run not visible in scope');
      if (['completed', 'failed', 'cancelled'].includes(run.status)) return { terminal: (run.status === 'cancelled' ? 'failed' : run.status) as AdvanceResult['status'] };
      const steps = (await c.query(`SELECT * FROM oge.onboarding_steps WHERE run_id=$1 ORDER BY ordinal`, [runId])).rows;
      const outputs = Object.fromEntries(steps.filter(s => s.status === 'done').map(s => [s.key, s.output]));
      const s = steps.find(x => x.status !== 'done' && x.status !== 'skipped');
      if (!s) { await c.query(`UPDATE oge.onboarding_runs SET status='completed' WHERE id=$1`, [runId]); return { terminal: 'completed' as const }; }
      if (s.status === 'failed') return { terminal: 'failed' as const, step: s.key, error: s.error };
      if (s.status === 'running' && s.started_at && now().getTime() - new Date(s.started_at).getTime() < (o.staleMs ?? 600_000)) return { busy: s.key };
      if (s.not_before && new Date(s.not_before) > now()) return { later: s.key, error: s.error };
      if (s.status === 'wait_user' && !s.operator_input) return { waiting: s.key, instruction: s.user_instruction };
      await c.query(`UPDATE oge.onboarding_steps SET status='running', attempts=attempts+1, started_at=$2 WHERE id=$1`, [s.id, now()]);
      await c.query(`UPDATE oge.onboarding_runs SET status='running' WHERE id=$1`, [runId]);
      return { step: s, outputs, platform: run.platform as Platform, version: run.plan_version as number };
    });
    if ('terminal' in claimed) return { status: claimed.terminal!, step: (claimed as { step?: string }).step ?? null, ...((claimed as { error?: string }).error && { error: (claimed as { error?: string }).error }), executed };
    if ('busy' in claimed) return { status: 'running', step: claimed.busy, executed };
    if ('later' in claimed) return { status: 'running', step: claimed.later, error: claimed.error, executed };
    if ('waiting' in claimed) return { status: 'wait_user', step: claimed.waiting, instruction: claimed.instruction ?? '', executed };
    const { step: row, outputs, platform, version } = claimed;
    const def = PLANS[platform].steps.find(d => d.key === row.key);
    if (!def || PLANS[platform].version !== version) throw new Error(`plan mismatch for step ${row.key} (v${version})`);
    const ctx: StepCtx = { scope: { tenantId: scope.tenantId, brandId: scope.brandId }, runId, attempt: row.attempts + 1, previous: row.output ?? {}, outputs, operatorInput: row.operator_input, deps, pool };
    runPlatform.set(ctx, platform);
    let r: StepResult;
    let guardianWrote = false, noAttempt = false;
    try {
      if (FACT_STEP_KEYS.has(def.key) && def.kind === 'auto') {
        if (!deps.guardian) { r = { retry: 'guardian_unavailable: fact steps are completed by the Guardian signer only', afterMs: 60_000 }; noAttempt = true; }
        else {
          try { r = await deps.guardian.completeFactStep({ tenantId: scope.tenantId, brandId: scope.brandId }, runId, def.key); }
          catch (e) { r = { retry: `guardian_unavailable: ${String((e as Error).message).slice(0, 160)}`, afterMs: 60_000 }; }   // socket down / timeout
          guardianWrote = 'done' in r; if ('retry' in r && r.retry.startsWith('guardian_unavailable')) noAttempt = true;   // an unreachable/unconfigured Guardian must not exhaust the step
        }
      } else if (def.kind === 'assisted') r = row.operator_input ? (def.verify ? await def.verify(ctx) : { done: true, output: row.operator_input }) : { waitUser: def.instruction!(ctx) };
      else r = await def.run!(ctx);
    } catch (e) { r = { retry: `error: ${String((e as Error).message).slice(0, 200)}` }; }
    executed.push(row.key);
    await withScope(pool, scope, async c => {
      if ('done' in r) { if (!guardianWrote) await c.query(`UPDATE oge.onboarding_steps SET status='done', output=$2, error=NULL WHERE id=$1`, [row.id, JSON.stringify({ ...(row.operator_input ?? {}), ...(r.output ?? {}) })]); }
      else if ('waitUser' in r) {
        // a failed verification clears the operator's confirmation, so the step waits for a NEW human confirmation (no tight loop)
        await c.query(`UPDATE oge.onboarding_steps SET status='wait_user', user_instruction=$2, operator_input=NULL, operator=NULL WHERE id=$1`, [row.id, r.waitUser]);
        await c.query(`UPDATE oge.onboarding_runs SET status='wait_user' WHERE id=$1`, [runId]);
      } else if ('retry' in r) {
        const exhausted = row.attempts + 1 >= row.max_attempts && !noAttempt;
        await c.query(`UPDATE oge.onboarding_steps SET status=$2, error=$3, not_before=$4, attempts=attempts-$5 WHERE id=$1`, [row.id, exhausted && !noAttempt ? 'failed' : 'pending', r.retry, new Date(now().getTime() + (r.afterMs ?? 30_000)), noAttempt ? 1 : 0]);
        if (exhausted && !noAttempt) await c.query(`UPDATE oge.onboarding_runs SET status='failed' WHERE id=$1`, [runId]);
      } else {
        await c.query(`UPDATE oge.onboarding_steps SET status='failed', error=$2 WHERE id=$1`, [row.id, r.fail]);
        await c.query(`UPDATE oge.onboarding_runs SET status='failed' WHERE id=$1`, [runId]);
      }
    });
    if ('waitUser' in r) return { status: 'wait_user', step: row.key, instruction: r.waitUser, executed };
    if ('retry' in r) return { status: row.attempts + 1 >= row.max_attempts && !noAttempt ? 'failed' : 'running', step: row.key, error: r.retry, executed };
    if ('fail' in r) return { status: 'failed', step: row.key, error: r.fail, executed };
  }
  return { status: 'running', step: null, executed };
}

/** Operator confirms an assisted step (tenant session — enforced by trigger). The next advance verifies it by readback. */
export async function confirmAssistedStep(pool: Pool, tenant: Scope, runId: string, key: string, operator: string, input: Record<string, unknown> = {}): Promise<void> {
  if (tenant.brandId) throw new Error('assisted steps are confirmed by the operator (tenant session)');
  await withScope(pool, tenant, async c => {
    const r = await c.query(`UPDATE oge.onboarding_steps SET operator_input=$3, operator=$4 WHERE run_id=$1 AND key=$2 AND status='wait_user' RETURNING id`, [runId, key, JSON.stringify(input), operator]);
    if (!r.rowCount) throw new Error(`step ${key} is not waiting for the operator`);
  });
}

/** Operator asks to redo a waiting step after a failed verification (clears the previous confirmation). */
export async function resetConfirmation(pool: Pool, tenant: Scope, runId: string, key: string) {
  await withScope(pool, tenant, c => c.query(`UPDATE oge.onboarding_steps SET operator_input=NULL, operator=NULL WHERE run_id=$1 AND key=$2 AND status='wait_user'`, [runId, key]));
}
