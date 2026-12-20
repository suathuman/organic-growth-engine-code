/**
 * WP-2: how the Guardian signer daemon (scripts/guardian-signerd.ts) is assembled — one function, so the daemon and the tests build
 * the SAME service. The Guardian performs its provider readbacks itself (ADR-022): it reads the account's credential through
 * `account_registry.token_ref` (readable by oge_guardian), asks the provider who the token belongs to (guardianProviderDeps /
 * selfReadback) and records attested facts. It never provisions workspaces, edits profiles or validates brand assets — those
 * OnboardingDeps members refuse here, so a mis-wired caller fails loudly instead of the Guardian acting as the worker.
 */
import type crypto from 'node:crypto';
import type { Pool } from '../../infrastructure/database/db.js';
import type { OAuthHttp, SecretStore } from '../../integrations/oauth/types.js';
import type { OnboardingDeps } from '../../engines/account-lifecycle/onboarding.js';
import { guardianProviderDeps } from '../../engines/account-manager/guardian-deps.js';
import { GuardianService, type GenerationReadback } from './service.js';

const notGuardian = (what: string) => async (): Promise<never> => { throw new Error(`${what} is not a Guardian operation`); };
/** The OnboardingDeps surface the Guardian may NOT use; readbackAccount/health are replaced by guardianProviderDeps' own readbacks. */
export const GUARDIAN_REFUSES: Omit<OnboardingDeps, 'guardian'> = {
  validateBrandAssets: notGuardian('validateBrandAssets'), provisionWorkspace: notGuardian('provisionWorkspace'), marketConfig: notGuardian('marketConfig'),
  readbackAccount: notGuardian('readbackAccount (unbound)'), readProfile: notGuardian('readProfile'), health: notGuardian('health (unbound)'),
};

export interface GuardianDaemonConfig {
  pool: Pool;                         // oge_guardian
  privateKey: crypto.KeyObject;       // guardian/decision-signer (admin keychain)
  http: OAuthHttp;                    // production: fetchOAuthTransport() (SSRF allowlist, no redirects)
  secrets: SecretStore;               // production: Keychain
  generation?: (provider: string) => GenerationReadback | null;   // H4: bound with the production generation adapter (WP-8); absent → completion refuses
  now?: () => Date;
  tiktokMediaHost?: string;           // WP-3: host of OGE_TIKTOK_BUSINESS_MEDIA_BASE (the Guardian's own env), never from a request
}
export function buildGuardianDaemon(c: GuardianDaemonConfig): GuardianService {
  const deps = guardianProviderDeps({ pool: c.pool, http: c.http, secrets: c.secrets, rest: GUARDIAN_REFUSES });
  return new GuardianService({ pool: c.pool, privateKey: c.privateKey, deps, generation: c.generation ?? (() => null), ...(c.now && { now: c.now }), ...(c.tiktokMediaHost && { tiktokMediaHost: c.tiktokMediaHost }) });
}
