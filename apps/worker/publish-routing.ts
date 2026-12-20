/**
 * Per-account adapter routing for `publish` and `reconcile_publications` (closes: "ADAPTERS keyed only by provider").
 *  manifest → account_registry row (lease brand scope) → adapter instance for (provider, platform, THAT account) whose `tokenFor`
 *  reads THAT account's Keychain `token_ref` at call time. Fails closed: unknown provider/platform, unknown account, other brand, platform
 *  or subject mismatch, status ≠ ACTIVE, stale permission epoch, missing / unreadable token → denied BEFORE dispatch (nothing is sent,
 *  no outbox row). Meta/facebook and meta/instagram are different factories.
 * The secret store is injectable (tests), the default reads macOS Keychain (`keychain:oge/...` refs only; values never enter DB/logs).
 */
import { classifyWarmupHolds, deferDelayMs } from '../../engines/warmup/defer.js';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { readSecret } from '../../infrastructure/security/keychain.js';
import { dispatch, reconcile, type PublishAdapter } from '../../engines/publishing-engine/delivery.js';
import { parseCanonical, type Manifest } from '../../engines/publishing-engine/manifest.js';
import type { Handler } from './runner.js';
import { escalateUnclearPublication, type CircuitBreaker } from './diagnosis.js';
import { UNCLEAR_HOLD_MS } from '../../engines/publishing-engine/preflight.js';
import { verifyForAutoCompletion, type VerifierConfig } from '../../integrations/meta/disclosure-verifier.js';

export interface SecretStore { read(ref: string): string | Promise<string> }
export const keychainStore: SecretStore = { read: ref => readSecret(ref) };

/** Factory for one (provider, platform). It receives a `tokenFor` that is already bound to a single account. */
export type AdapterFactory = (o: { tokenFor: (m: Manifest) => Promise<string>; account: { accountId: string; subject: string; platform: string } }) => PublishAdapter;
export type AdapterFactories = Record<string, AdapterFactory>;                       // key: `${provider}/${platform}`
export const routeKey = (provider: string, platform: string) => `${provider}/${platform}`;

export type Denial = 'no_adapter_for_provider_platform' | 'manifest_invalid' | 'brand_scope_mismatch' | 'account_not_found' | 'account_brand_mismatch' | 'account_platform_mismatch'
  | 'account_subject_mismatch' | 'account_not_active' | 'account_epoch_stale' | 'no_token_ref' | 'token_unavailable';
export type Resolution = { ok: true; adapter: PublishAdapter; accountId: string } | { ok: false; code: Denial; detail?: string };

export class AccountRouter {
  private cache = new Map<string, PublishAdapter>();
  constructor(private pool: Pool, private factories: AdapterFactories, private secrets: SecretStore) {}

  private async row(scope: Scope, accountId: string) {
    return withScope(this.pool, scope, async c => (await c.query(`SELECT id, brand_id, platform, provider_subject_id, status, permission_epoch, token_ref FROM oge.account_registry WHERE id=$1`, [accountId])).rows[0] as
      { id: string; brand_id: string; platform: string; provider_subject_id: string; status: string; permission_epoch: number; token_ref: string | null } | undefined);
  }

  /** Resolve inside the BRAND scope: another brand's account row is invisible (RLS) and additionally compared explicitly. */
  async resolve(scope: Scope & { brandId: string }, m: Manifest): Promise<Resolution> {
    if (m.brandId !== scope.brandId || m.tenantId !== scope.tenantId) return { ok: false, code: 'brand_scope_mismatch' };
    const factory = this.factories[routeKey(m.provider, m.platform)]; if (!factory) return { ok: false, code: 'no_adapter_for_provider_platform', detail: routeKey(m.provider, m.platform) };
    const a = await this.row(scope, m.accountId); if (!a) return { ok: false, code: 'account_not_found' };
    if (a.brand_id !== m.brandId) return { ok: false, code: 'account_brand_mismatch' };
    if (a.platform !== m.platform) return { ok: false, code: 'account_platform_mismatch' };
    if (a.provider_subject_id !== m.accountExternalId) return { ok: false, code: 'account_subject_mismatch' };
    if (a.status !== 'ACTIVE') return { ok: false, code: 'account_not_active', detail: a.status };
    if (a.permission_epoch !== m.permissionEpoch) return { ok: false, code: 'account_epoch_stale' };
    if (!a.token_ref) return { ok: false, code: 'no_token_ref' };
    try { const t = await this.secrets.read(a.token_ref); if (typeof t !== 'string' || t.length < 8) return { ok: false, code: 'token_unavailable' }; } catch { return { ok: false, code: 'token_unavailable' }; }
    const ck = `${m.provider}/${m.platform}/${a.id}`;
    let ad = this.cache.get(ck);
    if (!ad) {
      const bound = { accountId: a.id, subject: a.provider_subject_id, platform: a.platform };
      // tokenFor is bound to ONE account: a manifest for any other account can never obtain this account's token (defence in depth).
      const tokenFor = async (mm: Manifest) => {
        if (mm.accountId !== bound.accountId || mm.accountExternalId !== bound.subject || mm.platform !== bound.platform) throw new Error('adapter bound to another account');
        const cur = await this.row({ tenantId: mm.tenantId, brandId: mm.brandId }, bound.accountId);
        if (!cur?.token_ref || cur.status !== 'ACTIVE') throw new Error('account has no usable credential');
        return this.secrets.read(cur.token_ref);                                 // read fresh every call: rotation / reconnect needs no restart
      };
      ad = factory({ tokenFor, account: bound }); this.cache.set(ck, ad);
    }
    return { ok: true, adapter: ad, accountId: a.id };
  }
}

