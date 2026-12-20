/**
 * Token lifecycle: refresh + rotation, concurrent refresh protection (row lock + single-flight), revoked/expired grants → RECONNECT/REVOKED with
 * permission-epoch bump (signed approvals die), reauthorization, token access, brand isolation, and secret hygiene — over the fake providers (real HTTP).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../infrastructure/database/db.js';
import { oauthHarness } from '../fixtures/fake-oauth-harness.js';
import { refreshConnection, revokeConnection, startAuthorization, tokenForAccount, TokenUnavailableError, dueConnections, type OAuthDeps } from '../../engines/account-manager/oauth-service.js';
import type { Capability, AccountPlatform } from '../../integrations/oauth/types.js';

type H = Awaited<ReturnType<typeof oauthHarness>>;
let h: H; const brands: { tenantId: string; brandId: string }[] = [];
beforeAll(async () => { h = await oauthHarness({ poolSize: 20 }); });
afterAll(async () => { await h.close(); });

async function connect(platform: AccountPlatform, caps: Capability[] = ['publish']) {
  const s = await h.newBrand(`rf-${platform}`); brands.push(s);
  const r = await h.browse((await startAuthorization(h.deps, s, { platform, capabilities: caps, actor: 't' })).url); expect(r.status).toBe(200);
  const a = (await withScope(h.pool, s, c => c.query(`SELECT * FROM oge.account_registry`))).rows[0];
  const cn = (await withScope(h.pool, s, c => c.query(`SELECT * FROM oge.oauth_connections`))).rows[0];
  expect(a.status).toBe('OAUTH_CONNECTED');
  return { s, a, connId: cn.id as string };
}
const conn = (s: { tenantId: string; brandId: string }, id: string) => withScope(h.pool, s, c => c.query(`SELECT * FROM oge.oauth_connections WHERE id=$1`, [id])).then(r => r.rows[0]);
const acct = (s: { tenantId: string; brandId: string }, id: string) => withScope(h.pool, s, c => c.query(`SELECT * FROM oge.account_registry WHERE id=$1`, [id])).then(r => r.rows[0]);
const reset = () => { h.setOffset(0); for (const k of Object.keys(h.fake.faults)) delete (h.fake.faults as Record<string, unknown>)[k]; };

describe('concurrent refresh protection', () => {
  it('10 independent managers (separate processes in production) refresh the same expiring token → exactly ONE provider refresh call', async () => {
    reset(); const { s, connId } = await connect('youtube'); const before = h.fake.counts.refresh;
    h.fake.faults.refreshDelayMs = 300; h.setOffset(3_500_000);                       // access token (3599 s) is inside the 10 min horizon
    const managers: OAuthDeps[] = Array.from({ length: 10 }, () => h.base());          // no shared in-process state: only the DB row lock can serialize them
    const res = await Promise.all(managers.map(m => refreshConnection(m, s, connId)));
    expect(h.fake.counts.refresh - before).toBe(1);
    expect(res.filter(r => r.status === 'refreshed')).toHaveLength(1); expect(res.filter(r => r.status === 'fresh')).toHaveLength(9);
    expect((await conn(s, connId)).token_version).toBe(2);
    // same-process single-flight: 10 callers share one promise
    h.setOffset(7_000_000); const one = h.base(); const b2 = h.fake.counts.refresh;
    const r2 = await Promise.all(Array.from({ length: 10 }, () => refreshConnection(one, s, connId)));
    expect(h.fake.counts.refresh - b2).toBe(1); expect(new Set(r2.map(r => JSON.stringify(r))).size).toBe(1); reset();
  });
  it('rotation race on a ROTATING provider (TikTok): 10 managers cannot burn the single-use refresh token', async () => {
    reset(); const { s, a, connId } = await connect('tiktok'); const before = h.fake.counts.refresh;
    h.fake.faults.refreshDelayMs = 200; h.setOffset(7_000_000);
    const res = await Promise.all(Array.from({ length: 10 }, () => refreshConnection(h.base(), s, connId)));
    expect(h.fake.counts.refresh - before).toBe(1); expect(res.every(r => r.status === 'refreshed' || r.status === 'fresh')).toBe(true);
    const c = await conn(s, connId); expect(c.status).toBe('active'); expect(c.token_version).toBe(2);
    expect((await acct(s, a.id)).token_ref).toBe(c.access_token_ref); reset();
  });
});

describe('rotation', () => {
  it('TikTok: refresh token rotates every time; the newest is stored atomically with new versioned refs; the old one is dead at the provider', async () => {
    reset(); const { s, a, connId } = await connect('tiktok'); const c1 = await conn(s, connId); const oldRefresh = h.secrets.read(c1.refresh_token_ref);
    h.setOffset(7_000_000); expect(await refreshConnection(h.base(), s, connId)).toMatchObject({ status: 'refreshed', tokenVersion: 2 });
    h.setOffset(14_000_000); expect(await refreshConnection(h.base(), s, connId)).toMatchObject({ status: 'refreshed', tokenVersion: 3 });   // would fail if v2's refresh token were not persisted
    const c3 = await conn(s, connId);
    expect(c3.refresh_token_ref).not.toBe(c1.refresh_token_ref); expect(c3.access_token_ref).toMatch(/access-3$/); expect(c3.refresh_token_ref).toMatch(/refresh-3$/);
    expect(h.fake.refresh.get(oldRefresh)!.used).toBe(true);
    expect((await acct(s, a.id)).token_ref).toBe(c3.access_token_ref);
    expect(await tokenForAccount(h.base(), s, a.id)).toBe(h.secrets.read(c3.access_token_ref));
    reset();
  });
  it('Google keeps its refresh token (no rotation); Meta/Instagram refresh with the access token (no refresh token stored)', async () => {
    reset(); const g = await connect('youtube'); const gr = (await conn(g.s, g.connId)).refresh_token_ref; h.setOffset(3_500_000);
    await refreshConnection(h.base(), g.s, g.connId); expect((await conn(g.s, g.connId)).refresh_token_ref).toBe(gr);
    h.setOffset(0); const ig = await connect("instagram"); const f = await connect("facebook"); h.setOffset(5_183_500_000);
    for (const x of [ig, f]) { expect((await conn(x.s, x.connId)).refresh_token_ref).toBeNull(); expect(await refreshConnection(h.base(), x.s, x.connId)).toMatchObject({ status: 'refreshed', tokenVersion: 2 }); }
    expect(h.secrets.read((await acct(f.s, f.a.id)).token_ref)).toMatch(/^EAAPAGE/);          // the Page token is untouched by a user-token refresh
    reset();
  });
  it('crash between provider rotation and DB commit: the next attempt ADOPTS the orphan Keychain refs instead of calling the provider with a dead token', async () => {
    reset(); const { s, a, connId } = await connect('tiktok'); const c = await conn(s, connId);
    // simulate the dead process: provider rotated, Keychain written (versioned), DB never updated
    const rot = await h.fake.transport().request({ method: 'POST', url: 'https://open.tiktokapis.com/v2/oauth/token/', form: { client_key: 'tt-client-key-1', client_secret: 'tiktok-client-secret-DO-NOT-LEAK-0004', grant_type: 'refresh_token', refresh_token: h.secrets.read(c.refresh_token_ref) } });
    const j = rot.json as { access_token: string; refresh_token: string };
    h.secrets.put(`oauth/${connId}/access-2`, j.access_token); h.secrets.put(`oauth/${connId}/refresh-2`, j.refresh_token);
    const before = h.fake.counts.refresh; h.setOffset(7_000_000);
    expect(await refreshConnection(h.base(), s, connId)).toMatchObject({ status: 'refreshed', tokenVersion: 2 });
    expect(h.fake.counts.refresh).toBe(before);                                              // no provider call
    expect(h.secrets.read((await conn(s, connId)).refresh_token_ref)).toBe(j.refresh_token);
    expect((await acct(s, a.id)).token_ref).toMatch(/access-2$/);
    // adopted tokens carry no known expiry → refreshed again at the next sweep with the NEWEST refresh token
    expect(await refreshConnection(h.base(), s, connId)).toMatchObject({ status: 'refreshed', tokenVersion: 3 }); reset();
  });
  it('transient provider failure → retry (connection stays active, error recorded without secrets), then succeeds; the due-sweep finds only expiring connections', async () => {
    reset(); const { s, connId } = await connect('youtube'); h.setOffset(3_500_000); h.fake.faults.refreshTransient = 1;
    expect(await refreshConnection(h.base(), s, connId)).toMatchObject({ status: 'retry', klass: 'transient' });
    const c = await conn(s, connId); expect(c.status).toBe('active'); expect(c.last_error).toMatch(/transient/);
    expect(await dueConnections(h.base(), { tenantId: s.tenantId }, 600_000)).toEqual([{ id: connId, brandId: s.brandId }]);
    expect(await refreshConnection(h.base(), s, connId)).toMatchObject({ status: 'refreshed' });
    expect(await dueConnections(h.base(), { tenantId: s.tenantId }, 600_000)).toEqual([]); reset();
  });
});

describe('lost authority', () => {
  it.each([
    ['expired/revoked refresh token (invalid_grant)', { error: 'invalid_grant', desc: 'Token has been expired or revoked.' }, 'RECONNECT', 'reconnect_required'],
    ['explicitly revoked grant', { error: 'invalid_grant', desc: 'Token has been revoked.' }, 'REVOKED', 'revoked'],
  ])('%s → account %s, connection %s, permission epoch bumped, token access refused', async (_n, fault, acctState, connState) => {
    reset(); const { s, a, connId } = await connect('youtube'); const epoch = a.permission_epoch;
    h.fake.faults.refreshError = fault; h.setOffset(3_500_000);
    expect(await refreshConnection(h.base(), s, connId)).toMatchObject({ status: 'lost', to: acctState });
    expect(await acct(s, a.id)).toMatchObject({ status: acctState, permission_epoch: epoch + 1 });          // every signed approval for this epoch is dead
    const c = await conn(s, connId); expect(c.status).toBe(connState); expect(c.reason ?? c.last_error).toBeTruthy();
    await expect(tokenForAccount(h.base(), s, a.id)).rejects.toBeInstanceOf(TokenUnavailableError);
    expect(await refreshConnection(h.base(), s, connId)).toMatchObject({ status: 'skipped' });              // no hammering a dead grant
    reset();
  });
  it('Meta: error 190 subcode 463 (expired) → RECONNECT; subcode 458 (user removed the app) → REVOKED', async () => {
    reset(); const x = await connect('instagram'); h.setOffset(5_183_500_000); h.fake.faults.refreshError = { error: 'expired', desc: 'Session has expired' };
    expect(await refreshConnection(h.base(), x.s, x.connId)).toMatchObject({ status: 'lost', to: 'RECONNECT' });
    reset(); const y = await connect('facebook'); h.setOffset(5_183_500_000); h.fake.faults.refreshError = { error: 'revoked', desc: 'The user has not authorized application' };
    expect(await refreshConnection(h.base(), y.s, y.connId)).toMatchObject({ status: 'lost', to: 'REVOKED' }); expect((await acct(y.s, y.a.id)).status).toBe('REVOKED'); reset();
  });
  it('reauthorization after RECONNECT/REVOKED restores OAUTH_CONNECTED through a fresh Guardian-attested readback, with the same subject only', async () => {
    reset(); const { s, a, connId } = await connect('youtube'); h.fake.faults.refreshError = { error: 'invalid_grant', desc: 'Token has been revoked.' }; h.setOffset(3_500_000);
    await refreshConnection(h.base(), s, connId); reset(); expect((await acct(s, a.id)).status).toBe('REVOKED'); const epoch = (await acct(s, a.id)).permission_epoch;
    const st = await startAuthorization(h.deps, s, { platform: 'youtube', capabilities: ['publish'], accountId: a.id, actor: 't' });
    expect((await h.browse(st.url)).text).toContain('reconnected');
    const after = await acct(s, a.id); expect(after.status).toBe('OAUTH_CONNECTED'); expect(after.permission_epoch).toBeGreaterThanOrEqual(epoch);   // epoch never goes back
    const c = await conn(s, connId); expect(c).toMatchObject({ status: 'active', token_version: 2 });
    expect(await tokenForAccount(h.base(), s, a.id)).toBe(h.secrets.read(c.access_token_ref));
    expect(after.token_ref).toBe(c.access_token_ref);
  });
  it('local + provider revocation: provider revoke is called and the grant is dead at the provider; a failing provider still revokes locally; accounts → REVOKED', async () => {
    reset(); const { s, a, connId } = await connect('youtube'); const tok = h.secrets.read((await conn(s, connId)).access_token_ref); const n = h.fake.counts.revoke;
    expect(await revokeConnection(h.base(), s, connId, 'tester')).toEqual({ remote: true, status: 'revoked' });
    expect(h.fake.counts.revoke).toBe(n + 1); expect(h.fake.access.get(tok)!.revoked).toBe(true); expect((await acct(s, a.id)).status).toBe('REVOKED');
    const x = await connect('tiktok'); h.fake.faults.revokeFails = true; const r = await revokeConnection(h.base(), x.s, x.connId, 'tester');
    expect(r).toEqual({ remote: false, status: 'revoked' }); expect((await acct(x.s, x.a.id)).status).toBe('REVOKED'); expect((await conn(x.s, x.connId)).status).toBe('revoked');
    const audit = (await withScope(h.pool, x.s, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='oauth.revoke'`))).rows; expect(audit).toHaveLength(1); reset();
  });
});

describe('isolation', () => {
  it('another brand (even in the same tenant) cannot refresh, read or revoke a connection; its account cannot obtain the token', async () => {
    reset(); const { s, a, connId } = await connect('youtube'); const sib = await h.siblingBrand(s, 'rf-sib'); brands.push(sib);
    h.setOffset(3_500_000);
    expect(await refreshConnection(h.base(), sib, connId)).toEqual({ status: 'not_found' });
    expect(await revokeConnection(h.base(), sib, connId, 'x')).toEqual({ remote: false, status: 'not_found' });
    await expect(tokenForAccount(h.base(), sib, a.id)).rejects.toBeInstanceOf(TokenUnavailableError);
    expect((await conn(s, connId)).status).toBe('active'); reset();
  });
});

describe('secret hygiene (whole file)', () => {
  it('no provider-issued token, client secret or verifier in logs, HTTP bodies, DB rows or audit; DB holds only keychain refs; superseded versions stay in the store (no deletes)', async () => {
    reset(); const r = await h.scan(brands); expect(r.hits).toEqual([]); expect(r.needles).toBeGreaterThan(30);
    const refs = (await Promise.all(brands.map(b => withScope(h.pool, b, c => c.query(`SELECT access_token_ref, refresh_token_ref FROM oge.oauth_connections`))))).flatMap(x => x.rows).flatMap(r => [r.access_token_ref, r.refresh_token_ref]).filter(Boolean);
    for (const ref of refs) expect(h.secrets.has(ref)).toBe(true);
    expect(h.secrets.refs().some(x => /access-1/.test(x)) && h.secrets.refs().some(x => /access-2/.test(x))).toBe(true);
  });
});
