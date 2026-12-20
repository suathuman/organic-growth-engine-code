/**
 * Provider readbacks for the GUARDIAN process (ADR-022). The Guardian runs as `oge_guardian` and has no access to the OAuth tables; it finds
 * the account's credential through `account_registry.token_ref` (readable by it), reads the secret from the Keychain and asks the PROVIDER
 * who the token belongs to. Only these self-describing calls are used (no discovery through the user token), so Page/IG/channel ids come
 * straight from the provider for exactly the token OGE will publish with.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { META_VERSION, TTB_BASE } from '../../integrations/oauth/providers.js';
import { OAuthError, type AccountPlatform, type OAuthHttp, type SecretStore } from '../../integrations/oauth/types.js';
import { classifyOAuthResponse } from '../../integrations/oauth/providers.js';
import type { OnboardingDeps } from '../account-lifecycle/onboarding.js';
import type { GuardianProviderDeps } from '../../guardian/signer/service.js';

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
async function get(h: OAuthHttp, url: string, token: string): Promise<any> { const r = await h.request({ method: 'GET', url, headers: bearer(token) }); const e = classifyOAuthResponse(r); if (e) throw e; return r.json; }

/** TikTok Business call: 5xx/429 throw (transient, never read as "not shown"); 401 or a token-related error code → expired; another nonzero code or an
 *  unrecognised envelope → null (not shown). */
async function ttbPost(h: OAuthHttp, path: string, body: unknown): Promise<any | null> {
  const res = await h.request({ method: 'POST', url: `${TTB_BASE}${path}`, json: body });
  if (res.status === 429) throw new OAuthError('rate_limit', 'tiktok business rate limited', true, 60_000);
  if (res.status >= 500) throw new OAuthError('transient', `tiktok business ${res.status}`, true);
  const j = (res.json ?? {}) as { code?: unknown; message?: unknown; data?: any };
  if (res.status === 401 || (typeof j.code === 'number' && j.code !== 0 && /token/i.test(String(j.message ?? '')))) throw new OAuthError('expired', 'tiktok business token not accepted');
  return res.status === 200 && j.code === 0 && j.data && typeof j.data === 'object' ? j.data : null;
}

/**
 * WP-3: TikTok API for Business. Self-describing only: token_info returns WHOSE token this is (open_id) and its scopes; the open_id must equal the subject.
 * A bare OK from a route that merely echoes our business_id is never taken as ownership. Field names UNVERIFIED ({code,message,data:{open_id,scope}}) → else null.
 */
export async function ttbSelfReadback(h: OAuthHttp, subjectId: string, token: string): Promise<{ subjectId: string; ownerBusinessId: null; scopes: string[] } | null> {
  const ti = await ttbPost(h, '/tt_user/token_info/get/', { access_token: token });
  if (!ti || String(ti.open_id ?? '') !== subjectId) return null;
  return { subjectId, ownerBusinessId: null, scopes: String(ti.scope ?? '').split(/[,\s]+/).filter(Boolean) };
}

/** What the provider says about the account this token belongs to; null when the token does not show that subject. */
export async function selfReadback(h: OAuthHttp, platform: AccountPlatform, subjectId: string, token: string): Promise<{ subjectId: string; handle?: string; ownerBusinessId?: string | null; scopes?: string[] } | null> {
  if (platform === 'facebook') {
    const r = await get(h, `https://graph.facebook.com/${META_VERSION}/${encodeURIComponent(subjectId)}?fields=id,username,business`, token);
    return r?.id === subjectId ? { subjectId: r.id, ...(r.username && { handle: r.username }), ownerBusinessId: r.business?.id ? String(r.business.id) : null } : null;
  }
  if (platform === 'instagram') {
    try { const r = await get(h, `https://graph.instagram.com/${META_VERSION}/me?fields=user_id,username`, token); const id = String(r.user_id ?? r.id ?? ''); return id === subjectId ? { subjectId: id, handle: r.username, ownerBusinessId: null } : null; }
    catch (e) { if (!(e instanceof OAuthError)) throw e; }                                                   // not an Instagram-Login token → Instagram via the Page token
    const r = await get(h, `https://graph.facebook.com/${META_VERSION}/${encodeURIComponent(subjectId)}?fields=id,username`, token);
    return r?.id === subjectId ? { subjectId: r.id, handle: r.username, ownerBusinessId: null } : null;
  }
  if (platform === 'youtube') {
    const r = await get(h, 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', token); const c = (r.items ?? []).find((x: any) => x.id === subjectId);
    return c ? { subjectId: c.id, handle: c.snippet?.customUrl, ownerBusinessId: null } : null;
  }
  try { const r = await get(h, 'https://open.tiktokapis.com/v2/user/info/?fields=open_id,username', token); const u = r?.data?.user;
    return u?.open_id === subjectId ? { subjectId: u.open_id, handle: u.username, ownerBusinessId: null } : null; }
  catch (e) { if (!(e instanceof OAuthError)) throw e; }                                                     // not a Login Kit token → TikTok API for Business
  return ttbSelfReadback(h, subjectId, token);
}

export function guardianProviderDeps(o: { pool: Pool; http: OAuthHttp; secrets: SecretStore; rest: OnboardingDeps }): GuardianProviderDeps {
  const row = async (scope: { tenantId: string; brandId?: string | null }, platform: string, subjectId: string) =>
    (await withScope(o.pool, scope, c => c.query(`SELECT token_ref, granted_permissions FROM oge.account_registry WHERE platform=$1 AND provider_subject_id=$2`, [platform, subjectId]))).rows[0] as { token_ref: string | null; granted_permissions: string[] } | undefined;
  const { guardian: _g, ...rest } = o.rest; void _g;
  return {
    ...rest,
    async readbackAccount(scope, platform, hint) {
      const subj = String(hint.subjectId ?? ''); const r = subj ? await row(scope, platform, subj) : undefined; if (!r?.token_ref) return null;
      try { const rb = await selfReadback(o.http, platform as AccountPlatform, subj, o.secrets.read(r.token_ref)); return rb ? { ...rb, grantedPermissions: r.granted_permissions } : null; }
      catch (e) { if (e instanceof OAuthError && ['expired', 'revoked', 'invalid_grant', 'insufficient_scope'].includes(e.klass)) return null; throw e; }
    },
    async readbackTiktokBusiness(scope, subjectId) {
      const r = await row(scope, 'tiktok', subjectId); if (!r?.token_ref) return null;
      try { return await ttbSelfReadback(o.http, subjectId, o.secrets.read(r.token_ref)); }
      catch (e) { if (e instanceof OAuthError && ['expired', 'revoked', 'invalid_grant', 'insufficient_scope'].includes(e.klass)) return null; throw e; }
    },
    async health(scope, platform, subjectId) {
      const r = await row(scope, platform, subjectId); if (!r?.token_ref) return { ok: false, problems: ['no credential on the account'] };
      try { return (await selfReadback(o.http, platform as AccountPlatform, subjectId, o.secrets.read(r.token_ref))) ? { ok: true, problems: [] } : { ok: false, problems: ['provider does not show the account for this token'] }; }
      catch (e) { return { ok: false, problems: [e instanceof OAuthError ? `${e.klass}` : 'probe failed'] }; }
    },
  };
}
