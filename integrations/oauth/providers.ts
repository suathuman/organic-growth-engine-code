/**
 * Provider bindings. Every endpoint/parameter below comes from docs/research/provider-contracts-2026-11-28.md (fetched official docs)
 * unless marked `// UNVERIFIED` — those are listed per provider in `unverified` and surfaced to the operator.
 *  - meta_instagram : Instagram API with Instagram Login (§1.1/§1.2)         - google : Google OAuth 2.0 + YouTube Data API v3 (§3.1)
 *  - meta_facebook  : Facebook Login for Business (+ Instagram via Page)      - tiktok : Login Kit v2 (§2.1)
 * Secrets travel in POST form bodies or Authorization headers EXCEPT the two documented Instagram GETs (`ig_exchange_token` carries client_secret + the short
 * token, `refresh_access_token` the long token) — transport and errors never log URLs and messages pass redact.ts. Meta token endpoints are called with POST
 * (docs show GET) — UNVERIFIED.
 */
import { redactString } from '../../infrastructure/security/redact.js';
import { OAuthError, type AccountPlatform, type Capability, type DiscoveredAccount, type OAuthHttp, type OAuthResponse, type ProviderApp, type ProviderId, type ProviderSpec, type TokenSet } from './types.js';

export const META_VERSION = 'v27.0';   // contract §1.1 examples; override per deployment
const uniq = (a: string[]) => [...new Set(a)];
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const qs = (o: Record<string, string | undefined>) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined) as [string, string][]).toString();
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
const list = (v: unknown): string[] => Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[,\s]+/).filter(Boolean) : [];
const safeMsg = (s: unknown) => redactString(String(s ?? '')).slice(0, 200);

/** Classifies an OAuth/Graph/Google/TikTok error response. Heuristics for "revoked" vs "expired" are UNVERIFIED wording matches. */
export function classifyOAuthResponse(res: OAuthResponse): OAuthError | null {
  const j = (res.json ?? {}) as Record<string, any>;
  if (res.status >= 200 && res.status < 300 && !j.error && !(j.error?.code && j.error.code !== 'ok')) return null;
  // TikTok envelope: {error:{code:'ok'|...}} on 200s
  if (j.error && typeof j.error === 'object' && 'code' in j.error && j.error.code === 'ok') return null;
  const e = j.error;
  if (e && typeof e === 'object' && typeof e.code === 'number' && (e.fbtrace_id !== undefined || e.type !== undefined)) {      // Meta Graph (always carries type/fbtrace_id)
    const code = e.code as number, sub = num(e.error_subcode), msg = safeMsg(e.message);
    if (code === 190) return new OAuthError(sub === 458 || sub === 459 || /revok|deauthor|removed the app|uninstall/i.test(msg) ? 'revoked' : 'expired', `meta ${code}/${sub ?? '-'}: ${msg}`);
    if (code === 10 || (code >= 200 && code <= 299)) return new OAuthError('insufficient_scope', `meta ${code}: ${msg}`);
    if ([4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014)) return new OAuthError('rate_limit', `meta ${code}: ${msg}`, true, 15 * 60_000);
    if (code === 1 || code === 2 || e.is_transient === true || res.status >= 500) return new OAuthError('transient', `meta ${code}: ${msg}`, true);
    if (code === 101 || code === 102) return new OAuthError('invalid_client', `meta ${code}: ${msg}`);
    return new OAuthError(code === 100 ? 'invalid_request' : 'unknown', `meta ${code}: ${msg}`);
  }
  const code = typeof e === 'string' ? e : (typeof e === 'object' && e && typeof e.code === 'string' ? e.code : undefined);   // oauth2 / TikTok
  const desc = safeMsg(j.error_description ?? j.error?.message ?? j.error_message ?? '');
  if (res.status === 429 || code === 'rate_limit_exceeded') return new OAuthError('rate_limit', `rate limited`, true, 60_000);
  if (res.status >= 500 || code === 'server_error' || code === 'temporarily_unavailable') return new OAuthError('transient', `provider ${res.status} ${code ?? ''}`, true);
  if (code === 'invalid_grant') return new OAuthError(/revok/i.test(desc) && !/expir/i.test(desc) ? 'revoked' : 'invalid_grant', `invalid_grant: ${desc}`);
  if (code === 'access_denied') return new OAuthError('access_denied', `access_denied: ${desc}`);
  if (code === 'invalid_client' || code === 'unauthorized_client') return new OAuthError('invalid_client', `${code}: ${desc}`);
  if (code === 'invalid_scope' || code === 'scope_not_authorized') return new OAuthError('insufficient_scope', `${code}: ${desc}`);
  if (code === 'access_token_invalid' || res.status === 401) return new OAuthError('expired', `unauthorized: ${desc}`);
  if (res.status === 403 && /insufficient|scope|permission/i.test(JSON.stringify(j).slice(0, 500))) return new OAuthError('insufficient_scope', `forbidden: ${desc}`);
  return new OAuthError(code === 'invalid_request' ? 'invalid_request' : 'unknown', `${code ?? `http ${res.status}`}: ${desc}`);
}
async function call(h: OAuthHttp, r: Parameters<OAuthHttp['request']>[0]): Promise<any> {
  const res = await h.request(r); const err = classifyOAuthResponse(res); if (err) throw err; return res.json;
}
function need(c: Capability[], map: Partial<Record<Capability, string[]>>): { scopes: string[]; unsupported: Capability[] } {
  const scopes: string[] = []; const unsupported: Capability[] = [];
  for (const k of c) { const s = map[k]; if (!s) unsupported.push(k); else scopes.push(...s); }
  return { scopes: uniq(scopes), unsupported };
}

