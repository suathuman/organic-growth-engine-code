/**
 * Account manager worker handlers. Register WITHOUT touching runner.ts/handlers.ts:
 *     handlers: { ...builtinHandlers(), ...accountHandlers(deps) }, schedules: [...defaultSchedules(), ...accountSchedules()]
 * Kinds: oauth_refresh_due (tenant job), account_health (brand job, payload {accountId}), account_discovery (brand job, payload {connectionId?}),
 *        profile_sync (brand job, payload {accountId, config}). Provider HTTP is injected via OAuthDeps (fake servers in tests).
 */
import { withScope, type Scope } from '../../infrastructure/database/db.js';
import type { Handler, Schedule } from './runner.js';
import { dueConnections, refreshConnection, rediscover, tokenForAccount, type OAuthDeps } from '../../engines/account-manager/oauth-service.js';
import { checkAccountHealth } from '../../engines/account-manager/health.js';
import { syncProfile, type BrandProfileConfig, type ProfileApi } from '../../engines/account-manager/profile.js';

export interface AccountHandlerDeps { oauth: OAuthDeps; profileApi: ProfileApi; horizonMs?: number; restricted?: (accountId: string, token: string) => Promise<string | null> }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const wrap = (h: Handler): Handler => { const w = (async ctx => { try { return await h(ctx); } catch (e) { return { ok: false, retryable: true, error: `unexpected: ${String((e as Error).message).slice(0, 200)}`, retryAfterMs: 30_000 }; } }) as Handler; if (h.tenantOnly) w.tenantOnly = true; if (h.brandOnly) w.brandOnly = true; return w; };

export function accountHandlers(d: AccountHandlerDeps): Record<string, Handler> {
  const oauth_refresh_due: Handler = async ({ lease }) => {
    const horizon = d.horizonMs ?? 6 * 3_600_000; const tenant: Scope = { tenantId: lease.tenantId };
    const due = await dueConnections(d.oauth, tenant, horizon);
    const out = { refreshed: 0, fresh: 0, lost: 0, retry: 0, error: 0, skipped: 0 };
    for (const c of due) {
      const r = await refreshConnection(d.oauth, { tenantId: lease.tenantId, brandId: c.brandId }, c.id, { horizonMs: horizon });
      out[r.status === 'refreshed' ? 'refreshed' : r.status === 'fresh' ? 'fresh' : r.status === 'lost' ? 'lost' : r.status === 'retry' ? 'retry' : r.status === 'error' ? 'error' : 'skipped']++;
    }
    // fan out per-account health checks for connections that just changed state is left to the schedule below
    return out.retry ? { ok: false, retryable: true, error: `provider asked to retry ${out.retry} connection(s)`, retryAfterMs: 5 * 60_000 } : { ok: true, result: { due: due.length, ...out } };
  };
  oauth_refresh_due.tenantOnly = true;

  const account_health: Handler = async ({ lease }) => {
    const accountId = (lease.payload as { accountId?: string })?.accountId;
    if (!lease.brandId || !accountId || !UUID.test(accountId)) return { ok: false, retryable: false, error: 'payload needs brand scope and accountId' };
    const h = await checkAccountHealth(d.oauth, { tenantId: lease.tenantId, brandId: lease.brandId }, accountId, { ...(d.restricted && { restricted: d.restricted }) });
    return { ok: true, result: { state: h.state, problems: h.problems, transitioned: h.transitioned ?? null } };
  };
  account_health.brandOnly = true;

  const account_discovery: Handler = async ({ lease }) => {
    if (!lease.brandId) return { ok: false, retryable: false, error: 'brand scope required' };
    const scope = { tenantId: lease.tenantId, brandId: lease.brandId }; const only = (lease.payload as { connectionId?: string })?.connectionId;
    const conns = (await withScope(d.oauth.pool, scope, c => c.query(`SELECT id FROM oge.oauth_connections WHERE status='active' ${only && UUID.test(only) ? 'AND id=$1' : ''}`, only && UUID.test(only) ? [only] : []))).rows;
    let accounts = 0; for (const c of conns) accounts += (await rediscover(d.oauth, scope, c.id)).accounts.length;
    // Consent confirmations are an operator act: the operator daemon (scripts/operator-daemon.ts) resumes them, never the worker (H-NEW-1).
    return { ok: true, result: { connections: conns.length, accounts } };
  };
  account_discovery.brandOnly = true;

  const profile_sync: Handler = async ({ lease }) => {
    const p = lease.payload as { accountId?: string; config?: BrandProfileConfig; markVerified?: boolean };
    if (!lease.brandId || !p?.accountId || !UUID.test(p.accountId) || !p.config?.bio) return { ok: false, retryable: false, error: 'payload needs accountId and config.bio (brand scope)' };
    const scope = { tenantId: lease.tenantId, brandId: lease.brandId };
    const r = await syncProfile({ pool: d.oauth.pool, api: d.profileApi, token: id => tokenForAccount(d.oauth, scope, id), ...(d.oauth.now && { now: d.oauth.now }) }, scope, p.accountId, p.config, { markVerified: !!p.markVerified });
    return r.status === 'failed' ? { ok: false, retryable: true, error: `profile sync failed: ${r.error}`, retryAfterMs: 15 * 60_000 } : { ok: true, result: r };
  };
  profile_sync.brandOnly = true;

  return { oauth_refresh_due: wrap(oauth_refresh_due), account_health: wrap(account_health), account_discovery: wrap(account_discovery), profile_sync: wrap(profile_sync) };
}

export function accountSchedules(o: { refreshEveryMs?: number } = {}): Schedule[] {
  return [{ name: 'oauth-refresh-due', everyMs: o.refreshEveryMs ?? 30 * 60_000, kind: 'oauth_refresh_due', operation: 'oauth.refresh_due', autonomyClass: 'A1' }];
}
