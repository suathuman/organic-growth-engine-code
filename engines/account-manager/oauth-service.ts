/**
 * OAuth lifecycle service (authorization → callback → exchange → discovery → binding → refresh/rotation → revoke → reauth).
 *
 * Authority model (ADR-021): the callback is the HUMAN's own browser consent. Its authenticity rests on (1) a signed, single-use,
 * expiring state bound to tenant+brand+platform(+run/account), (2) a provider code exchange that cannot succeed without that consent
 * (+ PKCE S256 where the provider supports it) and (3) provider readback: the account identity is taken from what the provider
 * returns for the issued token, NEVER from callback parameters. Only then, and only for the one `oauth_consent` step, the operator
 * DB role is used (lazily, one statement).
 *
 * Secrets: tokens exist only in memory between provider and SecretStore (Keychain). DB rows hold `keychain:oge/...` refs.
 * Rotation writes NEW versioned refs (Keychain never overwrites); old refs remain until an operator purges them.
 */
import { randomUUID } from 'node:crypto';
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { transitionAccount, LifecycleError, type AccountState } from '../account-lifecycle/lifecycle.js';
import { advanceOnboarding, confirmAssistedStep, type OnboardingDeps } from '../account-lifecycle/onboarding.js';
import { PROVIDERS, defaultProviderFor } from '../../integrations/oauth/providers.js';
import { newNonce, nonceHash, pkceChallenge, pkceVerifier, signState, verifyState } from '../../integrations/oauth/state.js';
import { OAuthError, type AccountPlatform, type Capability, type DiscoveredAccount, type OAuthHttp, type ProviderApp, type ProviderId, type ProviderSpec, type SecretStore, type TokenSet } from '../../integrations/oauth/types.js';
import type { GuardianApi } from '../../guardian/signer/service.js';
import { redactString } from '../../infrastructure/security/redact.js';

export type BrandScope = { tenantId: string; brandId: string };
export interface OAuthDeps {
  pool: Pool;                                              // oge_app
  /** operator role pool, resolved lazily: `pg/oge_operator` is a privileged secret and may be unavailable */
  operatorPool: () => Promise<Pool> | Pool;
  http: OAuthHttp; secrets: SecretStore;
  apps: (p: ProviderId) => Promise<ProviderApp> | ProviderApp;
  stateKey: () => Buffer; redirectUri: (p: ProviderId) => string;
  providers?: Partial<Record<ProviderId, ProviderSpec>>;
  onboarding?: () => OnboardingDeps;
  /** Guardian signer (ADR-022): ownership is a provider FACT only it may attest. Absent → accounts stay OWNERSHIP_READBACK (fail closed). */
  guardian?: Pick<GuardianApi, 'attestOwnership'>;
  /** Revoke the freshly issued grant at the provider when the consenting user is not the registered subject. DEFAULT OFF: Meta's DELETE /me/permissions revokes the user's whole app grant (kills their other healthy connections); never done for Meta. */
  revokeStrayGrants?: boolean;
  now?: () => Date; stateTtlMs?: number; refreshHorizonMs?: number; singleFlight?: boolean;
  /** structured log sink; callers get only non-secret fields */
  log?: (e: Record<string, string | number | boolean | null>) => void;
}
const nowOf = (d: OAuthDeps) => (d.now ?? (() => new Date()))();
const spec = (d: OAuthDeps, p: ProviderId) => d.providers?.[p] ?? PROVIDERS[p];
const log = (d: OAuthDeps, e: Record<string, string | number | boolean | null>) => { try { d.log?.(e); } catch { /* logging never breaks the flow */ } };
const safe = (e: unknown) => redactString(String((e as Error)?.message ?? e)).slice(0, 240);
const BUSINESS = /^[0-9]{5,25}$/;
const seg = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30);

export class OAuthStartError extends Error { constructor(public code: string, msg: string) { super(`${code}: ${msg}`); this.name = 'OAuthStartError'; } }

// ------------------------------------------------------------------------------------------------ start
export interface StartInput { platform: AccountPlatform; provider?: ProviderId; capabilities: Capability[]; runId?: string; accountId?: string; actor: string }
export interface StartResult { url: string; stateId: string; expiresAt: string; scopes: string[]; provider: ProviderId; unverified: string[] }