/** Counts outage signals / successes of an adapter for the circuit breaker; never changes the adapter's outcome. */
export function breakerAdapter(inner: PublishAdapter, br: CircuitBreaker): PublishAdapter {
  const outage = (code: string) => /:transient:|\b50[0-4]\b|timeout|circuit_open|econnre|etimedout/i.test(code);
  return { provider: inner.provider,
    async publish(m, media, key, hooks) {
      let r; try { r = await inner.publish(m, media, key, hooks); } catch (e) { await br.recordFailure(inner.provider, `publish threw: ${String((e as Error).message).slice(0, 80)}`); throw e; }
      if (r.kind === 'not_sent' && r.retryable && outage(r.code)) await br.recordFailure(inner.provider, r.code); else if (r.kind === 'accepted' || r.kind === 'rejected') await br.recordSuccess(inner.provider);
      return r;
    },
    async readback(m, rid, h) {
      try { const r = await inner.readback(m, rid, h); await br.recordSuccess(inner.provider); return r; } catch (e) { await br.recordFailure(inner.provider, `readback threw: ${String((e as Error).message).slice(0, 80)}`); throw e; }
    } };
}

export interface RoutedPublishDeps { router: AccountRouter; signingKey: () => Buffer; casRoot?: string; breaker?: CircuitBreaker }

/** `publish`: routing denial → terminal job failure BEFORE dispatch (visible, diagnosable); open circuit → deferred (no attempt used, nothing sent). */
export function routedPublishHandler(d: RoutedPublishDeps): Handler {
  const h: Handler = async ({ pool, lease }) => {
    const p = lease.payload as { publicationId?: string; manifestId?: string; approvalId?: string };
    if (!lease.brandId || !p?.publicationId || !p.manifestId || !p.approvalId) return { ok: false, retryable: false, error: 'payload needs publicationId, manifestId, approvalId (brand job)' };
    const S = { tenantId: lease.tenantId, brandId: lease.brandId };
    const row = (await withScope(pool, S, c => c.query(`SELECT canonical FROM oge.publication_manifests WHERE id=$1`, [p.manifestId]))).rows[0];
    if (!row) return { ok: false, retryable: false, error: 'routing_denied:manifest_not_found' };
    let m: Manifest; try { m = parseCanonical(row.canonical).manifest; } catch { return { ok: false, retryable: false, error: 'routing_denied:manifest_invalid' }; }
    // the Runner records the failure through the fenced task engine (job is still CLAIMED: dispatch has not started a transaction)
    const deny = (error: string, retryable = false, defer?: { ms: number }): { ok: false; retryable: boolean; error: string; retryAfterMs?: number; defer?: boolean } =>
      defer ? { ok: false, retryable: true, error, retryAfterMs: defer.ms, defer: true } : { ok: false, retryable, error };
    const adm = d.breaker ? await d.breaker.admit(m.provider) : ({ allow: true, probe: false } as const);
    if (!adm.allow) return deny(`circuit_open:${m.provider} [provider=${m.provider}]`, true, { ms: adm.retryAfterMs });
    const res = await d.router.resolve(S, m);
    if (!res.ok) return deny(`routing_denied:${res.code}${res.detail ? `:${res.detail}` : ''} [provider=${m.provider}]`);
    const ad = d.breaker ? breakerAdapter(res.adapter, d.breaker) : res.adapter;
    const out = await dispatch(pool, S, lease, { publicationId: p.publicationId, manifestId: p.manifestId, approvalId: p.approvalId, signingKey: d.signingKey(), adapter: ad, ...(d.casRoot && { casRoot: d.casRoot }) });
    if (out.status === 'NOT_READY') {
      const codes = out.preflight.findings.map(f => `${f.level}:${f.code}`); const waitOnly = out.preflight.findings.every(f => f.level !== 'DENIED');
      // dispatch only opens its transaction after preflight READY, so a NOT_READY job is still CLAIMED: park it visibly
      // ADR-029: a warm-up HOLD about WHEN defers (no attempt burned, never DEAD_LETTER); one about WHAT (caption, policy) ends the job terminally with the exact reason
      const wh = classifyWarmupHolds(out.preflight.findings);
      if (wh === 'wait' && waitOnly) return { ok: false, retryable: true, error: `preflight ${out.preflight.decision}: ${codes.join(',').slice(0, 240)}`, retryAfterMs: deferDelayMs(out.preflight.findings, new Date()), defer: true };
      if (wh === 'terminal') return deny(`preflight ${out.preflight.decision}: ${codes.join(',').slice(0, 240)} [provider=${m.provider}]`, false);
      if (waitOnly && /not_due/.test(codes.join())) return { ok: false, retryable: true, error: `preflight ${out.preflight.decision}: ${codes.join(',').slice(0, 240)}`, retryAfterMs: 60_000, defer: true };
      return deny(`preflight ${out.preflight.decision}: ${codes.join(',').slice(0, 240)} [provider=${m.provider}]`, waitOnly);
    }
    return { ok: true, result: out };
  };
  h.selfManaged = true; return h;
}

