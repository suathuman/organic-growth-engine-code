/**
 * Production OAuth dependencies (no secrets in code/env/argv): provider app credentials from Keychain
 * `oauth/<provider>/client-id` + `oauth/<provider>/client-secret` (entered by the user, onboarding checklist §6), state-signing key
 * `oauth/state-key` (generated once locally, never overwritten), operator pool ONLY in the operator daemon (H-NEW-1), tokens via keychainStore.
 * Redirect URIs are loopback-only: http://127.0.0.1:<OGE_OAUTH_PORT>/oauth/callback/<provider> (register exactly this in each app).
 */
import crypto from 'node:crypto';
import { createPool, type Pool } from '../../infrastructure/database/db.js';
import { addSecret, readSecret } from '../../infrastructure/security/keychain.js';
import { fetchOAuthTransport } from '../../integrations/oauth/http.js';
import { keychainStore } from '../../integrations/oauth/secret-store.js';
import type { OAuthDeps } from '../../engines/account-manager/oauth-service.js';
import type { ProviderId } from '../../integrations/oauth/types.js';

export const OAUTH_PORT = Number(process.env.OGE_OAUTH_PORT ?? 55471);
export function stateKey(): Buffer {
  try { const k = Buffer.from(readSecret('keychain:oge/oauth/state-key'), 'base64'); if (k.length >= 32) return k; throw new Error('state key too short'); }
  catch (e) { if (!/not found/i.test(String((e as Error).message))) throw e; }
  addSecret('oauth/state-key', crypto.randomBytes(32).toString('base64')); return stateKey();
}
/** Thrown by `operatorPool()` in every process that is not the operator principal (H-NEW-1). Callers treat it as "operator unavailable". */
export class OperatorRoleUnavailable extends Error { constructor() { super('the oge_operator role is not available in this process (H-NEW-1: only scripts/operator-daemon.ts holds it)'); this.name = 'OperatorRoleUnavailable'; } }
/**
 * The ONE builder of production OAuth deps for every process (worker, API/callback, operator daemon): same Keychain refs, same state
 * key decoding (the worker used to decode the key as utf8 while the API decoded base64 → every real callback would have failed
 * `invalid_state`). `operator: true` only in the operator daemon; everywhere else the operator role is unreachable and consent
 * confirmation stays pending until the daemon confirms it.
 */
/**
 * TikTok Business requires an https redirect that ends with `/` and has no port, query or fragment ([S10]): a loopback http URL is refused, so this provider needs
 * OGE_TTB_REDIRECT_URI = https://<host>/oauth/callback/tiktok_business/ forwarded (reverse proxy / tunnel) to the local callback server. Unset → refuse to start.
 */
export function ttbRedirect(v = process.env.OGE_TTB_REDIRECT_URI ?? ''): string {
  let u: URL; try { u = new URL(v); } catch { throw new Error('tiktok_business needs OGE_TTB_REDIRECT_URI (https, ending with /, no port/query/fragment)'); }
  if (u.protocol !== 'https:' || u.port || u.search || u.hash || !u.pathname.endsWith('/') || !u.pathname.includes('/oauth/callback/tiktok_business')) throw new Error('OGE_TTB_REDIRECT_URI must be https://<host>/…/oauth/callback/tiktok_business/ (no port/query/fragment)');
  return u.toString();
}
export function productionOAuthDeps(pool: Pool, db = process.env.OGE_DB ?? 'oge_dev', o: { operator?: boolean } = {}): OAuthDeps {
  let op: Pool | null = null;
  return {
    pool, http: fetchOAuthTransport(), secrets: keychainStore,
    operatorPool: () => { if (!o.operator) throw new OperatorRoleUnavailable(); return (op ??= createPool('oge_operator', db, 2)); },
    apps: (p: ProviderId) => {
      const id = readSecret(`keychain:oge/oauth/${p}/client-id`).trim(), secret = readSecret(`keychain:oge/oauth/${p}/client-secret`).trim();
      if (!id || !secret) throw new Error(`OAuth app for ${p} not configured`);
      return { clientId: id, clientSecret: secret };
    },
    stateKey, redirectUri: (p: ProviderId) => p === 'tiktok_business' ? ttbRedirect() : `http://127.0.0.1:${OAUTH_PORT}/oauth/callback/${p}`,
    log: e => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`),
  };
}
