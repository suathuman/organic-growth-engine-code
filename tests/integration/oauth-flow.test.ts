/**
 * OAuth lifecycle over real HTTP (fake providers on loopback): authorize → callback → exchange → discovery → binding → onboarding continues.
 * Oracles: identity comes from provider readback; state is signed/single-use/expiring/bound; PKCE enforced; scope shortfall → reconnect with reason;
 * the callback confirms ONLY the oauth_consent step through the operator role; no secret ever appears in logs, HTTP bodies, DB rows.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../infrastructure/database/db.js';
import { oauthHarness, png } from '../fixtures/fake-oauth-harness.js';
import { dueConnections, handleCallback, resumePendingConsents, selectAccount, startAuthorization, OAuthStartError, type OAuthDeps } from '../../engines/account-manager/oauth-service.js';
import { advanceOnboarding, confirmAssistedStep, startOnboarding } from '../../engines/account-lifecycle/onboarding.js';
import { buildServer, mintToken } from '../../apps/api/server.js';
import { oauthRoutes } from '../../apps/api/oauth-routes.js';
import { OperatorRoleUnavailable } from '../../apps/api/oauth-prod.js';
import { consentPass } from '../../apps/operator/consent-daemon.js';

type H = Awaited<ReturnType<typeof oauthHarness>>;
let h: H; const brands: { tenantId: string; brandId: string }[] = [];
const nb = async (l: string) => { const b = await h.newBrand(l); brands.push(b); return b; };
beforeAll(async () => { h = await oauthHarness(); });
afterAll(async () => { await h.close(); });

const acct = (s: { tenantId: string; brandId: string }, id: string) => withScope(h.pool, s, c => c.query(`SELECT * FROM oge.account_registry WHERE id=$1`, [id]).then(r => r.rows[0]));
const accts = (s: { tenantId: string; brandId: string }) => withScope(h.pool, s, c => c.query(`SELECT * FROM oge.account_registry`).then(r => r.rows));
const onb = (d: OAuthDeps) => () => h.onb(d);
const wait = async (s: { tenantId: string; brandId: string }, run: string, d: OAuthDeps) => advanceOnboarding(h.pool, s, run, onb(d)());

describe('full flow per provider', () => {
  it('YouTube (Google, PKCE S256): onboarding run → consent link → callback → ACTIVE-ready account; operator-role consent; run continues to the next human step', async () => {
    const s = await nb('oauth-yt'); const d = { ...h.deps, onboarding: onb(h.deps) };
    const run = await startOnboarding(h.pool, s, 'youtube');
    expect(await wait(s, run, d)).toMatchObject({ status: 'wait_user', step: 'account_created' });
    await confirmAssistedStep(h.op, { tenantId: s.tenantId }, run, 'account_created', 'operator', { channelHandle: '@brandchannel1' });
    expect(await wait(s, run, d)).toMatchObject({ status: 'wait_user', step: 'oauth_consent' });
    const st = await startAuthorization(d, s, { platform: 'youtube', capabilities: ['publish', 'comments', 'profile'], runId: run, actor: 'test' });
    expect(st.url).toContain('code_challenge_method=S256'); expect(st.url).toContain('accounts.google.com');
    expect(st.scopes).toEqual(expect.arrayContaining(['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.force-ssl']));
    // an agent (brand session) cannot confirm the consent itself — only the callback path via the operator role
    await expect(withScope(h.pool, s, c => c.query(`UPDATE oge.onboarding_steps SET operator_input='{}', operator='x' WHERE run_id=$1 AND key='oauth_consent'`, [run]))).rejects.toThrow(/operator/);
    const r = await h.browse(st.url);
    expect(r.status).toBe(200); expect(r.text).toContain('Account connected'); expect(r.text).not.toMatch(/code=|token/i);
    const [a] = await accts(s);
    expect(a).toMatchObject({ platform: 'youtube', status: 'OAUTH_CONNECTED' }); expect(a.provider_subject_id).toBe(h.fake.users.google.channels[0]!.id);   // identity from provider readback
    expect(a.token_ref).toMatch(/^keychain:oge\/oauth\//); expect(h.secrets.read(a.token_ref)).toMatch(/^ya29\.FAKE-/);
    expect(a.ownership_verified_at).not.toBeNull(); expect(a.granted_permissions).toContain('https://www.googleapis.com/auth/youtube.upload');
    // consent step confirmed by the callback; run advanced through readback + API profile to the next human step (avatar/banner)
    const steps = (await withScope(h.pool, s, c => c.query(`SELECT key, status, operator, output FROM oge.onboarding_steps WHERE run_id=$1 ORDER BY ordinal`, [run]))).rows;
    expect(steps.find(x => x.key === 'oauth_consent')).toMatchObject({ status: 'done', operator: 'oauth-callback' });
    expect(steps.find(x => x.key === 'ownership_readback')).toMatchObject({ status: 'done' });
    expect(steps.find(x => x.key === 'profile_api')).toMatchObject({ status: 'done' });
    expect(steps.find(x => x.key === 'profile_ui')?.status).toBe('wait_user');
    expect(h.fake.ytProfile.get(a.provider_subject_id)?.channel).toMatchObject({ description: 'Reactive streetwear', country: 'US' });   // profile written + read back through the API
    const conn = (await withScope(h.pool, s, c => c.query(`SELECT * FROM oge.oauth_connections`))).rows[0];
    expect(conn).toMatchObject({ provider: 'google', status: 'active', token_version: 1 }); expect(conn.refresh_token_ref).toMatch(/^keychain:oge\//); expect(conn.access_expires_at).not.toBeNull();
    const audits = (await withScope(h.pool, s, c => c.query(`SELECT detail FROM oge.audit_events WHERE object_id=$1 AND action='account.transition'`, [a.id]))).rows;
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });

  it('Facebook Login for Business: Page discovered from /me/accounts, Page token + business ref stored, ownership evidenced', async () => {
    const s = await nb('oauth-fb'); const st = await startAuthorization(h.deps, s, { platform: 'facebook', capabilities: ['publish', 'comments'], actor: 'test' });
    expect(st.url).toContain('facebook.com'); expect(st.url).not.toContain('code_challenge');
    const r = await h.browse(st.url); expect(r.text).toContain('Account connected');
    const [a] = await accts(s); const page = h.fake.users.meta_facebook.pages[0]!;
    expect(a).toMatchObject({ platform: 'facebook', status: 'OAUTH_CONNECTED', provider_subject_id: page.id, owner_business_ref: page.business });
    expect(h.secrets.read(a.token_ref)).toBe(page.token);                                       // the account uses its own Page token
    const ev = (await withScope(h.pool, s, c => c.query(`SELECT kind, verdict, subject_ref FROM oge.evidence_records WHERE brand_id=$1`, [s.brandId]))).rows;
    expect(ev).toEqual([{ kind: 'owner', verdict: 'PASS', subject_ref: page.id }]);
    expect(a.granted_permissions).toEqual(expect.arrayContaining(['pages_manage_posts', 'pages_show_list']));
  });

  it('Instagram Login (long-lived exchange) and TikTok Login Kit both reach OAUTH_CONNECTED', async () => {
    const s = await nb('oauth-ig'); const ig = await startAuthorization(h.deps, s, { platform: 'instagram', capabilities: ['publish', 'comments'], actor: 'test' });
    expect(ig.url).toContain('instagram.com/oauth/authorize'); expect((await h.browse(ig.url)).text).toContain('Account connected');
    const tt = await startAuthorization(h.deps, s, { platform: 'tiktok', capabilities: ['publish'], actor: 'test' }); expect((await h.browse(tt.url)).text).toContain('Account connected');
    const rows = await accts(s); expect(rows.map(r => [r.platform, r.status]).sort()).toEqual([['instagram', 'OAUTH_CONNECTED'], ['tiktok', 'OAUTH_CONNECTED']]);
    expect(rows.find(r => r.platform === 'instagram').provider_subject_id).toBe(h.fake.users.meta_instagram.id);
  });

  it('capabilities without an official scope are refused at start (YouTube has no messages; TikTok no comments)', async () => {
    const s = await nb('oauth-cap');
    await expect(startAuthorization(h.deps, s, { platform: 'youtube', capabilities: ['messages'], actor: 't' })).rejects.toThrow(/unsupported_capability/);
    await expect(startAuthorization(h.deps, s, { platform: 'tiktok', capabilities: ['comments'], actor: 't' })).rejects.toBeInstanceOf(OAuthStartError);
    await expect(startAuthorization(h.deps, s, { platform: 'youtube', provider: 'tiktok', capabilities: ['publish'], actor: 't' })).rejects.toThrow(/provider_platform_mismatch/);
  });
});

describe('state, CSRF, replay, PKCE', () => {
  it('tampered, foreign-key, replayed and expired states never reach the provider exchange', async () => {
    const s = await nb('oauth-csrf'); const before = h.fake.counts.exchange;
    const st = await startAuthorization(h.deps, s, { platform: 'youtube', capabilities: ['publish'], actor: 't' });
    const loc = await h.fake.browserConsent(st.url); const u = new URL(loc); const state = u.searchParams.get('state')!; const code = u.searchParams.get('code')!;
    const [body, sig] = state.split('.') as [string, string];
    const p = JSON.parse(Buffer.from(body, 'base64url').toString()); p.b = '00000000-0000-4000-8000-000000000000';           // retarget to another brand
    expect(await handleCallback(h.deps, { code, state: `${Buffer.from(JSON.stringify(p)).toString('base64url')}.${sig}` })).toMatchObject({ ok: false, code: 'invalid_state' });
    expect(await handleCallback(h.deps, { code, state: 'garbage' })).toMatchObject({ code: 'invalid_state' });
    expect(await handleCallback(h.deps, { code })).toMatchObject({ code: 'invalid_state' });
    const foreign = await handleCallback({ ...h.deps, stateKey: () => Buffer.alloc(32, 7) }, { code, state }); expect(foreign).toMatchObject({ code: 'invalid_state' });
    expect(h.fake.counts.exchange).toBe(before);
    expect(await handleCallback(h.deps, { code, state })).toMatchObject({ ok: true, code: 'connected' });                      // the legitimate one still works
    expect(await handleCallback(h.deps, { code, state })).toMatchObject({ ok: false, code: 'state_replayed' });               // replay
    expect(h.fake.counts.exchange).toBe(before + 1);
    // expired
    const st2 = await startAuthorization({ ...h.deps, stateTtlMs: 1000 }, s, { platform: 'tiktok', capabilities: ['publish'], actor: 't' });
    const l2 = new URL(await h.fake.browserConsent(st2.url)); h.setOffset(60_000);
    expect(await handleCallback(h.deps, { code: l2.searchParams.get('code'), state: l2.searchParams.get('state') })).toMatchObject({ ok: false, code: 'state_expired' });
    h.setOffset(0); expect(h.fake.counts.exchange).toBe(before + 1);
  });

  it('start refuses a run/account of another brand or tenant (state binding is validated at issue time)', async () => {
    const a = await nb('oauth-bind-a'); const b = await nb('oauth-bind-b'); const runB = await startOnboarding(h.pool, b, 'youtube');
    await expect(startAuthorization(h.deps, a, { platform: 'youtube', capabilities: ['publish'], runId: runB, actor: 't' })).rejects.toThrow(/run_not_visible/);
    await expect(startAuthorization(h.deps, a, { platform: 'youtube', capabilities: ['publish'], accountId: '00000000-0000-4000-8000-000000000001', actor: 't' })).rejects.toThrow(/account_not_visible/);
  });

  it('PKCE: a code that was issued against another challenge (code injection) fails the exchange; nothing is bound', async () => {
    const s = await nb('oauth-pkce'); const st = await startAuthorization(h.deps, s, { platform: 'youtube', capabilities: ['publish'], actor: 't' });
    const evil = h.tamper(st.url, u => u.searchParams.set('code_challenge', 'A'.repeat(43)));
    const r = await h.browse(evil); expect(r.status).toBe(502); expect(r.text).toContain('did not accept');
    expect(await accts(s)).toHaveLength(0);
    expect((await withScope(h.pool, s, c => c.query(`SELECT outcome FROM oge.oauth_states`))).rows[0].outcome).toBe('exchange_failed:invalid_grant');
  });

  it('user denies consent → denied, state consumed, nothing created', async () => {
    const s = await nb('oauth-deny'); const st = await startAuthorization(h.deps, s, { platform: 'tiktok', capabilities: ['publish'], actor: 't' });
    const state = new URL(st.url).searchParams.get('state')!;
    expect(await handleCallback(h.deps, { error: 'access_denied', state })).toMatchObject({ ok: false, code: 'denied' });
    expect(await handleCallback(h.deps, { code: 'x', state })).toMatchObject({ code: 'state_replayed' }); expect(await accts(s)).toHaveLength(0);
  });
});

describe('scope validation, subject binding, conflicts', () => {
  it('scope shortfall on first connect → WAIT_USER + reconnect_required with reason; consent NOT confirmed; full reconnect then connects', async () => {
    const s = await nb('oauth-short'); const d = { ...h.deps, onboarding: onb(h.deps) };
    const run = await startOnboarding(h.pool, s, 'youtube'); await wait(s, run, d); await confirmAssistedStep(h.op, { tenantId: s.tenantId }, run, 'account_created', 'operator', {}); await wait(s, run, d);
    h.fake.faults.grantOnly = ['https://www.googleapis.com/auth/youtube.readonly'];
    const st = await startAuthorization(d, s, { platform: 'youtube', capabilities: ['publish', 'comments'], runId: run, actor: 't' });
    const r = await h.browse(st.url); expect(r.text).toContain('permissions were not granted');
    const [a] = await accts(s); expect(a.status).toBe('WAIT_USER');
    const conn = (await withScope(h.pool, s, c => c.query(`SELECT status, reason FROM oge.oauth_connections`))).rows[0];
    expect(conn.status).toBe('reconnect_required'); expect(conn.reason).toMatch(/scope_shortfall: .*youtube\.upload/);
    expect((await withScope(h.pool, s, c => c.query(`SELECT status FROM oge.onboarding_steps WHERE run_id=$1 AND key='oauth_consent'`, [run]))).rows[0].status).toBe('wait_user');
    delete h.fake.faults.grantOnly;
    const again = await startAuthorization(d, s, { platform: 'youtube', capabilities: ['publish', 'comments'], runId: run, accountId: a.id, actor: 't' });
    expect(again.stateId).toBeTruthy(); const r2 = await h.browse(again.url); expect(r2.text).toContain('reconnected');
    expect((await acct(s, a.id)).status).toBe('OAUTH_CONNECTED');
    expect((await withScope(h.pool, s, c => c.query(`SELECT status FROM oge.onboarding_steps WHERE run_id=$1 AND key='oauth_consent'`, [run]))).rows[0].status).toBe('done');
  });

  it('reauthorization by a DIFFERENT provider identity is refused (subject_mismatch); the stray grant is never stored and, by default, NOT revoked (Meta revoke kills the whole app grant)', async () => {
    const s = await nb('oauth-subj'); const st = await startAuthorization(h.deps, s, { platform: 'tiktok', capabilities: ['publish'], actor: 't' }); await h.browse(st.url);
    const [a] = await accts(s); const revokes = h.fake.counts.revoke; const nConn = (await withScope(h.pool, s, c => c.query(`SELECT count(*)::int n FROM oge.oauth_connections`))).rows[0].n;
    const saved = h.fake.users.tiktok; h.fake.users.tiktok = h.fake.mkUser('9');
    try {
      const re = await startAuthorization(h.deps, s, { platform: 'tiktok', capabilities: ['publish'], accountId: a.id, actor: 't' });
      const r = await h.browse(re.url); expect(r.status).toBe(409);
    } finally { h.fake.users.tiktok = saved; }
    expect(h.fake.counts.revoke).toBe(revokes);
    expect((await withScope(h.pool, s, c => c.query(`SELECT count(*)::int n FROM oge.oauth_connections`))).rows[0].n).toBe(nConn);
    // opt-in: per-token providers (TikTok/Google) can revoke the stray grant; Meta never
    h.fake.users.tiktok = h.fake.mkUser('8');
    try { const re2 = await startAuthorization({ ...h.deps, revokeStrayGrants: true }, s, { platform: 'tiktok', capabilities: ['publish'], accountId: a.id, actor: 't' });
      const q = new URL(await h.fake.browserConsent(re2.url)).searchParams; expect(await handleCallback({ ...h.deps, revokeStrayGrants: true }, { code: q.get('code'), state: q.get('state') })).toMatchObject({ code: 'subject_mismatch' });
    } finally { h.fake.users.tiktok = saved; }
    expect(h.fake.counts.revoke).toBe(revokes + 1);
    expect((await acct(s, a.id)).status).toBe('OAUTH_CONNECTED');
  });

  it('the same provider account can never be bound by a second brand (conflict)', async () => {
    const a = await nb('oauth-conf-a'); const b = await h.siblingBrand(a, 'conf-b'); brands.push(b);
    await h.browse((await startAuthorization(h.deps, a, { platform: 'youtube', capabilities: ['publish'], actor: 't' })).url);
    const r = await h.browse((await startAuthorization(h.deps, b, { platform: 'youtube', capabilities: ['publish'], actor: 't' })).url);
    expect(r.status).toBe(409); expect(await accts(b)).toHaveLength(0);
    expect((await accts(a))[0].status).toBe('OAUTH_CONNECTED');
    // the refused brand keeps NO refreshable grant: connection is revoked locally and the refresh sweep skips it
    expect((await withScope(h.pool, b, c => c.query(`SELECT status, reason FROM oge.oauth_connections`))).rows).toEqual([{ status: 'revoked', reason: 'account_conflict' }]);
    expect(await dueConnections(h.deps, { tenantId: a.tenantId }, 10 * 365 * 86_400_000)).toEqual([{ id: expect.any(String), brandId: a.brandId }]);
  });

  it('several Pages and no matching hint → selection_required (candidates id+name only); selecting binds the chosen one; foreign ids refused', async () => {
    const s = await nb('oauth-sel'); const saved = h.fake.users.meta_facebook; const u = h.fake.mkUser('3');
    u.pages.push({ id: '104857600123999', name: 'Second Page', username: 'second', token: 'EAAPAGE-second-token-0000000000', ig: undefined } as never); h.fake.users.meta_facebook = u;
    try {
      const st = await startAuthorization(h.deps, s, { platform: 'facebook', capabilities: ['publish'], actor: 't' }); const r = await h.browse(st.url);
      expect(r.text).toContain('choose one'); expect(await accts(s)).toHaveLength(0);
      const conn = (await withScope(h.pool, s, c => c.query(`SELECT id, pending_selection FROM oge.oauth_connections`))).rows[0];
      expect(conn.pending_selection.candidates.map((c: any) => c.subjectId).sort()).toEqual([u.pages[0]!.id, '104857600123999'].sort());
      expect(await selectAccount(h.deps, s, conn.id, '999999999')).toMatchObject({ ok: false, code: 'subject_mismatch' });
      expect(await selectAccount(h.deps, s, conn.id, '104857600123999')).toMatchObject({ ok: true, code: 'connected' });
      expect((await accts(s))[0]).toMatchObject({ provider_subject_id: '104857600123999', status: 'OAUTH_CONNECTED' });
    } finally { h.fake.users.meta_facebook = saved; }
  });
});

describe('operator authority (ADR-021)', () => {
  it('operator role unavailable → tokens kept, consent stays pending, then resumed; callback never touches other steps', async () => {
    const s = await nb('oauth-op'); const d: OAuthDeps = { ...h.deps, operatorPool: () => { throw new Error('keychain locked'); }, onboarding: onb(h.deps) };
    const run = await startOnboarding(h.pool, s, 'youtube'); await wait(s, run, d); await confirmAssistedStep(h.op, { tenantId: s.tenantId }, run, 'account_created', 'operator', {}); await wait(s, run, d);
    const st = await startAuthorization(d, s, { platform: 'youtube', capabilities: ['publish'], runId: run, actor: 't' });
    const loc = await h.fake.browserConsent(st.url); const q = new URL(loc).searchParams;
    const res = await handleCallback(d, { code: q.get('code'), state: q.get('state') });
    expect(res).toMatchObject({ ok: true, consent: 'operator_unavailable' });
    expect((await accts(s))[0].status).toBe('OAUTH_CONNECTED');
    expect((await withScope(h.pool, s, c => c.query(`SELECT status FROM oge.onboarding_steps WHERE run_id=$1 AND key='oauth_consent'`, [run]))).rows[0].status).toBe('wait_user');
    expect(await resumePendingConsents({ ...h.deps, onboarding: onb(h.deps) }, s)).toBe(1);
    expect((await withScope(h.pool, s, c => c.query(`SELECT status, operator FROM oge.onboarding_steps WHERE run_id=$1 AND key='oauth_consent'`, [run]))).rows[0]).toMatchObject({ status: 'done', operator: 'oauth-callback' });
  });

  it('resume never trusts a stored state row: the grant must still prove the registered subject at the provider before the operator role is used', async () => {
    const s = await nb('oauth-resume'); const d: OAuthDeps = { ...h.deps, operatorPool: () => { throw new Error('keychain locked'); }, onboarding: onb(h.deps) };
    const run = await startOnboarding(h.pool, s, 'youtube'); await wait(s, run, d); await confirmAssistedStep(h.op, { tenantId: s.tenantId }, run, 'account_created', 'operator', {}); await wait(s, run, d);
    const st = await startAuthorization(d, s, { platform: 'youtube', capabilities: ['publish'], runId: run, actor: 't' });
    const q = new URL(await h.fake.browserConsent(st.url)).searchParams; expect(await handleCallback(d, { code: q.get('code'), state: q.get('state') })).toMatchObject({ consent: 'operator_unavailable' });
    for (const t of h.fake.access.values()) if (t.prov === 'google') t.revoked = true;                      // grant dies at the provider; the DB row still says "connected"
    expect(await resumePendingConsents({ ...h.deps, onboarding: onb(h.deps) }, s)).toBe(0);
    expect((await withScope(h.pool, s, c => c.query(`SELECT status, operator FROM oge.onboarding_steps WHERE run_id=$1 AND key='oauth_consent'`, [run]))).rows[0]).toEqual({ status: 'wait_user', operator: null });
  });

  it('H-NEW-1: with production-style deps (no operator role) consent stays pending; the operator daemon pass confirms it exactly once', async () => {
    const s = await nb('oauth-daemon'); const d: OAuthDeps = { ...h.deps, operatorPool: () => { throw new OperatorRoleUnavailable(); }, onboarding: onb(h.deps) };
    const run = await startOnboarding(h.pool, s, 'youtube'); await wait(s, run, d); await confirmAssistedStep(h.op, { tenantId: s.tenantId }, run, 'account_created', 'operator', {}); await wait(s, run, d);
    const st = await startAuthorization(d, s, { platform: 'youtube', capabilities: ['publish'], runId: run, actor: 't' });
    const q = new URL(await h.fake.browserConsent(st.url)).searchParams;
    expect(await handleCallback(d, { code: q.get('code'), state: q.get('state') })).toMatchObject({ ok: true, consent: 'operator_unavailable' });
    const daemon: OAuthDeps = { ...h.deps, onboarding: onb(h.deps) };                                    // the operator principal
    expect(await consentPass(daemon, s.tenantId)).toMatchObject({ confirmed: 1, errors: [] });
    expect((await withScope(h.pool, s, c => c.query(`SELECT status FROM oge.onboarding_steps WHERE run_id=$1 AND key='oauth_consent'`, [run]))).rows[0].status).toBe('done');
    expect(await consentPass(daemon, s.tenantId)).toMatchObject({ confirmed: 0, errors: [] });          // idempotent
    expect(await consentPass(d, s.tenantId)).toMatchObject({ confirmed: 0 });                            // a worker-style process can never confirm
  });

  it('a hint that contradicts the only candidate is NOT auto-bound (selection_required)', async () => {
    const s = await nb('oauth-hint'); const d: OAuthDeps = { ...h.deps, onboarding: onb(h.deps) };
    const run = await startOnboarding(h.pool, s, 'youtube'); await wait(s, run, d); await confirmAssistedStep(h.op, { tenantId: s.tenantId }, run, 'account_created', 'operator', { channelHandle: '@someoneelse' }); await wait(s, run, d);
    const r = await h.browse((await startAuthorization(d, s, { platform: 'youtube', capabilities: ['publish'], runId: run, actor: 't' })).url);
    expect(r.text).toContain('choose one'); expect(await accts(s)).toHaveLength(0);
  });

  it('a callback whose run is not yet at oauth_consent leaves it pending (consent: pending) and never confirms another step', async () => {
    const s = await nb('oauth-early'); const run = await startOnboarding(h.pool, s, 'youtube');           // run never advanced: account_created not even waiting
    const st = await startAuthorization(h.deps, s, { platform: 'youtube', capabilities: ['publish'], runId: run, actor: 't' });
    const q = new URL(await h.fake.browserConsent(st.url)).searchParams;
    expect(await handleCallback(h.deps, { code: q.get('code'), state: q.get('state') })).toMatchObject({ ok: true, consent: 'pending' });
    const steps = (await withScope(h.pool, s, c => c.query(`SELECT key, operator_input FROM oge.onboarding_steps WHERE run_id=$1`, [run]))).rows;
    expect(steps.filter(x => x.operator_input !== null)).toEqual([]);
  });
});

describe('API routes', () => {
  it('callback is NOT reachable on the bearer-protected server (documented: separate loopback listener); authorize needs brand token + scope', async () => {
    const s = await nb('oauth-api'); const app = buildServer(h.pool); await app.register(oauthRoutes, { deps: h.deps }); await app.ready();
    const tok = (await mintToken(h.pool, s, 'brand', ['brand:write', 'brand:read'], 3_600_000)).token; const ro = (await mintToken(h.pool, s, 'ro', ['job:read'], 3_600_000)).token;
    const tenantTok = (await mintToken(h.pool, { tenantId: s.tenantId }, 'tenant', ['brand:write'], 3_600_000)).token;
    const hdr = (t: string) => ({ authorization: `Bearer ${t}` });
    expect((await app.inject({ method: 'GET', url: '/oauth/callback/google?code=a&state=b', remoteAddress: '127.0.0.1' })).statusCode).toBe(401);          // a browser redirect carries no bearer
    expect((await app.inject({ method: 'GET', url: '/oauth/callback/google?code=a&state=b', remoteAddress: '127.0.0.1', headers: hdr(tok) })).statusCode).toBe(404);   // and the route is not served here at all
    expect((await app.inject({ method: 'POST', url: '/v1/oauth/authorize', remoteAddress: '127.0.0.1', payload: {} })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/oauth/authorize', remoteAddress: '127.0.0.1', headers: hdr(ro), payload: { platform: 'youtube', capabilities: ['publish'] } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/v1/oauth/authorize', remoteAddress: '127.0.0.1', headers: hdr(tenantTok), payload: { platform: 'youtube', capabilities: ['publish'] } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/v1/oauth/authorize', remoteAddress: '127.0.0.1', headers: hdr(tok), payload: { platform: 'youtube', capabilities: ['publish'], extra: 1 } })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/v1/oauth/authorize', remoteAddress: '127.0.0.1', headers: hdr(tok), payload: { platform: 'youtube', capabilities: ['publish', 'comments'] } });
    expect(ok.statusCode).toBe(201); const url = ok.json().url as string; expect(url).toContain('accounts.google.com');
    h.bodies.push(ok.body);
    expect((await h.browse(url)).text).toContain('Account connected');
    const list = await app.inject({ method: 'GET', url: '/v1/oauth/connections', remoteAddress: '127.0.0.1', headers: hdr(tok) });
    expect(list.statusCode).toBe(200); h.bodies.push(list.body); expect(list.json().connections).toHaveLength(1); expect(list.body).not.toMatch(/keychain|token_ref|access_token|refresh_token/);
    const other = await nb('oauth-api-other'); const otherTok = (await mintToken(h.pool, other, 'o', ['brand:read'], 3_600_000)).token;
    expect((await app.inject({ method: 'GET', url: '/v1/oauth/connections', remoteAddress: '127.0.0.1', headers: hdr(otherTok) })).json().connections).toEqual([]);   // brand isolation
    const cid = list.json().connections[0].id; const rv = await app.inject({ method: 'POST', url: `/v1/oauth/connections/${cid}/revoke`, remoteAddress: '127.0.0.1', headers: hdr(tok) });
    expect(rv.statusCode).toBe(200); h.bodies.push(rv.body); expect((await accts(s))[0].status).toBe('REVOKED');
    await app.close();
  });
});

describe('secret hygiene', () => {
  it('no provider-issued token, client secret or PKCE verifier appears in logs, HTTP bodies, DB rows or audit events (scan of everything above)', async () => {
    const r = await h.scan(brands); expect(r.hits).toEqual([]); expect(r.scanned).toBeGreaterThan(50); expect(r.needles).toBeGreaterThan(20);
    expect(h.logs.length).toBeGreaterThan(5);
    // the DB only ever holds Keychain references
    for (const row of await h.tenantDump(brands)) expect(row).not.toMatch(/ya29\.FAKE|EAAFAKE|EAAPAGE|act\.FAKE|IGAAFAKE|1\/\/FAKE/);
  });
});