/** `reconcile_publications`: authoritative readback through the SAME per-account routing (no preflight runs here, so routing re-checks everything). */
export interface DisclosureWiring { config: VerifierConfig; /** public page of a reel; default https://www.facebook.com/reel/<remote id> */ publicUrl?: (m: Manifest, remoteId: string) => string }
/** Directive 003 §2 / ADR-016 §6: a request-only AI label (Facebook Reels) is confirmed automatically ONLY through a VALIDATED, unexpired, not-suspended route with a 'present'
 *  observation (verifyForAutoCompletion; 10% audit sample + unknown/absent/login wall → null). null → reconcile quarantines → operator review. Not configured → not wired (fail closed). */
export const disclosureCheckFor = (pool: Pool, tenantId: string, w: DisclosureWiring | undefined, publicationId: string) => !w ? undefined :
  async (m: Manifest, remoteId: string): Promise<boolean | null> => m.platform !== 'facebook' ? null
    : verifyForAutoCompletion(pool, { tenantId }, w.config, { platform: m.platform, pageId: m.accountExternalId, remoteId, publicUrl: (w.publicUrl ?? ((_m, id) => `https://www.facebook.com/reel/${id}`))(m, remoteId), publicationId });

export function routedReconcileHandler(d: { router: AccountRouter; breaker?: CircuitBreaker; limit?: number; disclosure?: DisclosureWiring }): Handler {
  const h: Handler = async ({ pool, lease }) => {
    const pubs = (await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`SELECT p.id, p.brand_id, p.state, p.dispatched_at, pm.canonical FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id
        WHERE p.state IN ('ACKNOWLEDGED','UNKNOWN_REMOTE','REMOTE_PROCESSING','IN_FLIGHT') ORDER BY p.updated_at LIMIT $1`, [d.limit ?? 200]))).rows;
    const out: Record<string, number> = {}; const denied: Record<string, number> = {}; let skipped = 0; let escalated = 0;
    const escalate = async (p: { id: string; brand_id: string; state: string; dispatched_at: Date | null }, m: Manifest | null, why: string) => {
      if (await escalateUnclearPublication(pool, lease.tenantId, { ...p, ...(m && { provider: m.provider, platform: m.platform }) }, why, UNCLEAR_HOLD_MS)) escalated++; };
    for (const p of pubs) {
      const S = { tenantId: lease.tenantId, brandId: p.brand_id as string };
      let m: Manifest; try { m = parseCanonical(p.canonical).manifest; } catch { denied.manifest_invalid = (denied.manifest_invalid ?? 0) + 1; await escalate(p, null, 'manifest_invalid'); continue; }
      if (d.breaker) { const a = await d.breaker.admit(m.provider); if (!a.allow) { skipped++; continue; } }
      const r = await d.router.resolve(S, m);
      // reconcile only READS: an account in RECONNECT still needs its pending publications resolved, but never with an unreadable token
      if (!r.ok) { denied[r.code] = (denied[r.code] ?? 0) + 1; await escalate(p, m, `route_denied:${r.code}`); continue; }
      const ad = d.breaker ? breakerAdapter(r.adapter, d.breaker) : r.adapter;
      const dc = disclosureCheckFor(pool, lease.tenantId, d.disclosure, p.id as string);
      const o = await reconcile(pool, S, { publicationId: p.id, adapter: ad, ...(dc && { disclosureCheck: dc }) }).catch(() => 'UNRESOLVED');
      out[o] = (out[o] ?? 0) + 1;
      if (o === 'UNRESOLVED') await escalate(p, m, 'readback_unresolved');
    }
    return { ok: true, result: { outcomes: out, denied, skipped_circuit_open: skipped, escalated } };
  };
  h.tenantOnly = true; return h;
}
