/**
 * Real (provider-HTTP-injected) bindings for `OnboardingDeps` on top of the OAuth credentials: readback of the connected account,
 * profile apply/read through the supported APIs, health, market config, brand-asset validation, browser workspace provisioning.
 */
import { withScope } from '../../infrastructure/database/db.js';
import { provisionWorkspace } from '../../infrastructure/browser/workspace.js';
import type { OnboardingDeps, Platform } from '../account-lifecycle/onboarding.js';
import { PROVIDERS } from '../../integrations/oauth/providers.js';
import type { AccountPlatform, ProviderId } from '../../integrations/oauth/types.js';
import { tokenForAccount, type OAuthDeps } from './oauth-service.js';
import { checkAccountHealth } from './health.js';
import { validateProfileAssets, type AssetInput } from './assets.js';
import type { ProfileApi } from './profile.js';

export function accountOnboardingDeps(d: OAuthDeps, o: { profileApi: ProfileApi; assets: (scope: { tenantId: string; brandId?: string | null }, platform: Platform) => Promise<AssetInput & { fields?: Record<string, unknown> }>; profilesRoot?: string }): OnboardingDeps {
  const accountOf = async (scope: { tenantId: string; brandId?: string | null }, platform: string, subjectId: string) =>
    (await withScope(d.pool, scope, c => c.query(`SELECT id, owner_business_ref, granted_permissions FROM oge.account_registry WHERE platform=$1 AND provider_subject_id=$2`, [platform, subjectId]))).rows[0];
  return {
    async validateBrandAssets(scope, platform) {
      const a = await o.assets(scope, platform); const r = validateProfileAssets(platform as AccountPlatform, a);
      return { ok: r.ok, problems: r.problems, assets: { ...(a.fields ?? {}), ...(r.link && { website: r.link }) } };
    },
    async provisionWorkspace(scope, platform, m) { return { profileDir: provisionWorkspace({ tenantId: scope.tenantId, brandId: scope.brandId!, platform, ...m }, o.profilesRoot).profileDir }; },
    async marketConfig(scope) {
      const r = (await withScope(d.pool, scope, c => c.query(`SELECT bm.market_id, bm.content_locale, b.timezone FROM oge.brand_markets bm JOIN oge.brands b ON b.id=bm.brand_id WHERE bm.status <> 'PAUSED' ORDER BY bm.created_at LIMIT 1`))).rows[0];
      return r ? { locale: r.content_locale, timezone: r.timezone, country: r.market_id } : null;
    },
    /** Live readback with the stored credential: the account must be one the provider returns for the connected grant. */
    async readbackAccount(scope, platform, hint) {
      const subj = String(hint.subjectId ?? ''); if (!subj) return null;
      const acct = await accountOf(scope, platform, subj); if (!acct) return null;
      const tok = await tokenForAccount(d, { tenantId: scope.tenantId, brandId: scope.brandId! }, acct.id);
      const prov = (await withScope(d.pool, scope, c => c.query(`SELECT c.provider FROM oge.account_credentials ac JOIN oge.oauth_connections c ON c.id=ac.connection_id WHERE ac.account_id=$1`, [acct.id]))).rows[0]?.provider as ProviderId | undefined;
      if (!prov) return null;
      const sp = d.providers?.[prov] ?? PROVIDERS[prov];
      const me = await sp.discover(d.http, { accessToken: tok }).then(l => l.find(x => x.subjectId === subj && x.platform === platform), () => undefined);
      // Page tokens cannot list /me/accounts: fall back to the connection's user token for ownership readback
      const found = me ?? (await sp.discover(d.http, { accessToken: d.secrets.read((await withScope(d.pool, scope, c => c.query(`SELECT c.access_token_ref FROM oge.account_credentials ac JOIN oge.oauth_connections c ON c.id=ac.connection_id WHERE ac.account_id=$1`, [acct.id]))).rows[0].access_token_ref) })).find(x => x.subjectId === subj && x.platform === platform);
      if (!found) return null;
      return { subjectId: found.subjectId, ...(found.handle && { handle: found.handle }), ownerBusinessId: found.ownerBusinessId ?? null, grantedPermissions: acct.granted_permissions };
    },
    async applyProfile(scope, platform, subjectId, fields) {
      const acct = await accountOf(scope, platform, subjectId); const sc = { tenantId: scope.tenantId, brandId: scope.brandId! };
      const tok = await tokenForAccount(d, sc, acct.id);
      await o.profileApi.apply(tok, platform as AccountPlatform, subjectId, Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])));
      return o.profileApi.read(tok, platform as AccountPlatform, subjectId);
    },
    async readProfile(scope, platform, subjectId) {
      const acct = await accountOf(scope, platform, subjectId);
      return o.profileApi.read(await tokenForAccount(d, { tenantId: scope.tenantId, brandId: scope.brandId! }, acct.id), platform as AccountPlatform, subjectId);
    },
    async health(scope, platform, subjectId) {
      const acct = await accountOf(scope, platform, subjectId); if (!acct) return { ok: false, problems: ['account not registered'] };
      const h = await checkAccountHealth(d, { tenantId: scope.tenantId, brandId: scope.brandId! }, acct.id);
      return { ok: h.state === 'healthy', problems: h.problems };
    },
  };
}
