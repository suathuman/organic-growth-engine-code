/**
 * OAuth lifecycle primitives shared by the four provider bindings (Meta Facebook Login for Business, Instagram Login, Google, TikTok).
 * Transport and secret storage are injected: tests use a loopback fake provider + in-memory store, production uses fetch + Keychain.
 * Tokens exist only as in-memory strings between the provider and the SecretStore; they never enter logs, URLs, errors or DB rows.
 */
export type ProviderId = 'meta_facebook' | 'meta_instagram' | 'google' | 'tiktok' | 'tiktok_business';
export type AccountPlatform = 'facebook' | 'instagram' | 'youtube' | 'tiktok';
export type Capability = 'publish' | 'comments' | 'messages' | 'insights' | 'profile';

export interface OAuthRequest { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; headers?: Record<string, string>; form?: Record<string, string>; json?: unknown }
export interface OAuthResponse { status: number; json: unknown; headers: Record<string, string> }
export interface OAuthHttp { request(r: OAuthRequest): Promise<OAuthResponse> }

/** Keychain-shaped store. `put` never overwrites (Keychain `addSecret` semantics) — rotation uses a new versioned account name. */
export interface SecretStore {
  /** account: `[A-Za-z0-9/_.-]{1,100}`; value: Keychain-safe characters, 16..512. Returns `keychain:oge/<account>`. Throws if it exists. */
  put(account: string, value: string): string;
  read(ref: string): string;
  has(ref: string): boolean;
}

export interface ProviderApp { clientId: string; clientSecret: string }

export interface TokenSet {
  accessToken: string; refreshToken?: string;
  /** seconds; undefined = provider states no expiry */
  expiresInS?: number; refreshExpiresInS?: number;
  /** scopes reported by the token endpoint itself (may be absent → readback) */
  scopes?: string[];
  /** provider-side user id when the token endpoint returns it (IG user_id, TikTok open_id) */
  userId?: string;
}

export interface DiscoveredAccount {
  platform: AccountPlatform; subjectId: string; handle?: string; name?: string;
  ownerBusinessId?: string | null;
  /** account-specific token (Facebook Page token). Secret — goes to the SecretStore, never into rows/logs. */
  accessToken?: string;
  /** Instagram business account → the Page it hangs off */
  parentSubjectId?: string;
}

export type OAuthErrorClass = 'invalid_grant' | 'revoked' | 'expired' | 'invalid_client' | 'insufficient_scope' | 'access_denied' | 'rate_limit' | 'transient' | 'invalid_request' | 'unknown';
export class OAuthError extends Error {
  constructor(public klass: OAuthErrorClass, message: string, public retryable = false, public retryAfterMs?: number) { super(message); this.name = 'OAuthError'; }
}

export interface ProviderSpec {
  id: ProviderId; platforms: AccountPlatform[];
  /** UNVERIFIED flags are surfaced to the operator, never hidden. */
  pkce: 'S256' | 'none'; unverified: string[];
  scopesFor(caps: Capability[], platform: AccountPlatform): { scopes: string[]; unsupported: Capability[] };
  authorizeUrl(a: { app: ProviderApp; redirectUri: string; state: string; scopes: string[]; codeChallenge?: string }): string;
  exchangeCode(h: OAuthHttp, app: ProviderApp, a: { code: string; redirectUri: string; codeVerifier?: string }): Promise<TokenSet>;
  /** `refreshToken` undefined for providers that refresh with the access token (Meta, Instagram). */
  refresh(h: OAuthHttp, app: ProviderApp, a: { accessToken: string; refreshToken?: string }): Promise<TokenSet>;
  /** best-effort provider-side revocation; providers without a documented endpoint resolve with `{ remote: false }` */
  revoke(h: OAuthHttp, app: ProviderApp, a: { accessToken: string; refreshToken?: string }): Promise<{ remote: boolean }>;
  grantedScopes(h: OAuthHttp, t: TokenSet): Promise<string[]>;
  /** stable provider user id of the consenting user */
  userId(h: OAuthHttp, t: TokenSet): Promise<string>;
  discover(h: OAuthHttp, t: TokenSet): Promise<DiscoveredAccount[]>;
}
