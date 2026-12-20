/**
 * Token import (blocker 4 fallback). Meta Facebook Login enforces HTTPS redirect URIs and the official docs document no localhost exception
 * (docs/runbooks/go-live-scalpriva.md, "Meta redirect URI"). When the panel will not accept `http://127.0.0.1:<port>/oauth/callback/meta_facebook`,
 * the owner gets a USER access token from Meta's own tools (Graph API Explorer / app dashboard) and pastes it into a hidden Keychain prompt:
 *     security add-generic-password -s oge -a oauth/import/<label> -w
 * This module then: reads the slot (never argv/env, only `oauth/import/*` slots), checks it with `debug_token` (valid, USER token, OUR app id,
 * not about to expire, publish scopes covered), exchanges it for a long-lived token (`fb_exchange_token`, the provider's own `refresh`),
 * re-checks the long token, and binds it through the SAME path as an OAuth callback (`bindImportedGrant` → Keychain refs, account registry,
 * Guardian ownership attestation). Dry-run (default) validates and lists the Pages/Instagram accounts it would bind; nothing is stored.
 * Run once per platform (facebook, then instagram). The pasted slot is never deleted or printed; short-lived tokens expire on their own.
 */
import { withScope } from '../../infrastructure/database/db.js';
import { META_VERSION, PROVIDERS, classifyOAuthResponse } from '../../integrations/oauth/providers.js';
import { OAuthError, type AccountPlatform, type ProviderApp, type TokenSet } from '../../integrations/oauth/types.js';
import { redactString } from '../../infrastructure/security/redact.js';
import { bindImportedGrant, type BrandScope, type CallbackResult, type OAuthDeps } from './oauth-service.js';

export class ImportError extends Error { constructor(public code: string, msg = '') { super(msg ? `${code}: ${msg}` : code); this.name = 'ImportError'; } }
export const SLOT = /^oauth\/import\/[A-Za-z0-9._-]{3,60}$/;
const MIN_REMAINING_S = 120;
const safe = (e: unknown) => redactString(String((e as Error)?.message ?? e)).slice(0, 240);

export interface DebugInfo { appId: string; type: string; userId: string; valid: boolean; expiresAt: number | null; scopes: string[] }
/** GET /debug_token authenticated with the APP token `<app-id>|<app-secret>` in a header (never in the URL). `input_token` is the only place the token travels. */
export async function debugToken(d: Pick<OAuthDeps, 'http'>, app: ProviderApp, token: string): Promise<DebugInfo> {
  const r = await d.http.request({ method: 'GET', url: `https://graph.facebook.com/${META_VERSION}/debug_token?input_token=${encodeURIComponent(token)}`, headers: { authorization: `Bearer ${app.clientId}|${app.clientSecret}` } });
  const err = classifyOAuthResponse(r); if (err) throw err;
  const x = ((r.json ?? {}) as { data?: Record<string, unknown> }).data ?? {};
  return { appId: String(x.app_id ?? ''), type: String(x.type ?? ''), userId: String(x.user_id ?? ''), valid: x.is_valid === true,
    expiresAt: typeof x.expires_at === 'number' && x.expires_at > 0 ? x.expires_at : null, scopes: Array.isArray(x.scopes) ? x.scopes.map(String) : [] };
}
/** Pure checks on a debug_token answer. Throws ImportError with a stable code. */
export function assertUsable(i: DebugInfo, app: ProviderApp, required: string[], nowS: number): { missingNone: true } {
  if (!i.valid) throw new ImportError('token_invalid', 'Meta reports the token as not valid (expired or revoked)');
  if (i.appId !== app.clientId) throw new ImportError('token_wrong_app', 'the token was issued for another app (Explorer: select the OGE app, then generate the token)');
  if (i.type !== 'USER') throw new ImportError('token_not_user', `expected a USER access token, got ${i.type || 'unknown'} (paste the user token; OGE derives the Page token itself)`);
  if (!i.userId) throw new ImportError('token_no_user');
  if (i.expiresAt !== null && i.expiresAt - nowS < MIN_REMAINING_S) throw new ImportError('token_expiring', 'the token expires within two minutes; generate a fresh one and import immediately');
  const missing = required.filter(s => !i.scopes.includes(s)); if (missing.length) throw new ImportError('scopes_missing', `generate the token with: ${missing.join(', ')}`);
  return { missingNone: true };
}

