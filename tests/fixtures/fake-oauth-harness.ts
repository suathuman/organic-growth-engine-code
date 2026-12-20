/** Shared harness for OAuth / account-manager integration tests: fake provider (real HTTP), real callback listener, in-memory secret store, log capture, leak scan. */
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { MemorySecretStore } from '../../integrations/oauth/secret-store.js';
import { buildOAuthCallbackServer } from '../../apps/api/oauth-routes.js';
import type { OAuthDeps } from '../../engines/account-manager/oauth-service.js';
import { freshBrand } from '../helpers/db.js';
import { GUARDIAN, registerGuardian, sharedGuardianPool } from '../helpers/signers.js';
import { buildGuardianDaemon } from '../../guardian/signer/daemon.js';
import { accountOnboardingDeps } from '../../engines/account-manager/onboarding-deps.js';
import { providerProfileApi } from '../../engines/account-manager/profile.js';
import type { OnboardingDeps } from '../../engines/account-lifecycle/onboarding.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { pkceVerifier, verifyState } from '../../integrations/oauth/state.js';
import { CLIENTS, startFakeOAuth } from './fake-oauth-provider.js';

export function png(w: number, h: number): Buffer { const b = Buffer.alloc(33); b.writeUInt32BE(0x89504e47, 0); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; }

export async function oauthHarness(o: { poolSize?: number } = {}) {
  const fake = await startFakeOAuth(); const secrets = new MemorySecretStore(); const logs: string[] = []; const bodies: string[] = [];
  const stateKey = crypto.randomBytes(32); const verifiers: string[] = []; let cbPort = 0; let offset = 0;
  const pool: Pool = appPool(o.poolSize ?? 16); const op: Pool = operatorPool(2);
  const base = (): OAuthDeps => ({
    pool, operatorPool: () => op, http: fake.transport(), secrets,
    apps: p => ({ clientId: CLIENTS[p].id, clientSecret: CLIENTS[p].secret }), stateKey: () => stateKey,
    redirectUri: p => `http://127.0.0.1:${cbPort}/oauth/callback/${p}`, now: () => new Date(Date.now() + offset), log: e => logs.push(JSON.stringify(e)),
  });
  const deps = base(); const ROOT = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-oauth-profiles-'));
  const appOnb = (d: OAuthDeps) => accountOnboardingDeps(d, { profileApi: providerProfileApi(fake.transport()), profilesRoot: ROOT, assets: async () => ({ avatar: png(400, 400), cover: png(2560, 1440), bio: 'Reactive streetwear', brandDomains: ['brand.example'], link: 'https://shop.brand.example/', fields: { description: 'Reactive streetwear', keywords: 'streetwear', country: 'US', avatar: 'sha:aa', banner: 'sha:bb' } }) });
  // the Guardian: own DB role (oge_guardian), own key, own provider readbacks via account_registry.token_ref
  // WP-2: assembled exactly like scripts/guardian-signerd.ts (guardian/signer/daemon.ts) — only transport + secret store are fakes
  const guardian = buildGuardianDaemon({ pool: sharedGuardianPool(), privateKey: GUARDIAN.privateKey, http: fake.transport(), secrets });
  deps.guardian = guardian; deps.onboarding = () => onb(deps);
  /** OnboardingDeps for the engine: app-level steps + the Guardian for fact steps */
  function onb(d: OAuthDeps = deps): OnboardingDeps { return { ...appOnb(d), guardian }; }
  /** a second brand in the SAME tenant (provider-account uniqueness is per tenant) */
  const siblingBrand = async (t: { tenantId: string }, slug: string) => { const brandId = crypto.randomUUID(); await withScope(pool, { tenantId: t.tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$3,'USD','America/New_York')`, [brandId, t.tenantId, `${slug}-${brandId.slice(0, 6)}`]));
    return { tenantId: t.tenantId, brandId }; };
  const newBrand = async (label: string) => { const b = await freshBrand(pool, label); await registerGuardian(b.tenantId);
    await withScope(pool, b, c => c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, status) VALUES ($1,$2,'US','en-US','USD','VALIDATED')`, [b.tenantId, b.brandId]));
    return b; };
  const cb = buildOAuthCallbackServer(deps); await cb.listen({ host: '127.0.0.1', port: 0 }); cbPort = (cb.server.address() as { port: number }).port;
  /** the human: opens the authorize URL, consents, the provider redirects the browser to OGE's loopback callback (real HTTP) */
  const browse = async (authorizeUrl: string) => {
    const loc = await fake.browserConsent(authorizeUrl);
    const st = new URL(loc).searchParams.get('state'); const v = verifyState(stateKey, st, 0); if (v.ok || (v as { reason: string }).reason === 'expired') { /* derive verifier for the scan */ }
    try { const p = JSON.parse(Buffer.from(st!.split('.')[0]!, 'base64url').toString()); verifiers.push(pkceVerifier(stateKey, p.n)); } catch { /* tampered */ }
    const res = await fetch(loc); const text = await res.text(); bodies.push(text, JSON.stringify([...res.headers.entries()]));
    return { status: res.status, text, location: loc };
  };
  const tamper = (loc: string, patch: (u: URL) => void) => { const u = new URL(loc); patch(u); return u.toString(); };
  const tenantDump = async (scopes: { tenantId: string; brandId: string }[]) => {
    const out: string[] = [];
    for (const s of scopes) for (const t of ['oauth_states', 'oauth_connections', 'account_credentials', 'account_profiles', 'account_health', 'account_registry', 'audit_events', 'onboarding_steps', 'onboarding_runs', 'evidence_records', 'account_creation_attempts', 'jobs'])
      out.push(...(await withScope(pool, s, c => c.query(`SELECT row_to_json(t)::text AS j FROM oge.${t} t`))).rows.map(r => r.j as string));
    return out;
  };
  /** every secret the provider issued, the client secrets, and every PKCE verifier must be absent from logs, HTTP bodies and DB rows */
  const scan = async (scopes: { tenantId: string; brandId: string }[], extra: string[] = []) => {
    const rows = await tenantDump(scopes); const hay = [...logs, ...bodies, ...rows, ...extra];
    const needles = [...fake.issued, ...Object.values(CLIENTS).map(c => c.secret), ...verifiers, ...secrets.values()];
    const hits: string[] = []; for (const n of needles) if (n.length >= 12) for (const h of hay) if (h.includes(n)) { hits.push(`${n.slice(0, 6)}… in ${h.slice(0, 60)}`); break; }
    return { hits, scanned: hay.length, needles: needles.length };
  };
  return { fake, secrets, logs, bodies, deps, base, onb, newBrand, siblingBrand, guardian, pool, op, cb, browse, tamper, scan, tenantDump, setOffset: (ms: number) => { offset = ms; },
    close: async () => { await cb.close(); await fake.close(); await pool.end(); await op.end(); } };
}
