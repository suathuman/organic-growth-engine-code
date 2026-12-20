/**
 * Signed, single-use OAuth `state` + PKCE.
 *  state = base64url(payload JSON) "." base64url(HMAC-SHA256(key, "oge-oauth-state|" + payloadB64))
 *  payload binds tenant, brand, platform, provider, run, account, purpose, expiry and a 128-bit nonce.
 *  The DB stores only sha256(nonce) (single-use row). The PKCE verifier is DERIVED (HMAC of the nonce) so no verifier is stored anywhere.
 */
import crypto from 'node:crypto';

export interface StatePayload { v: 1; t: string; b: string; p: string; pr: string; r: string | null; a: string | null; u: 'connect' | 'reauth'; n: string; exp: number }
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const mac = (key: Buffer, s: string) => crypto.createHmac('sha256', key).update('oge-oauth-state|' + s).digest();

export function newNonce(): string { return crypto.randomBytes(16).toString('base64url'); }
export const nonceHash = (nonce: string) => crypto.createHash('sha256').update(nonce).digest('hex');

export function signState(key: Buffer, p: StatePayload): string {
  const body = b64(JSON.stringify(p));
  return `${body}.${b64(mac(key, body))}`;
}
export type StateCheck = { ok: true; payload: StatePayload } | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' };
export function verifyState(key: Buffer, state: unknown, now: number): StateCheck {
  if (typeof state !== 'string' || state.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(state)) return { ok: false, reason: 'malformed' };
  const [body, sig] = state.split('.') as [string, string];
  const want = mac(key, body); let got: Buffer; try { got = Buffer.from(sig, 'base64url'); } catch { return { ok: false, reason: 'malformed' }; }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return { ok: false, reason: 'bad_signature' };
  let p: StatePayload; try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'malformed' }; }
  if (p?.v !== 1 || typeof p.n !== 'string' || typeof p.t !== 'string' || typeof p.b !== 'string' || typeof p.exp !== 'number') return { ok: false, reason: 'malformed' };
  if (p.exp <= now) return { ok: false, reason: 'expired' };
  return { ok: true, payload: p };
}

export function pkceVerifier(key: Buffer, nonce: string): string { return crypto.createHmac('sha256', key).update('oge-oauth-pkce|' + nonce).digest('base64url'); }   // 43 chars, RFC 7636 charset
export function pkceChallenge(verifier: string): string { return crypto.createHash('sha256').update(verifier).digest('base64url'); }