export interface ImportInput { platform: 'facebook' | 'instagram'; slot: string; actor: string; apply: boolean; pick?: string; now?: Date }
export interface ImportResult {
  mode: 'dry-run' | 'applied';
  token: { appIdMatches: true; type: 'USER'; userId: string; expiresAt: string | null; scopesCovered: string[] };
  candidates: { platform: string; subjectId: string; name?: string; handle?: string }[];
  longLived?: { expiresAt: string | null; userIdSame: true };
  bind?: Pick<CallbackResult, 'ok' | 'code' | 'message' | 'accountId' | 'connectionId' | 'candidates'>;
}

export async function importMetaToken(d: OAuthDeps, scope: BrandScope, i: ImportInput): Promise<ImportResult> {
  if (!SLOT.test(i.slot)) throw new ImportError('bad_slot', 'slot must look like oauth/import/<label> (only import slots are ever read)');
  if (i.actor.trim().length < 2) throw new ImportError('operator_required', 'set OGE_OPERATOR=<your name>');
  const sp = d.providers?.meta_facebook ?? PROVIDERS.meta_facebook; const now = i.now ?? new Date(); const nowS = Math.floor(now.getTime() / 1000);
  const app = await d.apps('meta_facebook');
  let token: string;
  try { token = d.secrets.read(`keychain:oge/${i.slot}`).trim(); } catch { throw new ImportError('slot_empty', `nothing in keychain:oge/${i.slot}; paste the token with: security add-generic-password -s oge -a ${i.slot} -w`); }
  const required = sp.scopesFor(['publish'], i.platform as AccountPlatform).scopes;
  const first = await guarded(() => debugToken(d, app, token)); assertUsable(first, app, required, nowS);
  const summary = { appIdMatches: true as const, type: 'USER' as const, userId: first.userId, expiresAt: first.expiresAt ? new Date(first.expiresAt * 1000).toISOString() : null, scopesCovered: required };
  const view = (f: { platform: string; subjectId: string; name?: string; handle?: string }[]) => f.filter(a => a.platform === i.platform).map(a => ({ platform: a.platform, subjectId: a.subjectId, ...(a.name && { name: a.name }), ...(a.handle && { handle: a.handle }) }));

  if (!i.apply) {
    const found = await guarded(() => sp.discover(d.http, { accessToken: token }));
    return { mode: 'dry-run', token: summary, candidates: view(found) };
  }
  // ---- apply: long-lived exchange → re-check → bind through the callback path
  const long: TokenSet = await guarded(() => sp.refresh(d.http, app, { accessToken: token }));
  if (!long.accessToken) throw new ImportError('exchange_failed', 'no long-lived token returned');   // the same token back is fine for an already long-lived input; the re-check below is the proof
  const second = await guarded(() => debugToken(d, app, long.accessToken)); assertUsable(second, app, required, nowS);
  if (second.userId !== first.userId) throw new ImportError('exchange_user_mismatch', 'the long-lived token belongs to another user');
  const granted = await guarded(() => sp.grantedScopes(d.http, long)); const userId = await guarded(() => sp.userId(d.http, long));
  const found = await guarded(() => sp.discover(d.http, long));
  const bind = await bindImportedGrant(d, scope, { provider: 'meta_facebook', platform: i.platform as AccountPlatform, capabilities: ['publish'], tokens: long, granted, userId, found, ...(i.pick && { pick: i.pick }) });
  await withScope(d.pool, scope, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'oauth.token_import','oauth_connection',$4,$5::jsonb)`,
    [scope.tenantId, scope.brandId, i.actor, bind.connectionId ?? scope.brandId, JSON.stringify({ provider: 'meta_facebook', platform: i.platform, slot: i.slot, code: bind.code, ok: bind.ok, accountId: bind.accountId ?? null, userId: second.userId, appIdChecked: true,
      expiresAt: second.expiresAt ? new Date(second.expiresAt * 1000).toISOString() : null, scopes: second.scopes })]));
  return { mode: 'applied', token: summary, candidates: view(found), longLived: { expiresAt: second.expiresAt ? new Date(second.expiresAt * 1000).toISOString() : null, userIdSame: true },
    bind: { ok: bind.ok, code: bind.code, message: bind.message, ...(bind.accountId && { accountId: bind.accountId }), ...(bind.connectionId && { connectionId: bind.connectionId }), ...(bind.candidates && { candidates: bind.candidates }) } };
}

/** Provider errors become ImportErrors with redacted text (no URL, no token). */
async function guarded<T>(f: () => Promise<T>): Promise<T> {
  try { return await f(); } catch (e) { if (e instanceof ImportError) throw e; throw new ImportError(e instanceof OAuthError ? `provider_${e.klass}` : 'provider_error', safe(e)); }
}