export async function startAuthorization(d: OAuthDeps, scope: BrandScope, i: StartInput): Promise<StartResult> {
  const provider = i.provider ?? defaultProviderFor(i.platform); const sp = spec(d, provider);
  if (!sp.platforms.includes(i.platform)) throw new OAuthStartError('provider_platform_mismatch', `${provider} cannot serve ${i.platform}`);
  if (!i.capabilities.length) throw new OAuthStartError('no_capabilities', 'at least one capability is required');
  const { scopes, unsupported } = sp.scopesFor(i.capabilities, i.platform);
  if (unsupported.length) throw new OAuthStartError('unsupported_capability', `${provider} has no official scope for: ${unsupported.join(',')}`);
  const now = nowOf(d); const exp = new Date(now.getTime() + (d.stateTtlMs ?? 10 * 60_000));
  const nonce = newNonce(); const key = d.stateKey(); const app = await d.apps(provider); const redirectUri = d.redirectUri(provider);
  const purpose = i.accountId ? 'reauth' : 'connect';
  const id = await withScope(d.pool, scope, async c => {
    if (i.runId) {
      const run = (await c.query(`SELECT platform, status FROM oge.onboarding_runs WHERE id=$1`, [i.runId])).rows[0];
      if (!run) throw new OAuthStartError('run_not_visible', 'onboarding run not found for this brand');
      if (run.platform !== i.platform || !['running', 'wait_user'].includes(run.status)) throw new OAuthStartError('run_mismatch', `run is ${run.platform}/${run.status}`);
    }
    if (i.accountId) {
      const a = (await c.query(`SELECT platform, status FROM oge.account_registry WHERE id=$1`, [i.accountId])).rows[0];
      if (!a) throw new OAuthStartError('account_not_visible', 'account not found for this brand');
      if (a.platform !== i.platform || ['BLOCKED_POLICY', 'CONFLICT'].includes(a.status)) throw new OAuthStartError('account_mismatch', `account is ${a.platform}/${a.status}`);
    }
    return (await c.query(`INSERT INTO oge.oauth_states(tenant_id, brand_id, platform, provider, purpose, capabilities, requested_scopes, redirect_uri, run_id, account_id, state_hash, expires_at, created_by, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [scope.tenantId, scope.brandId, i.platform, provider, purpose, i.capabilities, scopes, redirectUri, i.runId ?? null, i.accountId ?? null, nonceHash(nonce), exp, i.actor, now])).rows[0].id as string;
  });
  const state = signState(key, { v: 1, t: scope.tenantId, b: scope.brandId, p: i.platform, pr: provider, r: i.runId ?? null, a: i.accountId ?? null, u: purpose, n: nonce, exp: exp.getTime() });
  const url = sp.authorizeUrl({ app, redirectUri, state, scopes, ...(sp.pkce === 'S256' && { codeChallenge: pkceChallenge(pkceVerifier(key, nonce)) }) });
  log(d, { event: 'oauth.start', provider, platform: i.platform, stateId: id, purpose });
  return { url, stateId: id, expiresAt: exp.toISOString(), scopes, provider, unverified: sp.unverified };
}

// ------------------------------------------------------------------------------------------------ callback
export type CallbackCode = 'connected' | 'ownership_pending' | 'ownership_unverified' | 'reauthorized' | 'selection_required' | 'scope_shortfall' | 'denied' | 'invalid_state' | 'state_expired' | 'state_replayed' | 'exchange_failed' | 'subject_mismatch' | 'conflict' | 'no_account_found' | 'error';
export interface CallbackResult {
  ok: boolean; code: CallbackCode; message: string;
  runId?: string; accountId?: string; connectionId?: string; missingScopes?: string[]; candidates?: { subjectId: string; name?: string; handle?: string }[];
  consent?: 'confirmed' | 'pending' | 'operator_unavailable' | 'n/a';
}
interface StateRow { id: string; tenant_id: string; brand_id: string; platform: AccountPlatform; provider: ProviderId; purpose: 'connect' | 'reauth'; capabilities: Capability[]; requested_scopes: string[]; redirect_uri: string; run_id: string | null; account_id: string | null }

export async function handleCallback(d: OAuthDeps, q: { code?: unknown; state?: unknown; error?: unknown; error_description?: unknown }): Promise<CallbackResult> {
  const now = nowOf(d); const key = d.stateKey();
  const v = verifyState(key, q.state, now.getTime());
  if (!v.ok) return { ok: false, code: v.reason === 'expired' ? 'state_expired' : 'invalid_state', message: `state ${v.reason}` };
  const P = v.payload; const scope: BrandScope = { tenantId: P.t, brandId: P.b };
  // single-use consume BEFORE any provider call: a replay (or a second tab) can never reach the exchange
  let row: StateRow | undefined;
  try {
    const r = await withScope(d.pool, scope, async c => {
      const u = await c.query(`UPDATE oge.oauth_states SET status='consumed', consumed_at=$2 WHERE state_hash=$1 AND status='pending' AND expires_at > $2 RETURNING *`, [nonceHash(P.n), now]);
      if (u.rows[0]) return { row: u.rows[0] as StateRow };
      const e = (await c.query(`SELECT status FROM oge.oauth_states WHERE state_hash=$1`, [nonceHash(P.n)])).rows[0];
      return { miss: (!e ? 'invalid_state' : e.status !== 'pending' ? 'state_replayed' : 'state_expired') as CallbackCode };
    });
    if ('miss' in r) { log(d, { event: 'oauth.callback.rejected', code: r.miss! }); return { ok: false, code: r.miss!, message: r.miss === 'state_replayed' ? 'this authorization link was already used' : r.miss === 'state_expired' ? 'authorization link expired' : 'unknown state' }; }
    row = r.row;
  } catch (e) { return { ok: false, code: 'error', message: safe(e) }; }
  if (row.tenant_id !== P.t || row.brand_id !== P.b || row.platform !== P.p || row.provider !== P.pr || row.purpose !== P.u || (row.run_id ?? null) !== P.r || (row.account_id ?? null) !== P.a) {
    await setOutcome(d, scope, row.id, 'state_binding_mismatch'); return { ok: false, code: 'invalid_state', message: 'state does not match its stored binding' };
  }
  const base = { ...(row.run_id && { runId: row.run_id }) };
  if (typeof q.error === 'string') { await setOutcome(d, scope, row.id, 'denied'); log(d, { event: 'oauth.callback.denied', provider: row.provider }); return { ok: false, code: 'denied', message: `provider reported: ${safe(q.error)}`, ...base }; }
  if (typeof q.code !== 'string' || !q.code || q.code.length > 2048) { await setOutcome(d, scope, row.id, 'missing_code'); return { ok: false, code: 'invalid_state', message: 'callback without code', ...base }; }

  const sp = spec(d, row.provider);
  let tokens: TokenSet; let granted: string[]; let userId: string; let found: DiscoveredAccount[];
  try {
    const app = await d.apps(row.provider);
    tokens = await sp.exchangeCode(d.http, app, { code: q.code, redirectUri: row.redirect_uri, ...(sp.pkce === 'S256' && { codeVerifier: pkceVerifier(key, P.n) }) });
    granted = uniq(await sp.grantedScopes(d.http, tokens)); userId = await sp.userId(d.http, tokens);
    found = (await sp.discover(d.http, tokens)).filter(a => a.platform === row!.platform);
  } catch (e) {
    const k = e instanceof OAuthError ? e.klass : 'error'; await setOutcome(d, scope, row.id, `exchange_failed:${k}`);
    log(d, { event: 'oauth.callback.exchange_failed', provider: row.provider, klass: k, msg: safe(e) });
    return { ok: false, code: 'exchange_failed', message: `token exchange failed (${k}): ${safe(e)}`, ...base };
  }
  const missing = row.requested_scopes.filter(s => !granted.includes(s));
  const ctx: BindCtx = { stateId: row.id, provider: row.provider, platform: row.platform, purpose: row.purpose, accountId: row.account_id, runId: row.run_id, requestedScopes: row.requested_scopes, capabilities: row.capabilities };
  return finishBinding(d, scope, ctx, { tokens, granted, userId, found, missing, sp });
}
const uniq = (a: string[]) => [...new Set(a)];
async function setOutcome(d: OAuthDeps, scope: BrandScope, stateId: string, outcome: string, connectionId?: string) {
  await withScope(d.pool, scope, c => c.query(`UPDATE oge.oauth_states SET outcome=$2, connection_id=COALESCE($3, connection_id) WHERE id=$1`, [stateId, outcome, connectionId ?? null])).catch(() => undefined);
}

interface BindCtx { stateId: string | null; provider: ProviderId; platform: AccountPlatform; purpose: 'connect' | 'reauth'; accountId: string | null; runId: string | null; requestedScopes: string[]; capabilities: Capability[] }
interface Grant { tokens: TokenSet; granted: string[]; userId: string; found: DiscoveredAccount[]; missing: string[]; sp: ProviderSpec }

/** account chosen from provider-returned candidates: reauth → the registered subject; connect → registered account / run hint / the only candidate */
async function chooseCandidate(d: OAuthDeps, scope: BrandScope, ctx: BindCtx, found: DiscoveredAccount[], pick?: string): Promise<{ cand?: DiscoveredAccount; why?: 'subject_mismatch' | 'selection_required' | 'no_account_found' }> {
  if (pick) { const c = found.find(f => f.subjectId === pick); return c ? { cand: c } : { why: 'subject_mismatch' }; }
  if (ctx.purpose === 'reauth') {
    const subj = (await withScope(d.pool, scope, c => c.query(`SELECT provider_subject_id FROM oge.account_registry WHERE id=$1`, [ctx.accountId]))).rows[0]?.provider_subject_id;
    const c = found.find(f => f.subjectId === subj); return c ? { cand: c } : { why: 'subject_mismatch' };
  }
  if (!found.length) return { why: 'no_account_found' };
  const known = await withScope(d.pool, scope, async c => {
    const reg = (await c.query(`SELECT provider_subject_id FROM oge.account_registry WHERE platform=$1 AND status IN ('OWNERSHIP_READBACK','RECONNECT','REVOKED','WAIT_USER','EXISTING_ACCOUNT_FOUND','SETUP_IN_PROGRESS','WAIT_VERIFICATION','UNKNOWN_CREATION')`, [ctx.platform])).rows.map(r => r.provider_subject_id as string);
    const hint = ctx.runId ? (await c.query(`SELECT operator_input, output FROM oge.onboarding_steps WHERE run_id=$1 AND key='account_created'`, [ctx.runId])).rows[0] : undefined;
    return { reg, hint: { ...(hint?.output ?? {}), ...(hint?.operator_input ?? {}) } as Record<string, unknown> };
  });
  const byReg = found.filter(f => known.reg.includes(f.subjectId)); if (byReg.length === 1) return { cand: byReg[0]! };
  const norm = (s: unknown) => String(s ?? '').trim().replace(/^@/, '').toLowerCase();
  const hs = [known.hint.subjectId, known.hint.pageId, known.hint.channelId].filter(Boolean).map(String); const hh = [known.hint.channelHandle, known.hint.handle, known.hint.username].filter(Boolean).map(norm);
  const byHint = found.filter(f => hs.includes(f.subjectId) || (f.handle && hh.includes(norm(f.handle))));
  if (byHint.length === 1) return { cand: byHint[0]! };
  if (found.length === 1 && !hs.length && !hh.length) return { cand: found[0]! };       // a hint that contradicts the only candidate is a human decision, not an auto-pick
  return { why: 'selection_required' };
}

async function finishBinding(d: OAuthDeps, scope: BrandScope, ctx: BindCtx, g: Grant, pick?: string): Promise<CallbackResult> {
  const pickRes = await chooseCandidate(d, scope, ctx, g.found, pick); const base = { ...(ctx.runId && { runId: ctx.runId }) };
  if (pickRes.why === 'subject_mismatch') {
    // the consenting user does not control the registered account: the grant is NOT stored (provider revoke only if explicitly enabled, see revokeStrayGrants)
    if (d.revokeStrayGrants && !ctx.provider.startsWith('meta')) { try { await g.sp.revoke(d.http, await d.apps(ctx.provider), { accessToken: g.tokens.accessToken, ...(g.tokens.refreshToken && { refreshToken: g.tokens.refreshToken }) }); } catch { /* best effort */ } }
    if (ctx.stateId) await setOutcome(d, scope, ctx.stateId, 'subject_mismatch');
    log(d, { event: 'oauth.callback.subject_mismatch', provider: ctx.provider });
    return { ok: false, code: 'subject_mismatch', message: 'the authorized provider account is not the registered account', ...base };
  }
  const now = nowOf(d);
  // ---- secrets first (Keychain), refs into the DB afterwards. Versioned names never collide with an earlier attempt.
  const existing = (await withScope(d.pool, scope, c => c.query(`SELECT id, token_version, refresh_token_ref FROM oge.oauth_connections WHERE provider=$1 AND provider_user_id=$2`, [ctx.provider, g.userId]))).rows[0];
  const connId: string = existing?.id ?? randomUUID(); const ver: number = (existing?.token_version ?? 0) + 1; const tag = randomUUID().slice(0, 8);
  const accessRef = d.secrets.put(`oauth/${connId}/access-${ver}-${tag}`, g.tokens.accessToken);
  const refreshRef = g.tokens.refreshToken ? d.secrets.put(`oauth/${connId}/refresh-${ver}-${tag}`, g.tokens.refreshToken) : (existing?.refresh_token_ref ?? null);
  const shortfall = g.missing.length > 0;
  const sel = pickRes.cand ? null : { platform: ctx.platform, provider: ctx.provider, runId: ctx.runId, accountId: ctx.accountId, purpose: ctx.purpose, requestedScopes: ctx.requestedScopes, capabilities: ctx.capabilities,
    candidates: g.found.map(f => ({ subjectId: f.subjectId, name: f.name ?? null, handle: f.handle ?? null })) };
  const reason = shortfall ? `scope_shortfall: ${g.missing.join(',')}` : null;
  let pageRef: string | null = null;
  if (pickRes.cand?.accessToken) pageRef = d.secrets.put(`oauth/${connId}/page-${seg(pickRes.cand.subjectId)}-${ver}-${tag}`, pickRes.cand.accessToken);
  const exp = (s?: number) => (s === undefined ? null : new Date(now.getTime() + s * 1000));

  const out = await withScope(d.pool, scope, async (c): Promise<CallbackResult> => {
    await c.query(
      existing
        ? `UPDATE oge.oauth_connections SET access_token_ref=$4, refresh_token_ref=$5, token_version=$6, access_expires_at=$7, refresh_expires_at=$8, granted_scopes=$9, required_scopes=$10, capabilities=$11, status=$12, reason=$13, last_error=NULL, pending_selection=$14, last_refreshed_at=$15 WHERE id=$1 AND tenant_id=$2 AND brand_id=$3`
        : `INSERT INTO oge.oauth_connections(id, tenant_id, brand_id, access_token_ref, refresh_token_ref, token_version, access_expires_at, refresh_expires_at, granted_scopes, required_scopes, capabilities, status, reason, pending_selection, last_refreshed_at, provider, provider_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [connId, scope.tenantId, scope.brandId, accessRef, refreshRef, ver, exp(g.tokens.expiresInS), exp(g.tokens.refreshExpiresInS), g.granted, ctx.requestedScopes, ctx.capabilities, shortfall ? 'reconnect_required' : 'active', reason, sel ? JSON.stringify(sel) : null, now, ...(existing ? [] : [ctx.provider, g.userId])]);
    const done = async (code: CallbackCode, message: string, extra: Partial<CallbackResult> = {}): Promise<CallbackResult> => {
      if (ctx.stateId) await c.query(`UPDATE oge.oauth_states SET outcome=$2, connection_id=$3 WHERE id=$1`, [ctx.stateId, code, connId]);
      return { ok: code === 'connected' || code === 'reauthorized' || code === 'ownership_pending', code, message, connectionId: connId, ...base, ...extra };
    };
    if (!pickRes.cand) {
      return pickRes.why === 'no_account_found'
        ? done('no_account_found', 'the provider shows no account of this platform for the consenting user — create it, then run account discovery', { candidates: [] })
        : done('selection_required', 'several accounts are visible — choose one', { candidates: sel!.candidates.map(x => ({ subjectId: x.subjectId, ...(x.name && { name: x.name }), ...(x.handle && { handle: x.handle }) })) });
    }
    const cand = pickRes.cand;
    // ---- registry row: provider-observed identity only
    let acct = (await c.query(`SELECT id, status, owner_business_ref FROM oge.account_registry WHERE platform=$1 AND provider_subject_id=$2`, [ctx.platform, cand.subjectId])).rows[0] as { id: string; status: AccountState; owner_business_ref: string | null } | undefined;
    if (!acct) {
      await c.query('SAVEPOINT reg');
      try {
        acct = (await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, display_handle, status, owner_business_ref) VALUES ($1,$2,$3,$4,$5,'OWNERSHIP_READBACK',$6) RETURNING id, status, owner_business_ref`,
          [scope.tenantId, scope.brandId, ctx.platform, cand.subjectId, cand.handle ?? null, ctx.platform === 'facebook' && cand.ownerBusinessId && BUSINESS.test(cand.ownerBusinessId) ? cand.ownerBusinessId : null])).rows[0];
      } catch (e) {
        if ((e as { code?: string }).code !== '23505') throw e;
        await c.query('ROLLBACK TO SAVEPOINT reg');
        await c.query(`UPDATE oge.oauth_connections SET status='revoked', reason='account_conflict' WHERE id=$1`, [connId]);        // never leave a refreshable grant behind for an account we refused to bind
        return done('conflict', 'this provider account is already registered to another brand (operator review)');
      }
    } else if (ctx.platform === 'facebook' && !acct.owner_business_ref && cand.ownerBusinessId && BUSINESS.test(cand.ownerBusinessId)) {
      await c.query(`UPDATE oge.account_registry SET owner_business_ref=$2 WHERE id=$1`, [acct.id, cand.ownerBusinessId]); acct.owner_business_ref = cand.ownerBusinessId;
    }
    if (!acct) throw new Error('account row missing after registration');
    if (ctx.purpose === 'reauth' && acct.id !== ctx.accountId) return done('subject_mismatch', 'registered account differs from the reauthorized one');
    await c.query(`INSERT INTO oge.account_credentials(tenant_id, brand_id, account_id, connection_id, derived_token_ref, derived_version) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (tenant_id, account_id) DO UPDATE SET connection_id=EXCLUDED.connection_id, derived_token_ref=EXCLUDED.derived_token_ref, derived_version=oge.account_credentials.derived_version+1`,
      [scope.tenantId, scope.brandId, acct.id, connId, pageRef, pageRef ? ver : 0]);
    await c.query(`UPDATE oge.account_registry SET token_ref=$2 WHERE id=$1`, [acct.id, pageRef ?? accessRef]);
    if (shortfall) {
      if (acct.status === 'OWNERSHIP_READBACK') await transitionAccount(c, { accountId: acct.id, to: 'WAIT_USER', actor: 'oauth-callback', reason: reason!, now });
      return done('scope_shortfall', `granted scopes are missing: ${g.missing.join(', ')} — reconnect and approve them`, { accountId: acct.id, missingScopes: g.missing });
    }
    // ---- bring dormant states to the readback/reconnect position (edges that need no evidence); evidence comes from the Guardian afterwards
    const T = { actor: 'oauth-callback', now } as const; const st = acct.status;
    try {
      if (['WAIT_USER', 'EXISTING_ACCOUNT_FOUND', 'SETUP_IN_PROGRESS', 'WAIT_VERIFICATION', 'UNKNOWN_CREATION'].includes(st)) await transitionAccount(c, { accountId: acct.id, to: 'OWNERSHIP_READBACK', reason: 'oauth consent received', ...T });
      if (['REVOKED', 'SUSPENDED'].includes(st)) await transitionAccount(c, { accountId: acct.id, to: 'RECONNECT', reason: 'reauthorization', ...T });
    } catch (e) { if (e instanceof LifecycleError) return done('conflict', `lifecycle refused: ${safe(e)}`, { accountId: acct.id }); throw e; }
    if (['OAUTH_CONNECTED', 'PROFILE_VERIFIED', 'READY_FOR_PILOT', 'ACTIVE'].includes(st)) {
      await c.query(`UPDATE oge.account_registry SET granted_permissions=$2, permissions_checked_at=$3 WHERE id=$1`, [acct.id, g.granted.slice().sort(), now]);       // scope upgrade on a live account
      return done(ctx.purpose === 'reauth' ? 'reauthorized' : 'connected', 'account already connected; grant refreshed', { accountId: acct.id });
    }
    if (!['OWNERSHIP_READBACK', 'WAIT_USER', 'EXISTING_ACCOUNT_FOUND', 'SETUP_IN_PROGRESS', 'WAIT_VERIFICATION', 'UNKNOWN_CREATION', 'REVOKED', 'SUSPENDED', 'RECONNECT'].includes(st)) return done('conflict', `account is in state ${st}; OAuth cannot bind it`, { accountId: acct.id });
    return done('ownership_pending', 'credentials stored; ownership attestation pending', { accountId: acct.id });
  });
  if (out.code === 'ownership_pending') {
    const r = await completeOwnership(d, scope, out.accountId!, { requested: ctx.requestedScopes, granted: g.granted, purpose: ctx.purpose });
    out.code = r.code; out.ok = r.ok; out.message = r.message;
    if (ctx.stateId) await setOutcome(d, scope, ctx.stateId, r.code, out.connectionId);
  }
  if (!out.ok && out.code === 'conflict') log(d, { event: 'oauth.bind.conflict', provider: ctx.provider });
  if (out.ok && ctx.stateId) out.consent = await confirmConsent(d, scope, ctx.runId, ctx.stateId, { connectionId: out.connectionId!, accountId: out.accountId! });
  else if (out.ok) out.consent = await confirmConsent(d, scope, ctx.runId, null, { connectionId: out.connectionId!, accountId: out.accountId! });
  log(d, { event: 'oauth.bind', provider: ctx.provider, code: out.code, consent: out.consent ?? null, msg: out.ok ? null : out.message });
  return out;
}

/**
 * The human consented in their browser → confirm the waiting `oauth_consent` step through the OPERATOR role (DB-enforced, ADR-021).
 * Unavailable operator role / step not yet waiting → tokens are kept, consent stays pending and is retried by `resumePendingConsents`.
 */
async function confirmConsent(d: OAuthDeps, scope: BrandScope, runId: string | null, stateId: string | null, info: { connectionId: string; accountId: string }): Promise<NonNullable<CallbackResult['consent']>> {
  if (!runId) return 'n/a';
  const adv = async () => { if (d.onboarding) await advanceOnboarding(d.pool, scope, runId, d.onboarding()).catch(() => undefined); };
  await adv();                                                          // run auto-steps up to the human step so it is waiting
  let op: Pool; try { op = await d.operatorPool(); } catch { return 'operator_unavailable'; }
  const subjectId = (await withScope(d.pool, scope, c => c.query(`SELECT provider_subject_id FROM oge.account_registry WHERE id=$1`, [info.accountId]))).rows[0]?.provider_subject_id as string | undefined;
  try {
    await confirmAssistedStep(op, { tenantId: scope.tenantId }, runId, 'oauth_consent', 'oauth-callback', { via: 'oauth_callback', connectionId: info.connectionId, accountId: info.accountId, ...(subjectId && { subjectId }) });
  } catch (e) { return /not waiting/.test(String((e as Error).message)) ? 'pending' : 'operator_unavailable'; }
  if (stateId) await withScope(d.pool, scope, c => c.query(`UPDATE oge.oauth_states SET consent_confirmed_at=$2 WHERE id=$1`, [stateId, nowOf(d)]));
  await adv();
  return 'confirmed';
}
/** The stored grant must still return the registered subject at the provider: `oauth_states` rows are writable by oge_app, so a row alone never authorizes the operator role. */
async function grantStillProven(d: OAuthDeps, scope: BrandScope, connectionId: string, accountId: string): Promise<boolean> {
  try {
    const conn = (await withScope(d.pool, scope, c => c.query(`SELECT c.provider, a.platform, a.provider_subject_id FROM oge.oauth_connections c JOIN oge.account_registry a ON a.id=$2 WHERE c.id=$1 AND c.status='active'`, [connectionId, accountId]))).rows[0];
    if (!conn) return false;
    const found = await spec(d, conn.provider).discover(d.http, { accessToken: await getConnectionToken(d, scope, connectionId) });
    return found.some(f => f.platform === conn.platform && f.subjectId === conn.provider_subject_id);
  } catch { return false; }
}
/** Retries consent confirmations that could not be applied at callback time (run was not yet at oauth_consent, operator role locked). */
export async function resumePendingConsents(d: OAuthDeps, scope: BrandScope): Promise<number> {
  const rows = (await withScope(d.pool, scope, c => c.query(`SELECT s.id, s.run_id, s.connection_id, a.account_id FROM oge.oauth_states s JOIN oge.account_credentials a ON a.connection_id = s.connection_id
    WHERE s.run_id IS NOT NULL AND s.consent_confirmed_at IS NULL AND s.outcome IN ('connected','reauthorized','ownership_pending') AND s.status='consumed'`))).rows;
  let n = 0;
  for (const r of rows) if (await grantStillProven(d, scope, r.connection_id, r.account_id) && await confirmConsent(d, scope, r.run_id, r.id, { connectionId: r.connection_id, accountId: r.account_id }) === 'confirmed') n++;
  return n;
}

/** Operator/brand picks one of the stored candidates (after `selection_required`). Candidates are re-read from the provider. */
export async function selectAccount(d: OAuthDeps, scope: BrandScope, connectionId: string, subjectId: string): Promise<CallbackResult> {
  const conn = (await withScope(d.pool, scope, c => c.query(`SELECT * FROM oge.oauth_connections WHERE id=$1`, [connectionId]))).rows[0];
  const sel = conn?.pending_selection; if (!conn || !sel) return { ok: false, code: 'error', message: 'no pending selection for this connection' };
  if (!sel.candidates.some((c: { subjectId: string }) => c.subjectId === subjectId)) return { ok: false, code: 'subject_mismatch', message: 'not one of the offered accounts' };
  const sp = spec(d, conn.provider); const token = await getConnectionToken(d, scope, connectionId);
  const tokens: TokenSet = { accessToken: token };
  const found = (await sp.discover(d.http, tokens)).filter(a => a.platform === sel.platform);
  const ctx: BindCtx = { stateId: null, provider: conn.provider, platform: sel.platform, purpose: sel.purpose, accountId: sel.accountId, runId: sel.runId, requestedScopes: sel.requestedScopes, capabilities: sel.capabilities };
  const missing = (sel.requestedScopes as string[]).filter(s => !(conn.granted_scopes as string[]).includes(s));
  return finishBinding(d, scope, ctx, { tokens: { ...tokens, ...(conn.refresh_token_ref && { refreshToken: d.secrets.read(conn.refresh_token_ref) }), ...(conn.access_expires_at && { expiresInS: Math.max(1, Math.round((new Date(conn.access_expires_at).getTime() - nowOf(d).getTime()) / 1000)) }) },
    granted: conn.granted_scopes, userId: conn.provider_user_id, found, missing, sp }, subjectId);
}

/**
 * Token-import entry (blocker 4 fallback, engines/account-manager/token-import.ts): binds a grant the operator obtained OUTSIDE the redirect
 * flow (Meta Graph API Explorer / app dashboard token, already exchanged + debug_token-checked by the caller) through the SAME binding
 * path as a callback: provider-observed identity, Keychain refs, account registry row, Guardian ownership attestation. No state row
 * (`stateId: null`, like `selectAccount`). Several candidates and no `pick` → `selection_required`; resolve with `selectAccount`.
 */
export async function bindImportedGrant(d: OAuthDeps, scope: BrandScope, o: { provider: ProviderId; platform: AccountPlatform; capabilities: Capability[]; tokens: TokenSet; granted: string[]; userId: string; found: DiscoveredAccount[]; pick?: string }): Promise<CallbackResult> {
  const sp = spec(d, o.provider); const requested = sp.scopesFor(o.capabilities, o.platform).scopes;
  const ctx: BindCtx = { stateId: null, provider: o.provider, platform: o.platform, purpose: 'connect', accountId: null, runId: null, requestedScopes: requested, capabilities: o.capabilities };
  return finishBinding(d, scope, ctx, { tokens: o.tokens, granted: uniq(o.granted), userId: o.userId, found: o.found.filter(a => a.platform === o.platform), missing: requested.filter(s => !o.granted.includes(s)), sp }, o.pick);
}

// ------------------------------------------------------------------------------------------------ refresh / rotation
export type RefreshResult = { status: 'refreshed'; tokenVersion: number } | { status: 'fresh' | 'skipped' | 'not_found'; reason?: string } | { status: 'lost'; to: 'RECONNECT' | 'REVOKED'; klass: string } | { status: 'retry' | 'error'; klass: string; retryAfterMs?: number };
const inflight = new WeakMap<OAuthDeps, Map<string, Promise<RefreshResult>>>();

/**
 * Refresh with rotation. Concurrency: (1) in-process single-flight per connection, (2) the connection row is locked FOR UPDATE for the
 * whole refresh and freshness is re-checked AFTER the lock, so N workers/processes cause exactly one provider call; the others return
 * 'fresh'. The new refresh token is written to the Keychain (versioned ref) BEFORE the DB commit; if the commit dies, the next
 * attempt adopts that orphan ref instead of calling the provider with the already-rotated (now invalid) old token.
 * Never takes a second pool connection while holding the lock.
 */
export function refreshConnection(d: OAuthDeps, scope: BrandScope, connectionId: string, o: { force?: boolean; horizonMs?: number } = {}): Promise<RefreshResult> {
  if (d.singleFlight === false) return doRefresh(d, scope, connectionId, o);
  let m = inflight.get(d); if (!m) inflight.set(d, m = new Map());
  const k = `${scope.tenantId}/${connectionId}`; const cur = m.get(k); if (cur) return cur;
  const p = doRefresh(d, scope, connectionId, o).finally(() => m!.delete(k)); m.set(k, p); return p;
}
async function doRefresh(d: OAuthDeps, scope: BrandScope, id: string, o: { force?: boolean; horizonMs?: number }): Promise<RefreshResult> {
  return withScope(d.pool, scope, async (c): Promise<RefreshResult> => {
    await c.query(`SET LOCAL lock_timeout = '30s'`);
    const row = (await c.query(`SELECT * FROM oge.oauth_connections WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!row) return { status: 'not_found' };
    if (row.status !== 'active') return { status: 'skipped', reason: row.status };
    const now = nowOf(d); const horizon = o.horizonMs ?? d.refreshHorizonMs ?? 10 * 60_000;
    const exp: Date | null = row.access_expires_at ? new Date(row.access_expires_at) : null;
    if (!o.force && (!exp || exp.getTime() - now.getTime() > horizon)) return { status: 'fresh' };           // someone else refreshed (or no expiry)
    if (row.refresh_expires_at && new Date(row.refresh_expires_at) <= now) return markLost(d, c, row, 'RECONNECT', 'refresh_token_expired', now);
    const sp = spec(d, row.provider); const next = row.token_version + 1;
    const aRef = `keychain:oge/oauth/${id}/access-${next}`, rRef = `keychain:oge/oauth/${id}/refresh-${next}`;
    let tokens: TokenSet; let adopted = false;
    if (d.secrets.has(aRef)) {                                                                                  // orphan from a crashed commit
      tokens = { accessToken: d.secrets.read(aRef), ...(d.secrets.has(rRef) && { refreshToken: d.secrets.read(rRef) }) }; adopted = true;
    } else {
      try {
        tokens = await sp.refresh(d.http, await d.apps(row.provider), { accessToken: d.secrets.read(row.access_token_ref), ...(row.refresh_token_ref && { refreshToken: d.secrets.read(row.refresh_token_ref) }) });
      } catch (e) {
        if (!(e instanceof OAuthError)) { await c.query(`UPDATE oge.oauth_connections SET last_error=$2 WHERE id=$1`, [id, `transport: ${safe(e)}`]); return { status: 'retry', klass: 'transport' }; }
        log(d, { event: 'oauth.refresh.failed', provider: row.provider, klass: e.klass });
        if (e.klass === 'revoked') return markLost(d, c, row, 'REVOKED', e.message, now);
        if (e.klass === 'invalid_grant' || e.klass === 'expired') return markLost(d, c, row, 'RECONNECT', `${e.klass}: ${e.message}`, now);
        await c.query(`UPDATE oge.oauth_connections SET last_error=$2 WHERE id=$1`, [id, `${e.klass}: ${e.message}`.slice(0, 300)]);
        return e.retryable ? { status: 'retry', klass: e.klass, ...(e.retryAfterMs !== undefined && { retryAfterMs: e.retryAfterMs }) } : { status: 'error', klass: e.klass };
      }
      d.secrets.put(`oauth/${id}/access-${next}`, tokens.accessToken);
      if (tokens.refreshToken && tokens.refreshToken !== (row.refresh_token_ref ? d.secrets.read(row.refresh_token_ref) : undefined)) d.secrets.put(`oauth/${id}/refresh-${next}`, tokens.refreshToken);
    }
    const newRefresh = tokens.refreshToken && d.secrets.has(rRef) ? rRef : row.refresh_token_ref;
    const expAt = adopted ? now : tokens.expiresInS === undefined ? null : new Date(now.getTime() + tokens.expiresInS * 1000);
    const refExp = tokens.refreshExpiresInS === undefined ? row.refresh_expires_at : new Date(now.getTime() + tokens.refreshExpiresInS * 1000);
    await c.query(`UPDATE oge.oauth_connections SET access_token_ref=$2, refresh_token_ref=$3, token_version=$4, access_expires_at=$5, refresh_expires_at=$6, last_refreshed_at=$7, last_error=NULL, granted_scopes=CASE WHEN $8::text[] IS NULL THEN granted_scopes ELSE $8 END WHERE id=$1`,
      [id, aRef, newRefresh, next, expAt, refExp, now, tokens.scopes?.length ? tokens.scopes : null]);
    await c.query(`UPDATE oge.account_registry SET token_ref=$2 WHERE id IN (SELECT account_id FROM oge.account_credentials WHERE connection_id=$1 AND derived_token_ref IS NULL)`, [id, aRef]);
    log(d, { event: 'oauth.refresh', provider: row.provider, version: next, adopted });
    return { status: 'refreshed', tokenVersion: next };
  });
}

/** Connection lost authority: mark it, and move every connected account through the lifecycle (RECONNECT/REVOKED → permission_epoch bump). */
async function markLost(d: OAuthDeps, c: Client, row: { id: string; provider: ProviderId }, to: 'RECONNECT' | 'REVOKED', reason: string, now: Date): Promise<RefreshResult> {
  await c.query(`UPDATE oge.oauth_connections SET status=$2, reason=$3, last_error=$3 WHERE id=$1`, [row.id, to === 'REVOKED' ? 'revoked' : 'reconnect_required', redactString(reason).slice(0, 300)]);
  const accts = (await c.query(`SELECT account_id FROM oge.account_credentials WHERE connection_id=$1`, [row.id])).rows;
  for (const a of accts) {
    try { await transitionAccount(c, { accountId: a.account_id, to, actor: 'oauth-lifecycle', reason: redactString(reason).slice(0, 200), now }); }
    catch (e) { if (!(e instanceof LifecycleError)) throw e; }          // not yet connected / already lost: nothing to invalidate
  }
  log(d, { event: 'oauth.connection_lost', provider: row.provider, to });
  return { status: 'lost', to, klass: reason.split(':')[0]! };
}

/** Marks every connection of this tenant+brand whose access token expires within the horizon; used by the worker. */
export async function dueConnections(d: OAuthDeps, scope: Scope, horizonMs: number): Promise<{ id: string; brandId: string }[]> {
  const cut = new Date(nowOf(d).getTime() + horizonMs);
  return (await withScope(d.pool, scope, c => c.query(`SELECT id, brand_id FROM oge.oauth_connections WHERE status='active' AND access_expires_at IS NOT NULL AND access_expires_at <= $1 ORDER BY access_expires_at`, [cut]))).rows
    .map(r => ({ id: r.id as string, brandId: r.brand_id as string }));
}

// ------------------------------------------------------------------------------------------------ token access (for adapters' tokenFor)
export class TokenUnavailableError extends Error { constructor(public reason: string) { super(`token unavailable: ${reason}`); this.name = 'TokenUnavailableError'; } }

async function getConnectionToken(d: OAuthDeps, scope: BrandScope, connectionId: string): Promise<string> {
  let row = (await withScope(d.pool, scope, c => c.query(`SELECT status, access_token_ref, access_expires_at FROM oge.oauth_connections WHERE id=$1`, [connectionId]))).rows[0];
  if (!row) throw new TokenUnavailableError('connection_not_found');
  if (row.status !== 'active') throw new TokenUnavailableError(row.status);
  const horizon = d.refreshHorizonMs ?? 10 * 60_000;
  if (row.access_expires_at && new Date(row.access_expires_at).getTime() - nowOf(d).getTime() <= horizon) {
    const r = await refreshConnection(d, scope, connectionId);
    if (r.status === 'lost') throw new TokenUnavailableError(r.to === 'REVOKED' ? 'revoked' : 'reconnect_required');
    if (r.status === 'retry' || r.status === 'error') throw new TokenUnavailableError(`refresh_${r.klass}`);
    row = (await withScope(d.pool, scope, c => c.query(`SELECT status, access_token_ref FROM oge.oauth_connections WHERE id=$1`, [connectionId]))).rows[0];
  }
  return d.secrets.read(row.access_token_ref);
}
/** The access token a publishing/profile call for this account must use (refreshes first if needed). Throws TokenUnavailableError when authority is lost. */
export async function tokenForAccount(d: OAuthDeps, scope: BrandScope, accountId: string): Promise<string> {
  const cr = (await withScope(d.pool, scope, c => c.query(`SELECT connection_id, derived_token_ref FROM oge.account_credentials WHERE account_id=$1`, [accountId]))).rows[0];
  if (!cr) throw new TokenUnavailableError('no_credential');
  const conn = await getConnectionToken(d, scope, cr.connection_id);       // also enforces connection status / refresh
  return cr.derived_token_ref ? d.secrets.read(cr.derived_token_ref) : conn;
}

// ------------------------------------------------------------------------------------------------ revoke
export async function revokeConnection(d: OAuthDeps, scope: BrandScope, connectionId: string, actor: string): Promise<{ remote: boolean; status: 'revoked' | 'not_found' }> {
  return withScope(d.pool, scope, async c => {
    await c.query(`SET LOCAL lock_timeout = '30s'`);
    const row = (await c.query(`SELECT * FROM oge.oauth_connections WHERE id=$1 FOR UPDATE`, [connectionId])).rows[0];
    if (!row) return { remote: false, status: 'not_found' as const };
    let remote = false;
    if (row.status !== 'revoked') {
      try { remote = (await spec(d, row.provider).revoke(d.http, await d.apps(row.provider), { accessToken: d.secrets.read(row.access_token_ref), ...(row.refresh_token_ref && { refreshToken: d.secrets.read(row.refresh_token_ref) }) })).remote; }
      catch (e) { log(d, { event: 'oauth.revoke.remote_failed', klass: e instanceof OAuthError ? e.klass : 'error' }); }      // local revoke always happens
      await markLost(d, c, row, 'REVOKED', `revoked by ${actor}`, nowOf(d));
    }
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'oauth.revoke','oauth_connection',$4,$5)`, [scope.tenantId, scope.brandId, actor, connectionId, JSON.stringify({ remote })]);
    return { remote, status: 'revoked' as const };
  });
}

// ------------------------------------------------------------------------------------------------ rediscovery
/** Re-reads the provider's account list for a connection (new Pages/channels, rotated Page tokens). Page tokens go to the SecretStore. */
export async function rediscover(d: OAuthDeps, scope: BrandScope, connectionId: string): Promise<{ accounts: { subjectId: string; platform: AccountPlatform; name?: string; registered: boolean }[] }> {
  const conn = (await withScope(d.pool, scope, c => c.query(`SELECT * FROM oge.oauth_connections WHERE id=$1`, [connectionId]))).rows[0];
  if (!conn) throw new TokenUnavailableError('connection_not_found');
  const token = await getConnectionToken(d, scope, connectionId); const sp = spec(d, conn.provider as ProviderId);
  const found = await sp.discover(d.http, { accessToken: token });
  const reg = (await withScope(d.pool, scope, c => c.query(`SELECT a.id, a.platform, a.provider_subject_id, ac.derived_version FROM oge.account_registry a JOIN oge.account_credentials ac ON ac.account_id=a.id WHERE ac.connection_id=$1`, [connectionId]))).rows;
  const out: { subjectId: string; platform: AccountPlatform; name?: string; registered: boolean }[] = [];
  for (const f of found) {
    const known = reg.find(r => r.platform === f.platform && r.provider_subject_id === f.subjectId);
    out.push({ subjectId: f.subjectId, platform: f.platform, ...(f.name && { name: f.name }), registered: !!known });
    if (known && f.accessToken) {                                                     // rotate the derived Page token to a new versioned ref
      const ver = (known.derived_version as number) + 1;
      const ref = d.secrets.put(`oauth/${connectionId}/page-${seg(f.subjectId)}-${ver}-${randomUUID().slice(0, 8)}`, f.accessToken);
      await withScope(d.pool, scope, async c => {
        await c.query(`UPDATE oge.account_credentials SET derived_token_ref=$2, derived_version=$3 WHERE account_id=$1`, [known.id, ref, ver]);
        await c.query(`UPDATE oge.account_registry SET token_ref=$2 WHERE id=$1`, [known.id, ref]);
      });
    }
  }
  if (conn.pending_selection) {
    const sel = conn.pending_selection; const cands = found.filter(f => f.platform === sel.platform).map(f => ({ subjectId: f.subjectId, name: f.name ?? null, handle: f.handle ?? null }));
    await withScope(d.pool, scope, c => c.query(`UPDATE oge.oauth_connections SET pending_selection=$2 WHERE id=$1`, [connectionId, JSON.stringify({ ...sel, candidates: cands })]));
  }
  return { accounts: out };
}

// ------------------------------------------------------------------------------------------------ ownership (Guardian-attested)
/**
 * Ownership is a provider fact (ADR-022/0031): the Guardian re-reads the provider itself and signs `owner` evidence; only then the lifecycle
 * moves the account to OAUTH_CONNECTED (transitionAccount verifies subject, business, permissions and the attestation).
 */
export async function completeOwnership(d: OAuthDeps, scope: BrandScope, accountId: string, o: { requested: string[]; granted: string[]; purpose?: 'connect' | 'reauth' }): Promise<{ ok: boolean; code: CallbackCode; message: string }> {
  if (!d.guardian) return { ok: true, code: 'ownership_pending', message: 'no Guardian configured: account stays OWNERSHIP_READBACK until it attests ownership' };
  let a: Awaited<ReturnType<GuardianApi['attestOwnership']>>;
  try { a = await d.guardian.attestOwnership(scope, accountId); } catch (e) { return { ok: true, code: 'ownership_pending', message: `guardian unavailable: ${safe(e)}` }; }
  if (!a.ok) return { ok: false, code: 'ownership_unverified', message: `ownership readback refused: ${a.reason}` };
  try {
    await withScope(d.pool, scope, c => transitionAccount(c, { accountId, to: 'OAUTH_CONNECTED', actor: 'oauth-callback', reason: o.purpose === 'reauth' ? 'reauthorized' : 'oauth connected', evidenceId: a.evidenceId,
      observedSubjectId: String(a.observed.subjectId ?? ''), observedBusinessId: (a.observed.ownerBusinessId as string | null | undefined) ?? null, grantedPermissions: o.granted, requiredPermissions: o.requested, now: nowOf(d) }));
  } catch (e) { if (e instanceof LifecycleError) return { ok: false, code: 'conflict', message: `lifecycle refused: ${safe(e)}` }; throw e; }
  return { ok: true, code: o.purpose === 'reauth' ? 'reauthorized' : 'connected', message: 'account connected' };
}
/** Retries Guardian attestation for bound accounts that still wait for it (guardian was down / readback not yet visible). */
export async function completePendingOwnership(d: OAuthDeps, scope: BrandScope): Promise<number> {
  const rows = (await withScope(d.pool, scope, c => c.query(`SELECT a.id, c.granted_scopes, c.required_scopes FROM oge.account_registry a JOIN oge.account_credentials ac ON ac.account_id=a.id JOIN oge.oauth_connections c ON c.id=ac.connection_id
    WHERE a.status IN ('OWNERSHIP_READBACK','RECONNECT') AND c.status='active'`))).rows;
  let n = 0; for (const r of rows) if ((await completeOwnership(d, scope, r.id, { requested: r.required_scopes, granted: r.granted_scopes })).code === 'connected') n++;
  return n;
}
