/** Token import: debug_token gates, import-slot allowlist, long-lived exchange, and the no-leak oracle (every value the run could print is scanned for the tokens). */
import { describe, expect, it } from 'vitest';
import { ImportError, SLOT, assertUsable, importMetaToken, type DebugInfo } from '../../engines/account-manager/token-import.js';
import { MemorySecretStore } from '../../integrations/oauth/secret-store.js';
import { PROVIDERS } from '../../integrations/oauth/providers.js';
import type { OAuthDeps } from '../../engines/account-manager/oauth-service.js';
import type { OAuthRequest, OAuthResponse } from '../../integrations/oauth/types.js';

const APP = { clientId: '1234567890123456', clientSecret: 'app-secret-0123456789abcdef' };
const SHORT = 'EAAShortLivedUserToken0123456789abcdefSHORT', LONG = 'EAALongLivedUserToken0123456789abcdefghijLONG', PAGE = 'EAAPageToken0123456789abcdefghijklmnopPAGE';
const REQ = PROVIDERS.meta_facebook.scopesFor(['publish'], 'facebook').scopes;
const ALL = [...new Set([...REQ, ...PROVIDERS.meta_facebook.scopesFor(['publish'], 'instagram').scopes])];
const NOW = new Date('2026-12-03T12:00:00Z'); const nowS = NOW.getTime() / 1000;

type Dbg = Partial<{ app_id: string; type: string; user_id: string; is_valid: boolean; expires_at: number; scopes: string[] }>;
function world(o: { short?: Dbg; long?: Dbg; secretsHave?: boolean } = {}) {
  const calls: OAuthRequest[] = [];
  const dbg = (x: Dbg, d: Dbg): OAuthResponse => ({ status: 200, headers: {}, json: { data: { app_id: APP.clientId, type: 'USER', user_id: '777', is_valid: true, expires_at: nowS + 3600, scopes: ALL, ...d, ...x } } });
  const http = { async request(r: OAuthRequest): Promise<OAuthResponse> {
    calls.push(r); const u = new URL(r.url);
    if (u.pathname.endsWith('/debug_token')) { const t = u.searchParams.get('input_token'); return t === SHORT ? dbg(o.short ?? {}, {}) : dbg(o.long ?? {}, { expires_at: nowS + 5_000_000 }); }
    if (u.pathname.endsWith('/oauth/access_token')) return { status: 200, headers: {}, json: { access_token: LONG, expires_in: 5_000_000 } };
    if (u.pathname.endsWith('/me/accounts')) return { status: 200, headers: {}, json: { data: [{ id: '61597116752933', name: 'Scalpriva', access_token: PAGE, instagram_business_account: { id: '17841400000000001', username: 'scalpriva' } }] } };
    if (u.pathname.endsWith('/me/permissions')) return { status: 200, headers: {}, json: { data: ALL.map(p => ({ permission: p, status: 'granted' })) } };
    if (u.pathname.endsWith('/me')) return { status: 200, headers: {}, json: { id: '777' } };
    return { status: 404, headers: {}, json: { error: { code: 100, type: 'GraphMethodException', message: 'x', fbtrace_id: 'f' } } };
  } };
  const secrets = new MemorySecretStore(); if (o.secretsHave !== false) secrets.put('oauth/import/meta-1203', SHORT);
  const pool = new Proxy({}, { get: () => { throw new Error('DB must not be touched'); } }) as never;
  const d = { pool, http, secrets, apps: () => APP, providers: PROVIDERS, now: () => NOW } as unknown as OAuthDeps;
  return { d, calls, secrets };
}
const scope = { tenantId: '11111111-1111-1111-1111-111111111111', brandId: '22222222-2222-2222-2222-222222222222' };
const run = (d: OAuthDeps, o: Partial<Parameters<typeof importMetaToken>[2]> = {}) => importMetaToken(d, scope, { platform: 'facebook', slot: 'oauth/import/meta-1203', actor: 'suat', apply: false, now: NOW, ...o });
const failure = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as ImportError; } throw new Error('expected a refusal'); };

