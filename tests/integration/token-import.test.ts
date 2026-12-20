/**
 * Token import (blocker 4 fallback) against a real database and the fake Meta provider: the pasted USER token is exchanged, checked with
 * debug_token and bound through the OAuth callback path (Keychain refs, account row, Guardian attestation), audited, and never leaks.
 * NOT RUN in the authoring session (DB tests); run: npx vitest run tests/integration/token-import.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../infrastructure/database/db.js';
import { oauthHarness } from '../fixtures/fake-oauth-harness.js';
import { CLIENTS } from '../fixtures/fake-oauth-provider.js';
import { startAuthorization, type OAuthDeps } from '../../engines/account-manager/oauth-service.js';
import { importMetaToken } from '../../engines/account-manager/token-import.js';
import type { OAuthRequest, OAuthResponse } from '../../integrations/oauth/types.js';

type H = Awaited<ReturnType<typeof oauthHarness>>;
let h: H;
beforeAll(async () => { h = await oauthHarness(); });
afterAll(async () => { await h.close(); });

/** A user token the fake provider really issued (via a normal consent on a donor brand), re-presented as if pasted from the Graph API Explorer. */
async function pastedToken(): Promise<{ token: string; userId: string }> {
  const donor = await h.newBrand('ti-donor'); const st = await startAuthorization(h.deps, donor, { platform: 'facebook', capabilities: ['publish'], actor: 'test' }); await h.browse(st.url);
  const conn = (await withScope(h.pool, donor, c => c.query(`SELECT access_token_ref, provider_user_id FROM oge.oauth_connections`))).rows[0];
  return { token: h.secrets.read(conn.access_token_ref), userId: String(conn.provider_user_id) };
}
/** The fake has no debug_token: answer it here from what the fake knows (valid USER token of the OGE app), delegate everything else. */
const withDebug = (d: OAuthDeps, userId: string, scopes: string[], over: Record<string, unknown> = {}): OAuthDeps => ({ ...d, http: { async request(r: OAuthRequest): Promise<OAuthResponse> {
  if (new URL(r.url).pathname.endsWith('/debug_token')) return { status: 200, headers: {}, json: { data: { app_id: CLIENTS.meta_facebook.id, type: 'USER', user_id: userId, is_valid: true, expires_at: Math.floor(Date.now() / 1000) + 86_400, scopes, ...over } } };
  return d.http.request(r);
} } });

describe('token import', () => {
  it('apply: exchanges, binds the Page through the callback path, audits, and the pasted/long tokens appear nowhere they should not', async () => {
    const { token, userId } = await pastedToken(); const s = await h.newBrand('ti-apply'); h.secrets.put('oauth/import/it-1', token);
    const scopes = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
    const d = withDebug(h.deps, userId, scopes);
    const dry = await importMetaToken(d, s, { platform: 'facebook', slot: 'oauth/import/it-1', actor: 'suat', apply: false });
    expect(dry.mode).toBe('dry-run'); expect(dry.candidates).toHaveLength(1);
    expect((await withScope(h.pool, s, c => c.query(`SELECT count(*)::int AS n FROM oge.oauth_connections`))).rows[0].n).toBe(0);     // dry-run stored nothing
    const r = await importMetaToken(d, s, { platform: 'facebook', slot: 'oauth/import/it-1', actor: 'suat', apply: true });
    expect(r.bind).toMatchObject({ ok: true, code: 'connected' });
    const a = (await withScope(h.pool, s, c => c.query(`SELECT * FROM oge.account_registry`))).rows[0];
    expect(a).toMatchObject({ platform: 'facebook', status: 'OAUTH_CONNECTED' }); expect(a.ownership_verified_at).not.toBeNull(); expect(a.token_ref).toMatch(/^keychain:oge\/oauth\//);
    const audit = (await withScope(h.pool, s, c => c.query(`SELECT actor, detail FROM oge.audit_events WHERE action='oauth.token_import'`))).rows;
    expect(audit).toHaveLength(1); expect(audit[0].actor).toBe('suat'); expect(audit[0].detail).toMatchObject({ code: 'connected', slot: 'oauth/import/it-1', appIdChecked: true });
    const scan = await h.scan([s], [JSON.stringify(r)]); expect(scan.hits).toEqual([]);   // tokens: not in logs, rows or the printed result
  });
  it('a token for another app / of another type is refused before anything is stored', async () => {
    const { token, userId } = await pastedToken(); const s = await h.newBrand('ti-refuse'); h.secrets.put('oauth/import/it-2', token);
    await expect(importMetaToken(withDebug(h.deps, userId, ['pages_show_list'], { app_id: '42' }), s, { platform: 'facebook', slot: 'oauth/import/it-2', actor: 'suat', apply: true })).rejects.toThrow(/token_wrong_app/);
    await expect(importMetaToken(withDebug(h.deps, userId, ['pages_show_list'], { type: 'PAGE' }), s, { platform: 'facebook', slot: 'oauth/import/it-2', actor: 'suat', apply: true })).rejects.toThrow(/token_not_user|scopes_missing/);
    expect((await withScope(h.pool, s, c => c.query(`SELECT count(*)::int AS n FROM oge.account_registry`))).rows[0].n).toBe(0);
  });
});