// ---------------------------------------------------------------------------------------------- Instagram Login
export const metaInstagram: ProviderSpec = {
  id: 'meta_instagram', platforms: ['instagram'], pkce: 'none',
  unverified: ['PKCE not offered (state + single-use code only)', 'token revocation endpoint (none documented → local revoke only)', 'ig_exchange_token / refresh_access_token are documented GETs with secrets in the query string', 'instagram_business_manage_insights/messages scope names for insights/messages'],
  scopesFor: (c) => need(c, {   // contract §1.1 (publish/comments); insights/messages names UNVERIFIED
    publish: ['instagram_business_basic', 'instagram_business_content_publish'], comments: ['instagram_business_basic', 'instagram_business_manage_comments'],
    profile: ['instagram_business_basic'], insights: ['instagram_business_basic', 'instagram_business_manage_insights'], messages: ['instagram_business_basic', 'instagram_business_manage_messages'] }),
  authorizeUrl: ({ app, redirectUri, state, scopes }) => `https://www.instagram.com/oauth/authorize?${qs({ client_id: app.clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(','), state })}`,
  async exchangeCode(h, app, a) {
    const code = a.code.replace(/#_$/, '');                                   // contract §1.2: strip trailing #_
    const short = await call(h, { method: 'POST', url: 'https://api.instagram.com/oauth/access_token', form: { client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'authorization_code', redirect_uri: a.redirectUri, code } });
    const d = short?.data?.[0] ?? short;
    if (!d?.access_token) throw new OAuthError('unknown', 'instagram token response without access_token');
    const long = await call(h, { method: 'GET', url: `https://graph.instagram.com/access_token?${qs({ grant_type: 'ig_exchange_token', client_secret: app.clientSecret, access_token: d.access_token })}` });
    return { accessToken: long.access_token, expiresInS: num(long.expires_in), scopes: list(d.permissions), ...(d.user_id !== undefined && { userId: String(d.user_id) }) };
  },
  async refresh(h, _app, a) {
    const r = await call(h, { method: 'GET', url: `https://graph.instagram.com/refresh_access_token?${qs({ grant_type: 'ig_refresh_token', access_token: a.accessToken })}` });
    return { accessToken: r.access_token, expiresInS: num(r.expires_in) };
  },
  async revoke() { return { remote: false }; },
  async grantedScopes(_h, t) { return t.scopes ?? []; },     // reported by the token endpoint (`permissions`)
  async userId(h, t) { if (t.userId) return t.userId; const me = await call(h, { method: 'GET', url: `https://graph.instagram.com/${META_VERSION}/me?fields=user_id`, headers: bearer(t.accessToken) }); return String(me.user_id ?? me.id); },
  async discover(h, t) {
    const me = await call(h, { method: 'GET', url: `https://graph.instagram.com/${META_VERSION}/me?fields=user_id,username,account_type`, headers: bearer(t.accessToken) });
    const id = String(me.user_id ?? me.id ?? ''); if (!id) return [];
    return [{ platform: 'instagram', subjectId: id, handle: me.username, name: me.username }];
  },
};

// ---------------------------------------------------------------------------------------------- Facebook Login for Business
export const metaFacebook: ProviderSpec = {
  id: 'meta_facebook', platforms: ['facebook', 'instagram'], pkce: 'none',
  unverified: ['PKCE not documented for Facebook Login', 'Facebook Login for Business uses config_id instead of scope — NOT implemented (classic dialog with scope is used)', 'business{id} on /me/accounts may require business_management (ownerBusinessId stays null without it)', 'Meta token endpoints are called with POST (docs show GET)', 'long-lived user token re-exchange as refresh', 'insights/messages/profile scope lists'],
  scopesFor: (c, platform) => platform === 'instagram'
    ? need(c, { publish: ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement', 'pages_show_list'], comments: ['instagram_basic', 'instagram_manage_comments', 'pages_read_engagement', 'pages_show_list'],
        profile: ['instagram_basic', 'pages_show_list'], insights: ['instagram_basic', 'instagram_manage_insights', 'pages_read_engagement', 'pages_show_list'], messages: ['instagram_basic', 'instagram_manage_messages', 'pages_messaging', 'pages_show_list'] })
    : need(c, { publish: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'], comments: ['pages_show_list', 'pages_read_engagement', 'pages_manage_engagement', 'pages_read_user_content'],
        profile: ['pages_show_list', 'pages_manage_metadata'], insights: ['pages_show_list', 'pages_read_engagement', 'read_insights'], messages: ['pages_show_list', 'pages_messaging'] }),
  authorizeUrl: ({ app, redirectUri, state, scopes }) => `https://www.facebook.com/${META_VERSION}/dialog/oauth?${qs({ client_id: app.clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(','), state })}`,
  async exchangeCode(h, app, a) {
    const short = await call(h, { method: 'POST', url: `https://graph.facebook.com/${META_VERSION}/oauth/access_token`, form: { client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: a.redirectUri, code: a.code } });
    return metaLong(h, app, short.access_token);
  },
  async refresh(h, app, a) { return metaLong(h, app, a.accessToken); },
  async revoke(h, _app, a) { await call(h, { method: 'DELETE', url: `https://graph.facebook.com/${META_VERSION}/me/permissions`, headers: bearer(a.accessToken) }); return { remote: true }; },
  async grantedScopes(h, t) {
    const r = await call(h, { method: 'GET', url: `https://graph.facebook.com/${META_VERSION}/me/permissions`, headers: bearer(t.accessToken) });
    return (r.data ?? []).filter((p: any) => p.status === 'granted').map((p: any) => String(p.permission));
  },
  async userId(h, t) { const me = await call(h, { method: 'GET', url: `https://graph.facebook.com/${META_VERSION}/me?fields=id`, headers: bearer(t.accessToken) }); return String(me.id); },
  async discover(h, t) {
    const out: DiscoveredAccount[] = []; let url: string | undefined = `https://graph.facebook.com/${META_VERSION}/me/accounts?${qs({ fields: 'id,name,username,access_token,business{id},instagram_business_account{id,username}', limit: '100' })}`;
    for (let i = 0; url && i < 20; i++) {                                    // follow paging.next (bounded)
      const r = await call(h, { method: 'GET', url, headers: bearer(t.accessToken) });
      for (const p of r.data ?? []) {
        out.push({ platform: 'facebook', subjectId: String(p.id), name: p.name, handle: p.username, ownerBusinessId: p.business?.id ? String(p.business.id) : null, accessToken: p.access_token });
        if (p.instagram_business_account?.id) out.push({ platform: 'instagram', subjectId: String(p.instagram_business_account.id), handle: p.instagram_business_account.username, name: p.instagram_business_account.username, parentSubjectId: String(p.id), accessToken: p.access_token, ownerBusinessId: p.business?.id ? String(p.business.id) : null });
      }
      url = r.paging?.next && /^https:\/\/graph\.facebook\.com\//.test(r.paging.next) ? r.paging.next : undefined;
    }
    return out;
  },
};
async function metaLong(h: OAuthHttp, app: ProviderApp, shortOrCurrent: string): Promise<TokenSet> {
  const r = await call(h, { method: 'POST', url: `https://graph.facebook.com/${META_VERSION}/oauth/access_token`, form: { grant_type: 'fb_exchange_token', client_id: app.clientId, client_secret: app.clientSecret, fb_exchange_token: shortOrCurrent } });
  return { accessToken: r.access_token, expiresInS: num(r.expires_in) };
}

// ---------------------------------------------------------------------------------------------- Google / YouTube
const G = 'https://www.googleapis.com/auth/';
export const google: ProviderSpec = {
  id: 'google', platforms: ['youtube'], pkce: 'S256',
  unverified: ['access-token lifetime (contract §7.5; read from expires_in)', 'sensitive-scope verification status of the OAuth project', 'yt-analytics.readonly for insights', 'refresh token expires in 7 days while the project is in Testing/External'],
  scopesFor: (c) => need(c, { publish: [G + 'youtube.upload', G + 'youtube.readonly'], comments: [G + 'youtube.force-ssl'], profile: [G + 'youtube'], insights: [G + 'youtube.readonly', G + 'yt-analytics.readonly'] /* messages: YouTube has no DM API */ }),
  authorizeUrl: ({ app, redirectUri, state, scopes, codeChallenge }) => `https://accounts.google.com/o/oauth2/v2/auth?${qs({ client_id: app.clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(' '), state, access_type: 'offline', prompt: 'consent', ...(codeChallenge && { code_challenge: codeChallenge, code_challenge_method: 'S256' }) })}`,
  async exchangeCode(h, app, a) {
    const r = await call(h, { method: 'POST', url: 'https://oauth2.googleapis.com/token', form: { grant_type: 'authorization_code', code: a.code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: a.redirectUri, ...(a.codeVerifier && { code_verifier: a.codeVerifier }) } });
    return { accessToken: r.access_token, ...(r.refresh_token && { refreshToken: r.refresh_token }), expiresInS: num(r.expires_in), refreshExpiresInS: num(r.refresh_token_expires_in), scopes: list(r.scope) };
  },
  async refresh(h, app, a) {
    if (!a.refreshToken) throw new OAuthError('invalid_grant', 'no refresh token stored');
    const r = await call(h, { method: 'POST', url: 'https://oauth2.googleapis.com/token', form: { grant_type: 'refresh_token', refresh_token: a.refreshToken, client_id: app.clientId, client_secret: app.clientSecret } });
    return { accessToken: r.access_token, ...(r.refresh_token && { refreshToken: r.refresh_token }), expiresInS: num(r.expires_in), scopes: list(r.scope) };
  },
  async revoke(h, _app, a) { await call(h, { method: 'POST', url: 'https://oauth2.googleapis.com/revoke', form: { token: a.refreshToken ?? a.accessToken } }); return { remote: true }; },
  async grantedScopes(_h, t) { return t.scopes ?? []; },
  async userId(h, t) { const a = await google.discover(h, t); if (!a[0]) throw new OAuthError('insufficient_scope', 'no YouTube channel visible to this grant'); return a[0].subjectId; },
  async discover(h, t) {
    const r = await call(h, { method: 'GET', url: `https://www.googleapis.com/youtube/v3/channels?${qs({ part: 'snippet', mine: 'true', maxResults: '50' })}`, headers: bearer(t.accessToken) });
    return (r.items ?? []).map((c: any): DiscoveredAccount => ({ platform: 'youtube', subjectId: String(c.id), handle: c.snippet?.customUrl, name: c.snippet?.title }));
  },
};

// ---------------------------------------------------------------------------------------------- TikTok
export const tiktok: ProviderSpec = {
  id: 'tiktok', platforms: ['tiktok'], pkce: 'none',   // UNVERIFIED: PKCE required for desktop only (hex-encoded S256, non-standard); not mentioned for web [community-accounts S14]
  unverified: ['PKCE for web apps (contract §7.4: documented as required for mobile/desktop)', 'revoke endpoint /v2/oauth/revoke/', 'comment/message scopes do not exist in Login Kit', 'loopback http redirect acceptance (TikTok may require https)', 'TikTok API for Business Accounts auth (business-api.tiktok.com /tt_user/oauth2/*) is NOT implemented — only Login Kit v2', 'user.info.stats / video.list scope names for insights'],
  scopesFor: (c) => need(c, { publish: ['user.info.basic', 'video.publish', 'video.upload'], profile: ['user.info.basic', 'user.info.profile'], insights: ['user.info.basic', 'user.info.stats', 'video.list'] /* comments, messages: none */ }),
  authorizeUrl: ({ app, redirectUri, state, scopes, codeChallenge }) => `https://www.tiktok.com/v2/auth/authorize/?${qs({ client_key: app.clientId, scope: scopes.join(','), response_type: 'code', redirect_uri: redirectUri, state, ...(codeChallenge && { code_challenge: codeChallenge, code_challenge_method: 'S256' }) })}`,
  async exchangeCode(h, app, a) {
    const r = await call(h, { method: 'POST', url: 'https://open.tiktokapis.com/v2/oauth/token/' /* UNVERIFIED url */, form: { client_key: app.clientId, client_secret: app.clientSecret, code: a.code, grant_type: 'authorization_code', redirect_uri: a.redirectUri, ...(a.codeVerifier && { code_verifier: a.codeVerifier }) } });
    return tt(r);
  },
  async refresh(h, app, a) {
    if (!a.refreshToken) throw new OAuthError('invalid_grant', 'no refresh token stored');
    return tt(await call(h, { method: 'POST', url: 'https://open.tiktokapis.com/v2/oauth/token/' /* UNVERIFIED url */, form: { client_key: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: a.refreshToken } }));
  },
  async revoke(h, app, a) { await call(h, { method: 'POST', url: 'https://open.tiktokapis.com/v2/oauth/revoke/', form: { client_key: app.clientId, client_secret: app.clientSecret, token: a.accessToken } }); return { remote: true }; },   // UNVERIFIED endpoint
  async grantedScopes(_h, t) { return t.scopes ?? []; },
  async userId(h, t) { return t.userId ?? (await tiktok.discover(h, t))[0]?.subjectId ?? ((): never => { throw new OAuthError('unknown', 'no TikTok user id'); })(); },
  async discover(h, t) {
    const r = await call(h, { method: 'GET', url: `https://open.tiktokapis.com/v2/user/info/?${qs({ fields: 'open_id,union_id,display_name,username' })}`, headers: bearer(t.accessToken) });
    const u = r?.data?.user; if (!u?.open_id) return [];
    return [{ platform: 'tiktok', subjectId: String(u.open_id), handle: u.username, name: u.display_name }];
  },
};
function tt(r: any): TokenSet {
  if (!r?.access_token) throw new OAuthError('unknown', 'tiktok token response without access_token');
  return { accessToken: r.access_token, refreshToken: r.refresh_token, expiresInS: num(r.expires_in), refreshExpiresInS: num(r.refresh_expires_in), scopes: list(r.scope), ...(r.open_id && { userId: String(r.open_id) }) };
}

// ---------------------------------------------------------------------------------------------- TikTok API for Business (Accounts API)
/**
 * WP-3: OAuth for the TikTok API for Business Accounts API — the ONLY route OGE publishes TikTok through (preflight denies Direct Post). Source:
 * docs/research/community-accounts-apis-2026-11-29.md §4a "Auth (Accounts API)" [S10][S2]: console-provided authorize URL on www.tiktok.com/v2/auth/authorize,
 * `auth_code` (10 min, single use), POST /tt_user/oauth2/token/ (client_id, client_secret, grant_type=authorization_code, auth_code, redirect_uri), access 1 day,
 * refresh 1 year, POST /tt_user/oauth2/refresh_token/, POST /tt_user/oauth2/revoke/, scope inspection /tt_user/token_info/get/; redirect must be https, end with
 * `/`, no port (production enforces this in apps/api/oauth-prod.ts). The research read the portal as rendered text: request/response FIELD NAMES, the
 * {code,message,data} envelope, the Access-Token header and the account-info route are UNVERIFIED and listed below; every unrecognised answer FAILS CLOSED.
 */
export const TTB_BASE = 'https://business-api.tiktok.com/open_api/v1.3';
async function ttbCall(h: OAuthHttp, r: Parameters<OAuthHttp['request']>[0]): Promise<any> {
  const res = await h.request(r); const j = (res.json ?? {}) as { code?: unknown; message?: unknown; data?: any };
  if (res.status === 429) throw new OAuthError('rate_limit', 'tiktok business rate limited', true, 60_000);
  if (res.status >= 500) throw new OAuthError('transient', `tiktok business ${res.status}`, true);
  if (res.status === 401) throw new OAuthError('expired', 'tiktok business unauthorized');
  if (res.status >= 400 && res.status !== 400) throw new OAuthError('unknown', `tiktok business http ${res.status}`);
  if (j.code === 0 && res.status < 300) return j.data ?? {};
  const msg = safeMsg(j.message ?? `http ${res.status}`);
  if (typeof j.code !== 'number') throw new OAuthError('unknown', `tiktok business: unrecognised response (${msg})`);   // fail closed on an unknown envelope
  if (/rate|frequen|too many/i.test(msg)) throw new OAuthError('rate_limit', `tiktok business ${j.code}: ${msg}`, true, 60_000);
  if (/revok|deauthor|cancel+ed authori/i.test(msg)) throw new OAuthError('revoked', `tiktok business ${j.code}: ${msg}`);
  if (/expir|invalid.*(token|auth_code|code)|refresh/i.test(msg)) throw new OAuthError('invalid_grant', `tiktok business ${j.code}: ${msg}`);
  if (/scope|permission/i.test(msg)) throw new OAuthError('insufficient_scope', `tiktok business ${j.code}: ${msg}`);
  if (/client|app_?id|secret/i.test(msg)) throw new OAuthError('invalid_client', `tiktok business ${j.code}: ${msg}`);
  throw new OAuthError('unknown', `tiktok business ${j.code}: ${msg}`);
}
function ttbTokens(d: any): TokenSet {
  if (!d?.access_token || !d?.open_id) throw new OAuthError('unknown', 'tiktok business token response without access_token/open_id');
  return { accessToken: String(d.access_token), ...(d.refresh_token && { refreshToken: String(d.refresh_token) }), expiresInS: num(d.expires_in), refreshExpiresInS: num(d.refresh_token_expires_in ?? d.refresh_expires_in),
    scopes: list(d.scope), userId: String(d.open_id) };
}
export const tiktokBusiness: ProviderSpec = {
  id: 'tiktok_business', platforms: ['tiktok'], pkce: 'none',   // no PKCE mentioned for this flow [S2]
  unverified: ['authorize URL parameters (console-provided URL; client_key/scope/redirect_uri/state assumed like Login Kit)', 'redirect query parameter name auth_code (callback accepts code or auth_code)',
    'token/refresh/revoke request field names and the {code,message,data} envelope', 'Access-Token request header', 'account info route /business/get/ and its fields', 'scope names user.info.basic / user.insights / video.insights',
    'whether refresh rotates the refresh token (a returned one is stored, otherwise the old one is kept)'],
  scopesFor: (c) => need(c, { publish: ['user.info.basic', 'video.publish', 'video.list'], profile: ['user.info.basic'], insights: ['user.info.basic', 'video.list', 'video.insights', 'user.insights'],
    comments: ['user.info.basic', 'comment.list', 'comment.list.manage'], messages: ['user.info.basic', 'message.list.read', 'message.list.send', 'message.list.manage'] }),
  authorizeUrl: ({ app, redirectUri, state, scopes }) => `https://www.tiktok.com/v2/auth/authorize?${qs({ client_key: app.clientId, scope: scopes.join(','), response_type: 'code', redirect_uri: redirectUri, state, disable_auto_auth: '1' })}`,
  async exchangeCode(h, app, a) {
    return ttbTokens(await ttbCall(h, { method: 'POST', url: `${TTB_BASE}/tt_user/oauth2/token/`, json: { client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'authorization_code', auth_code: a.code, redirect_uri: a.redirectUri } }));
  },
  async refresh(h, app, a) {
    if (!a.refreshToken) throw new OAuthError('invalid_grant', 'no refresh token stored');
    const t = ttbTokens(await ttbCall(h, { method: 'POST', url: `${TTB_BASE}/tt_user/oauth2/refresh_token/`, json: { client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: a.refreshToken } }));
    return t.refreshToken ? t : { ...t, refreshToken: a.refreshToken };
  },
  async revoke(h, app, a) { await ttbCall(h, { method: 'POST', url: `${TTB_BASE}/tt_user/oauth2/revoke/`, json: { client_id: app.clientId, client_secret: app.clientSecret, access_token: a.accessToken } }); return { remote: true }; },
  async grantedScopes(h, t) {
    if (t.scopes?.length) return t.scopes;
    const d = await ttbCall(h, { method: 'POST', url: `${TTB_BASE}/tt_user/token_info/get/`, json: { access_token: t.accessToken } }); return list(d?.scope);
  },
  async userId(_h, t) { if (!t.userId) throw new OAuthError('unknown', 'tiktok business token without open_id'); return t.userId; },
  async discover(h, t) {
    const id = await tiktokBusiness.userId(h, t);
    const d = await ttbCall(h, { method: 'GET', url: `${TTB_BASE}/business/get/?${qs({ business_id: id, fields: JSON.stringify(['username', 'display_name']) })}`, headers: { 'Access-Token': t.accessToken } });
    return [{ platform: 'tiktok', subjectId: id, handle: d?.username, name: d?.display_name }];
  },
};

export const PROVIDERS: Record<ProviderId, ProviderSpec> = { meta_facebook: metaFacebook, meta_instagram: metaInstagram, google, tiktok, tiktok_business: tiktokBusiness };
export const defaultProviderFor = (p: AccountPlatform): ProviderId => p === 'facebook' ? 'meta_facebook' : p === 'instagram' ? 'meta_instagram' : p === 'youtube' ? 'google' : 'tiktok';
export type { AccountPlatform };
