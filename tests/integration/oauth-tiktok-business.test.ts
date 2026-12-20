/**
 * WP-3: TikTok API for Business (Accounts API) OAuth — the only route OGE publishes TikTok through. Over the fake provider (real HTTP): connect with
 * `auth_code`, discovery via the business account route, refresh (1-day access), revoke, error envelope classification (fails closed on an unknown
 * shape), secret hygiene, and the production redirect rule (https, trailing `/`, no port). Field names are UNVERIFIED (see the provider's `unverified`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { withScope } from '../../infrastructure/database/db.js';
import { oauthHarness } from '../fixtures/fake-oauth-harness.js';
import { refreshConnection, revokeConnection, startAuthorization, tokenForAccount } from '../../engines/account-manager/oauth-service.js';
import { tiktokBusiness, PROVIDERS } from '../../integrations/oauth/providers.js';
import { OAuthError, type OAuthHttp } from '../../integrations/oauth/types.js';
import { ttbRedirect } from '../../apps/api/oauth-prod.js';
import { PLATFORM_SPECS } from '../../engines/publishing-engine/platforms.js';
import { tiktokBusinessEligible } from '../../engines/publishing-engine/preflight.js';
import { ttbSelfReadback } from '../../engines/account-manager/guardian-deps.js';
import { buildGuardianDaemon } from '../../guardian/signer/daemon.js';
import { GuardianRequest } from '../../guardian/signer/socket.js';
import { tiktokBusinessSubject } from '../../guardian/signer/subjects.js';
import { GUARDIAN, sharedGuardianPool } from '../helpers/signers.js';

type H = Awaited<ReturnType<typeof oauthHarness>>;
let h: H; const brands: { tenantId: string; brandId: string }[] = [];
beforeAll(async () => { h = await oauthHarness({ poolSize: 12 }); });
afterAll(async () => { await h.close(); });
const reset = () => { h.setOffset(0); for (const k of Object.keys(h.fake.faults)) delete (h.fake.faults as Record<string, unknown>)[k]; };

async function connect(capabilities: ('publish' | 'comments' | 'profile')[] = ['publish', 'comments']) {
  const s = await h.newBrand('ttb'); brands.push(s);
  const st = await startAuthorization(h.deps, s, { platform: 'tiktok', provider: 'tiktok_business', capabilities, actor: 't' });
  return { s, st, r: await h.browse(st.url) };
}

describe('TikTok Business OAuth', () => {
  it('connects through auth_code: business account discovered by open_id, scopes for publish+comments, UNVERIFIED items surfaced, account OAUTH_CONNECTED', async () => {
    reset(); const { s, st, r } = await connect();
    expect(st.provider).toBe('tiktok_business'); expect(st.unverified.length).toBeGreaterThan(3);
    expect(new URL(st.url).host).toBe('www.tiktok.com'); expect(new URL(st.url).searchParams.get('disable_auto_auth')).toBe('1');
    expect(st.scopes).toEqual(expect.arrayContaining(['video.publish', 'comment.list', 'comment.list.manage']));
    expect(new URL(r.location).searchParams.has('auth_code')).toBe(true);                      // the provider names it auth_code; the callback accepts it
    expect(r.status).toBe(200);
    const a = (await withScope(h.pool, s, c => c.query(`SELECT platform, provider_subject_id, display_handle, status FROM oge.account_registry`))).rows;
    expect(a).toEqual([{ platform: 'tiktok', provider_subject_id: 'ttb-open-u1', display_handle: expect.anything(), status: 'OAUTH_CONNECTED' }]);
    const cn = (await withScope(h.pool, s, c => c.query(`SELECT provider, status, access_expires_at, refresh_expires_at FROM oge.oauth_connections`))).rows[0];
    expect(cn.provider).toBe('tiktok_business'); expect(cn.status).toBe('active');
    expect((cn.access_expires_at as Date).getTime() - Date.now()).toBeGreaterThan(86_000_000);         // ~1 day access token
    expect((await h.scan([s])).hits).toEqual([]);
  });
  it('refresh (non-rotating answer keeps the stored refresh token), token access, revoke; refresh error → RECONNECT', async () => {
    reset(); const { s } = await connect();
    const connId = (await withScope(h.pool, s, c => c.query(`SELECT id FROM oge.oauth_connections`))).rows[0].id as string;
    const acct = (await withScope(h.pool, s, c => c.query(`SELECT id FROM oge.account_registry`))).rows[0].id as string;
    h.setOffset(86_000_000); const r1 = await refreshConnection(h.base(), s, connId); expect(r1.status).toBe('refreshed');
    h.setOffset(2 * 86_000_000); const r2 = await refreshConnection(h.base(), s, connId); expect(r2.status).toBe('refreshed');   // the kept refresh token still works
    expect(await tokenForAccount(h.base(), s, acct)).toMatch(/^ttbact\.FAKE-/);
    h.fake.faults.refreshError = { error: 'invalid_grant', desc: 'refresh_token is invalid or expired' }; h.setOffset(3 * 86_000_000);
    const r3 = await refreshConnection(h.base(), s, connId); expect(r3).toMatchObject({ status: 'lost', to: 'RECONNECT' });
    expect((await withScope(h.pool, s, c => c.query(`SELECT status FROM oge.account_registry WHERE id=$1`, [acct]))).rows[0].status).toBe('RECONNECT');
    reset(); const x = await connect(); const xc = (await withScope(h.pool, x.s, c => c.query(`SELECT id FROM oge.oauth_connections`))).rows[0].id as string;
    expect(await revokeConnection(h.base(), x.s, xc, 'tester')).toEqual({ remote: true, status: 'revoked' });
    expect((await h.scan(brands)).hits).toEqual([]);
  });
  it('error envelope: nonzero code is classified; an unrecognised shape fails closed; 5xx/429 retryable', async () => {
    const http = (status: number, json: unknown): OAuthHttp => ({ request: async () => ({ status, json, headers: {} }) });
    const app = { clientId: 'x', clientSecret: 'y' };
    const k = async (status: number, json: unknown) => tiktokBusiness.exchangeCode(http(status, json), app, { code: 'c', redirectUri: 'https://x/' }).then(() => 'ok', (e: OAuthError) => e.klass);
    expect(await k(200, { code: 40102, message: 'invalid auth_code' })).toBe('invalid_grant');
    expect(await k(200, { code: 40100, message: 'no permission for scope' })).toBe('insufficient_scope');
    expect(await k(200, { code: 40001, message: 'invalid client_id or secret' })).toBe('invalid_client');
    expect(await k(200, { code: 12345, message: 'something new' })).toBe('unknown');
    expect(await k(200, { access_token: 'looks like oauth2 but is not the envelope' })).toBe('unknown');   // fail closed
    expect(await k(200, { code: 0, message: 'OK', data: { access_token: 'a' } })).toBe('unknown');        // no open_id → no subject → refuse
    expect(await k(503, {})).toBe('transient'); expect(await k(429, {})).toBe('rate_limit');
    expect(PROVIDERS.tiktok_business).toBe(tiktokBusiness);
  });
  it('production redirect: https, trailing slash, no port/query; TikTok publish cap 15 per account per 24h', () => {
    expect(ttbRedirect('https://oge.example.com/oauth/callback/tiktok_business/')).toBe('https://oge.example.com/oauth/callback/tiktok_business/');
    for (const bad of ['', 'http://oge.example.com/oauth/callback/tiktok_business/', 'https://oge.example.com:8443/oauth/callback/tiktok_business/', 'https://oge.example.com/oauth/callback/tiktok_business',
      'https://oge.example.com/oauth/callback/tiktok_business/?x=1', 'https://oge.example.com/elsewhere/']) expect(() => ttbRedirect(bad)).toThrow(/OGE_TTB_REDIRECT_URI/);
    expect(PLATFORM_SPECS.tiktok.maxApiPublishesPer24h).toBe(15);
  });
});

describe('TikTok Business eligibility (Guardian issuer)', () => {
  const HOST = 'media.verified.example';
  const g = (host?: string) => buildGuardianDaemon({ pool: sharedGuardianPool(), privateKey: GUARDIAN.privateKey, http: h.fake.transport(), secrets: h.secrets, ...(host && { tiktokMediaHost: host }) });
  const acctOf = async (s: { tenantId: string; brandId: string }) => (await withScope(h.pool, s, c => c.query(`SELECT id FROM oge.account_registry`))).rows[0].id as string;
  it('token_info proves the account + video.publish → attested policy evidence that the preflight predicate accepts for THIS account only', async () => {
    reset(); const { s } = await connect(); const acct = await acctOf(s);
    const r = await g(HOST).attestTiktokBusinessEligibility(s, acct); expect(r).toMatchObject({ ok: true, observed: { subjectId: 'ttb-open-u1', host: HOST } });
    const id = (r as { evidenceId: string }).evidenceId;
    const ev = (await withScope(h.pool, s, c => c.query(`SELECT kind, subject_ref, source, verified_by FROM oge.evidence_records WHERE id=$1`, [id]))).rows[0];
    expect(ev).toEqual({ kind: 'policy', subject_ref: tiktokBusinessSubject(acct, HOST), source: 'guardian-provider-readback;host=guardian-config', verified_by: 'guardian-signer' });
    const ok = (accountId: string) => withScope(h.pool, s, c => tiktokBusinessEligible(c, { evidence_ids: [id] }, { brandId: s.brandId, accountId }, new Date()));
    expect(await ok(acct)).toBe(true); expect(await ok(crypto.randomUUID())).toBe(false);
  });
  it('refuses: no configured host, no video.publish scope, a non-TikTok account; the request schema carries no host', async () => {
    reset(); const { s } = await connect(); const acct = await acctOf(s);
    expect(await g().attestTiktokBusinessEligibility(s, acct)).toMatchObject({ ok: false, reason: expect.stringMatching(/media host/) });
    const p = await connect(['profile']); expect(await g(HOST).attestTiktokBusinessEligibility(p.s, await acctOf(p.s))).toMatchObject({ ok: false, reason: expect.stringMatching(/video.publish/) });
    const ig = (await withScope(h.pool, s, c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status) VALUES ($1,$2,'instagram','17841400000000001','RECONNECT') RETURNING id`, [s.tenantId, s.brandId]))).rows[0].id;
    expect(await g(HOST).attestTiktokBusinessEligibility(s, ig)).toMatchObject({ ok: false });
    expect(GuardianRequest.safeParse({ op: 'attestTiktokBusinessEligibility', tenantId: s.tenantId, brandId: s.brandId, accountId: acct, host: 'evil.example' }).success).toBe(false);
    expect(GuardianRequest.safeParse({ op: 'attestTiktokBusinessEligibility', tenantId: s.tenantId, brandId: s.brandId, accountId: acct }).success).toBe(true);
    const n = (await withScope(h.pool, p.s, c => c.query(`SELECT count(*)::int n FROM oge.evidence_records WHERE kind='policy'`))).rows[0].n; expect(n).toBe(0);
  });
  it('ownership readback is self-describing: a token of ANOTHER open_id is not shown (even if a route echoes OK); 5xx/429 throw, never "not shown"', async () => {
    const stub = (status: number, json: unknown): OAuthHttp & { urls: string[] } => { const urls: string[] = []; return { urls, request: async (r) => { urls.push(r.url); return { status, json, headers: {} }; } }; };
    const other = stub(200, { code: 0, message: 'OK', data: { open_id: 'ttb-open-someone-else', scope: 'video.publish' } });
    expect(await ttbSelfReadback(other, 'ttb-open-u1', 't')).toBeNull(); expect(other.urls.every(u => u.includes('/tt_user/token_info/get/'))).toBe(true);
    expect(await ttbSelfReadback(stub(200, { code: 0, message: 'OK', data: {} }), 'ttb-open-u1', 't')).toBeNull();          // no identity → not shown
    expect(await ttbSelfReadback(stub(200, { open_id: 'ttb-open-u1' }), 'ttb-open-u1', 't')).toBeNull();                    // not the envelope → not shown
    expect(await ttbSelfReadback(stub(200, { code: 0, data: { open_id: 'ttb-open-u1', scope: 'user.info.basic,video.publish' } }), 'ttb-open-u1', 't')).toEqual({ subjectId: 'ttb-open-u1', ownerBusinessId: null, scopes: ['user.info.basic', 'video.publish'] });
    await expect(ttbSelfReadback(stub(503, {}), 'ttb-open-u1', 't')).rejects.toMatchObject({ klass: 'transient' });
    await expect(ttbSelfReadback(stub(429, {}), 'ttb-open-u1', 't')).rejects.toMatchObject({ klass: 'rate_limit' });
    await expect(ttbSelfReadback(stub(200, { code: 40105, message: 'access_token is invalid' }), 'ttb-open-u1', 't')).rejects.toMatchObject({ klass: 'expired' });
  });
});
