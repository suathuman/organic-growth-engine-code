/**
 * Account health: token expiry horizon, scope drift, provider-reported restrictions → lifecycle transitions (+ epoch bump through
 * transitionAccount). Persists the last observation in oge.account_health. Provider calls are injected via the OAuth deps.
 */
import { withScope } from '../../infrastructure/database/db.js';
import { LifecycleError, transitionAccount, type AccountState } from '../account-lifecycle/lifecycle.js';
import { PROVIDERS } from '../../integrations/oauth/providers.js';
import { OAuthError, type ProviderId } from '../../integrations/oauth/types.js';
import { redactString } from '../../infrastructure/security/redact.js';
import { tokenForAccount, TokenUnavailableError, type BrandScope, type OAuthDeps } from './oauth-service.js';

export interface HealthResult { state: 'healthy' | 'degraded' | 'lost'; problems: string[]; scopeDrift: string[]; tokenExpiresAt: Date | null; transitioned?: AccountState }
export async function checkAccountHealth(d: OAuthDeps, scope: BrandScope, accountId: string, o: { horizonMs?: number; restricted?: (accountId: string, token: string) => Promise<string | null> } = {}): Promise<HealthResult> {
  const now = (d.now ?? (() => new Date()))(); const horizon = o.horizonMs ?? 24 * 3_600_000;
  const row = (await withScope(d.pool, scope, c => c.query(`SELECT a.status, a.platform, c.id AS cid, c.provider, c.status AS cstatus, c.access_expires_at, c.refresh_expires_at, c.required_scopes, c.refresh_token_ref
    FROM oge.account_registry a LEFT JOIN oge.account_credentials ac ON ac.account_id=a.id LEFT JOIN oge.oauth_connections c ON c.id=ac.connection_id WHERE a.id=$1`, [accountId]))).rows[0];
  if (!row) throw new Error('account not visible');
  const problems: string[] = []; let drift: string[] = []; let state: HealthResult['state'] = 'healthy'; let lostTo: AccountState | null = null;
  const exp: Date | null = row.access_expires_at ? new Date(row.access_expires_at) : null;
  if (!row.cid) { problems.push('no credential bound'); state = 'degraded'; }
  else if (row.cstatus !== 'active') { problems.push(`connection ${row.cstatus}`); state = 'lost'; }
  else {
    if (exp && exp.getTime() - now.getTime() < horizon && !row.refresh_token_ref && row.provider !== 'meta_facebook' && row.provider !== 'meta_instagram') { problems.push('access token expires within horizon and cannot be refreshed'); state = 'degraded'; }
    if (row.refresh_expires_at && new Date(row.refresh_expires_at).getTime() - now.getTime() < horizon) { problems.push('refresh token expires within horizon'); state = 'degraded'; }
    try {
      const token = await tokenForAccount(d, scope, accountId);                               // refreshes when due; throws when authority is gone
      const sp = d.providers?.[row.provider as ProviderId] ?? PROVIDERS[row.provider as ProviderId];
      const userTok = row.provider === 'meta_facebook' ? await userTokenOf(d, scope, row.cid) : token;   // /me/accounts needs the user token, not a Page token
      await sp.discover(d.http, { accessToken: userTok });                                        // any auth/permission failure surfaces as OAuthError
      if (row.provider === 'meta_facebook') {
        const granted = await sp.grantedScopes(d.http, { accessToken: userTok });
        drift = (row.required_scopes as string[]).filter(s => !granted.includes(s));
        if (drift.length) { problems.push(`scope drift: ${drift.join(',')}`); state = 'lost'; lostTo = 'RECONNECT'; }
      }
      if (row.provider !== 'meta_facebook') {                                                       // stored grant (kept current by every refresh) vs required scopes
        const cur = (await withScope(d.pool, scope, c => c.query(`SELECT granted_scopes FROM oge.oauth_connections WHERE id=$1`, [row.cid]))).rows[0]?.granted_scopes as string[] | undefined;
        drift = (row.required_scopes as string[]).filter(x => !(cur ?? []).includes(x));
        if (drift.length) { problems.push(`scope drift: ${drift.join(',')}`); state = 'lost'; lostTo = 'RECONNECT'; }
      }
      const restriction = await o.restricted?.(accountId, token);
      if (restriction) { problems.push(`restricted: ${restriction}`); state = 'lost'; lostTo = 'SUSPENDED'; }
    } catch (e) {
      if (e instanceof TokenUnavailableError) { problems.push(e.reason); state = 'lost'; lostTo = e.reason === 'revoked' ? 'REVOKED' : null; }
      else if (e instanceof OAuthError) {
        problems.push(`${e.klass}: ${redactString(e.message).slice(0, 120)}`);
        if (e.klass === 'revoked') { state = 'lost'; lostTo = 'REVOKED'; } else if (['expired', 'invalid_grant', 'insufficient_scope'].includes(e.klass)) { state = 'lost'; lostTo = 'RECONNECT'; } else state = 'degraded';
      } else { problems.push(`probe failed: ${redactString(String((e as Error).message)).slice(0, 120)}`); state = 'degraded'; }
    }
  }
  let transitioned: AccountState | undefined;
  await withScope(d.pool, scope, async c => {
    if (state === 'lost' && lostTo) {
      try { const t = await transitionAccount(c, { accountId, to: lostTo, actor: 'account-health', reason: problems.join('; ').slice(0, 200), now }); transitioned = t.to; }
      catch (e) { if (!(e instanceof LifecycleError)) throw e; }
      if (lostTo === 'RECONNECT' && row.cid && row.cstatus === 'active') await c.query(`UPDATE oge.oauth_connections SET status='reconnect_required', reason=$2 WHERE id=$1`, [row.cid, problems.join('; ').slice(0, 300)]);
    }
    await c.query(`INSERT INTO oge.account_health(tenant_id, brand_id, account_id, state, problems, token_expires_at, scope_drift, checked_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (tenant_id, account_id) DO UPDATE SET state=EXCLUDED.state, problems=EXCLUDED.problems, token_expires_at=EXCLUDED.token_expires_at, scope_drift=EXCLUDED.scope_drift, checked_at=EXCLUDED.checked_at`,
      [scope.tenantId, scope.brandId, accountId, state, JSON.stringify(problems), exp, drift, now]);
  });
  return { state, problems, scopeDrift: drift, tokenExpiresAt: exp, ...(transitioned && { transitioned }) };
}
async function userTokenOf(d: OAuthDeps, scope: BrandScope, connectionId: string): Promise<string> {
  const r = (await withScope(d.pool, scope, c => c.query(`SELECT access_token_ref FROM oge.oauth_connections WHERE id=$1`, [connectionId]))).rows[0];
  return d.secrets.read(r.access_token_ref);
}