describe('assertUsable', () => {
  const ok: DebugInfo = { appId: APP.clientId, type: 'USER', userId: '1', valid: true, expiresAt: nowS + 3600, scopes: REQ };
  it('passes a valid USER token of our app that covers the publish scopes (also a non-expiring one)', () => { expect(() => assertUsable(ok, APP, REQ, nowS)).not.toThrow(); expect(() => assertUsable({ ...ok, expiresAt: null }, APP, REQ, nowS)).not.toThrow(); });
  it.each([
    ['token_invalid', { valid: false }], ['token_wrong_app', { appId: '999' }], ['token_not_user', { type: 'PAGE' }], ['token_no_user', { userId: '' }],
    ['token_expiring', { expiresAt: nowS + 30 }], ['scopes_missing', { scopes: ['pages_show_list'] }],
  ] as Array<[string, Partial<DebugInfo>]>)('refuses %s', (c, patch) => { expect(() => assertUsable({ ...ok, ...patch }, APP, REQ, nowS)).toThrow(c); });
});

describe('importMetaToken', () => {
  it('only import slots are ever read (no way to point it at a signing key or DB password)', async () => {
    expect(SLOT.test('oauth/import/meta-1203')).toBe(true);
    for (const s of ['guardian/decision-signer', 'pg/oge_owner', 'oauth/meta_facebook/client-secret', 'oauth/import/', 'oauth/import/../x', 'oauth/import/a b']) expect(SLOT.test(s)).toBe(false);
    const w = world(); expect((await failure(run(w.d, { slot: 'guardian/decision-signer' }))).code).toBe('bad_slot'); expect(w.calls).toHaveLength(0);
  });
  it('empty slot → slot_empty with the exact command to paste the token (hidden prompt)', async () => {
    const e = await failure(run(world({ secretsHave: false }).d)); expect(e.code).toBe('slot_empty'); expect(e.message).toContain('security add-generic-password -s oge -a oauth/import/meta-1203 -w');
  });
  it('dry-run: validates with debug_token, lists the Page, stores and exchanges NOTHING, never touches the DB', async () => {
    const w = world(); const r = await run(w.d);
    expect(r).toMatchObject({ mode: 'dry-run', token: { appIdMatches: true, type: 'USER', userId: '777' }, candidates: [{ platform: 'facebook', subjectId: '61597116752933', name: 'Scalpriva' }] });
    expect(w.calls.some(c => c.url.includes('/oauth/access_token'))).toBe(false); expect(w.secrets.refs()).toEqual(['keychain:oge/oauth/import/meta-1203']);
    const dbg = w.calls.find(c => c.url.includes('/debug_token'))!; expect(dbg.headers?.authorization).toBe(`Bearer ${APP.clientId}|${APP.clientSecret}`); expect(dbg.url).not.toContain(APP.clientSecret);
  });
  it('dry-run for instagram lists the Instagram business account behind the Page', async () => {
    expect((await run(world().d, { platform: 'instagram' })).candidates).toEqual([{ platform: 'instagram', subjectId: '17841400000000001', handle: 'scalpriva', name: 'scalpriva' }]);
  });
  it.each([['token_wrong_app', { app_id: 'other' }], ['token_not_user', { type: 'PAGE' }], ['token_invalid', { is_valid: false }], ['scopes_missing', { scopes: [] as string[] }]] as Array<[string, Dbg]>)('refuses a pasted token that fails debug_token: %s', async (c, patch) => {
    expect((await failure(run(world({ short: patch }).d))).code).toBe(c);
  });
  it('apply: exchange, then the long-lived token must belong to the same user (checked before any DB write)', async () => {
    const e = await failure(run(world({ long: { user_id: '888' } }).d, { apply: true })); expect(e.code).toBe('exchange_user_mismatch');
  });
  it('apply: a long-lived token for another app is refused before any DB write', async () => {
    expect((await failure(run(world({ long: { app_id: 'other' } }).d, { apply: true }))).code).toBe('token_wrong_app');
  });
  it('never prints or stores a token anywhere it should not: results, errors and the secret store are scanned', async () => {
    const outputs: string[] = [];
    const w = world(); outputs.push(JSON.stringify(await run(w.d)));
    for (const o of [{ short: { app_id: 'other' } }, { short: { is_valid: false } }, { long: { user_id: '888' } }]) {
      const ww = world(o); const e = await failure(run(ww.d, { apply: !!('long' in o) })); outputs.push(e.message, String(e.stack ?? '').split('\n')[0]!);
      expect(ww.secrets.values().filter(v => v !== SHORT)).toEqual([]);          // nothing new was stored by a refused run
    }
    for (const o of outputs) for (const t of [SHORT, LONG, PAGE, APP.clientSecret]) expect(o).not.toContain(t);
  });
});
