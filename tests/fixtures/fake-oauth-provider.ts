/**
 * Fake OAuth + provider API server over REAL HTTP on loopback for Meta (Facebook Login for Business + Instagram Login), Google/YouTube and TikTok.
 * Contract basis: provider-contracts-2026-11-28 §1.2, §2.1, §3.1 and community-accounts-apis-2026-11-29 §7. Models: authorize (302 with code+state,
 * PKCE challenge check, scope grant reduction, deny), token exchange (single-use codes, redirect_uri exact match, PKCE verifier), refresh
 * (TikTok rotation with reuse → invalid_grant, Google non-rotating, Meta/IG access-token refresh), revoke, discovery (/me/accounts, IG, channels, user info),
 * granted-permission readback, profile endpoints. Faults: revoked/expired refresh, delay (race), transient errors.
 * `transport()` maps https://<host>/<path> → http://127.0.0.1:<port>/<host>/<path>. Test-only; never presented as a real provider.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import type { OAuthHttp, OAuthRequest, OAuthResponse } from '../../integrations/oauth/types.js';

export const CLIENTS = { meta_facebook: { id: '1111111111', secret: 'fb-client-secret-DO-NOT-LEAK-0001' }, meta_instagram: { id: '2222222222', secret: 'ig-client-secret-DO-NOT-LEAK-0002' },
  google: { id: 'google-client.apps.test', secret: 'google-client-secret-DO-NOT-LEAK-0003' }, tiktok: { id: 'tt-client-key-1', secret: 'tiktok-client-secret-DO-NOT-LEAK-0004' },
  tiktok_business: { id: 'ttb-app-id-1', secret: 'ttb-client-secret-DO-NOT-LEAK-0005' } };
export type Prov = keyof typeof CLIENTS;
const HOST_PROV: Record<string, Prov> = { 'www.facebook.com': 'meta_facebook', 'graph.facebook.com': 'meta_facebook', 'www.instagram.com': 'meta_instagram', 'api.instagram.com': 'meta_instagram', 'graph.instagram.com': 'meta_instagram',
  'accounts.google.com': 'google', 'oauth2.googleapis.com': 'google', 'www.googleapis.com': 'google', 'www.tiktok.com': 'tiktok', 'open.tiktokapis.com': 'tiktok', 'business-api.tiktok.com': 'tiktok_business' };
export interface FakePage { id: string; name: string; username: string; business?: string; token: string; ig?: { id: string; username: string } }
export interface FakeUser { id: string; pages: FakePage[]; channels: { id: string; title: string; handle: string }[]; igUsername: string; tiktokUsername: string }
interface Code { prov: Prov; user: FakeUser; scopes: string[]; redirect: string; challenge?: string; used: boolean }
interface Tok { prov: Prov; user: FakeUser; scopes: string[]; revoked: boolean; kind: 'access' | 'page' }
interface Ref { prov: Prov; user: FakeUser; scopes: string[]; used: boolean; revoked: boolean }
export interface Rec { method: string; host: string; path: string; query: Record<string, string> }
const rnd = (p: string) => `${p}${crypto.randomBytes(18).toString('base64url')}`;

export async function startFakeOAuth() {
  const codes = new Map<string, Code>(); const access = new Map<string, Tok>(); const refresh = new Map<string, Ref>();
  const log: Rec[] = []; const counts = { exchange: 0, refresh: 0, revoke: 0, create: 0 };
  const faults: { refreshError?: { error: string; desc: string; status?: number }; refreshDelayMs?: number; refreshTransient?: number; grantOnly?: string[]; revokeFails?: boolean; expiresIn?: number; profileApplyIgnored?: boolean; pageCreateTimeout?: boolean; refreshScope?: string[] } = {};
  const issued: string[] = [];                          // every secret the provider ever handed out (leak scans)
  const users: Record<Prov, FakeUser> = {} as never;
  const mkUser = (n: string): FakeUser => ({ id: `u${n}`, igUsername: `brand_ig_${n}`, tiktokUsername: `brand_tt_${n}`,
    pages: [{ id: `10485760012${n}`, name: `Brand Page ${n}`, username: `brandpage${n}`, business: `98765432101${n}`, token: rnd('EAAPAGE'), ig: { id: `1784140000${n}001`, username: `brand_ig_${n}` } }],
    channels: [{ id: `UCchannel${n}abcdefghijklmn`.slice(0, 24), title: `Brand Channel ${n}`, handle: `@brandchannel${n}` }] });
  for (const p of Object.keys(CLIENTS) as Prov[]) users[p] = mkUser('1');
  const pageProfile = new Map<string, Record<string, string>>(); const ytProfile = new Map<string, any>();
  const issue = (v: string) => { issued.push(v); return v; };

  const srv = http.createServer((req, res) => {
    const body: Buffer[] = []; req.on('data', d => body.push(d));
    req.on('end', async () => {
      const u = new URL(req.url ?? '/', 'http://x'); const seg = u.pathname.split('/'); const host = seg[1] ?? ''; const path = '/' + seg.slice(2).join('/');
      const q = Object.fromEntries(u.searchParams); let prov = HOST_PROV[host]; if (host === 'www.tiktok.com' && q.client_key === CLIENTS.tiktok_business.id) prov = 'tiktok_business'; const raw = Buffer.concat(body).toString();   // same consent host, told apart by the app id const raw = Buffer.concat(body).toString();
      let form: Record<string, string> = {}; let json: any = null;
      if ((req.headers['content-type'] ?? '').includes('x-www-form-urlencoded')) form = Object.fromEntries(new URLSearchParams(raw)); else if (raw) { try { json = JSON.parse(raw); } catch { /* */ } }
      log.push({ method: req.method ?? '', host, path, query: Object.fromEntries(Object.entries(q).map(([k, v]) => [k, /token|secret|code/.test(k) ? '<hidden>' : v])) });
      const send = (status: number, b: unknown, h: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
      const oerr = (status: number, error: string, desc = '') => send(status, prov === 'tiktok' ? { error, error_description: desc, log_id: 'log1' } : { error, error_description: desc });
      const gerr = (status: number, code: number, message: string, sub?: number) => send(status, { error: { message, type: 'OAuthException', code, ...(sub && { error_subcode: sub }), fbtrace_id: 'tr' } });
      const bearer = (): Tok | undefined => {
        const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? '')); if (!m) return undefined;
        const t = access.get(m[1]!); if (t) return t;
        for (const [p, u] of Object.entries(users)) if (p === 'meta_facebook' && u.pages.some(pg => pg.token === m[1])) return { prov: 'meta_facebook', user: u, scopes: [], revoked: [...access.values()].some(v => v.user === u && v.prov === 'meta_facebook' && v.revoked), kind: 'page' };
        return undefined;
      };
      const authed = (): Tok | null => {
        const t = bearer();
        if (!t || t.revoked || t.prov !== prov) {
          if (prov === 'meta_facebook' || prov === 'meta_instagram') gerr(401, 190, 'Error validating access token', t?.revoked ? 458 : 463);
          else if (prov === 'tiktok') send(401, { data: {}, error: { code: 'access_token_invalid', message: 'bad token', log_id: 'l' } });
          else send(401, { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } });
          return null;
        } return t;
      };
      const client = (id: string | undefined, secret: string | undefined) => !!prov && id === CLIENTS[prov].id && secret === CLIENTS[prov].secret;
      const mintAccess = (user: FakeUser, scopes: string[], withRefresh: boolean) => {
        const a = issue(rnd(prov === 'google' ? 'ya29.FAKE-' : prov === 'tiktok' ? 'act.FAKE-' : prov === 'tiktok_business' ? 'ttbact.FAKE-' : prov === 'meta_instagram' ? 'IGAAFAKE' : 'EAAFAKE')); access.set(a, { prov: prov!, user, scopes, revoked: false, kind: 'access' });
        let r: string | undefined; if (withRefresh) { r = issue(rnd(prov === 'google' ? '1//FAKE-refresh-' : 'rft.FAKE-')); refresh.set(r, { prov: prov!, user, scopes, used: false, revoked: false }); }
        return { a, r };
      };
      try {
        // ---------------------------------------------------- authorize (the "browser" hits this; answers 302 to redirect_uri)
        if (/(\/dialog\/oauth|\/oauth\/authorize|\/o\/oauth2\/v2\/auth|\/v2\/auth\/authorize\/?)$/.test(path) && req.method === 'GET') {
          const cid = q.client_id ?? q.client_key;
          if (!prov || cid !== CLIENTS[prov].id) return send(400, { error: 'invalid_client' });
          if (!q.state || !q.redirect_uri || q.response_type !== 'code') return send(400, { error: 'invalid_request' });
          const want = (q.scope ?? '').split(/[ ,]+/).filter(Boolean);
          if (q.code_challenge && q.code_challenge_method !== 'S256') return send(400, { error: 'invalid_request', error_description: 'bad challenge method' });
          if (prov === 'google' && (!q.code_challenge || q.access_type !== 'offline')) return send(400, { error: 'invalid_request', error_description: 'expected PKCE + offline' });
          const code = rnd('CODE'); issued.push(code);
          codes.set(code, { prov, user: users[prov], scopes: faults.grantOnly ?? want, redirect: q.redirect_uri, ...(q.code_challenge && { challenge: q.code_challenge }), used: false });
          const back = new URL(q.redirect_uri); back.searchParams.set(prov === 'tiktok_business' ? 'auth_code' : 'code', code); back.searchParams.set('state', q.state);
          return send(302, {}, { location: back.toString() });
        }
        // ---------------------------------------------------- TikTok API for Business (JSON bodies, {code,message,data} envelope, Access-Token header)
        if (prov === 'tiktok_business') {
          const ok = (data: unknown) => send(200, { code: 0, message: 'OK', request_id: 'r1', data });
          const bad = (code: number, message: string) => send(200, { code, message, request_id: 'r1', data: {} });
          const j = json ?? {}; const P = '/open_api/v1.3';
          const tokenOut = (m: { a: string; r?: string }, user: FakeUser, scopes: string[]) => ({ access_token: m.a, ...(m.r && { refresh_token: m.r }), expires_in: faults.expiresIn ?? 86_400, refresh_token_expires_in: 31_536_000, open_id: `ttb-open-${user.id}`, scope: scopes.join(',') });
          if (req.method === 'POST' && path === `${P}/tt_user/oauth2/token/`) {
            counts.exchange++; if (j.client_id !== CLIENTS.tiktok_business.id || j.client_secret !== CLIENTS.tiktok_business.secret) return bad(40001, 'invalid client_id or secret');
            const c = codes.get(j.auth_code ?? ''); if (!c || c.used || c.prov !== prov) return bad(40102, 'invalid auth_code');
            if (j.grant_type !== 'authorization_code' || c.redirect !== j.redirect_uri) return bad(40002, 'invalid redirect_uri');
            c.used = true; const m = mintAccess(c.user, c.scopes, true); return ok(tokenOut(m, c.user, c.scopes));
          }
          if (req.method === 'POST' && path === `${P}/tt_user/oauth2/refresh_token/`) {
            counts.refresh++; if (faults.refreshDelayMs) await new Promise(r => setTimeout(r, faults.refreshDelayMs));
            if (faults.refreshTransient) { faults.refreshTransient--; return send(503, { code: 50000, message: 'system error' }); }
            if (faults.refreshError) return bad(40104, faults.refreshError.desc);
            if (j.client_id !== CLIENTS.tiktok_business.id || j.client_secret !== CLIENTS.tiktok_business.secret) return bad(40001, 'invalid client_id or secret');
            const rf = refresh.get(j.refresh_token ?? ''); if (!rf || rf.revoked || rf.prov !== prov) return bad(40104, 'refresh_token is invalid or expired');
            const m = mintAccess(rf.user, rf.scopes, false); return ok(tokenOut(m, rf.user, rf.scopes));   // modelled as NON-rotating (UNVERIFIED either way)
          }
          if (req.method === 'POST' && path === `${P}/tt_user/oauth2/revoke/`) {
            counts.revoke++; if (faults.revokeFails) return send(503, { code: 50000, message: 'system error' });
            const a = access.get(j.access_token ?? ''); if (a) { for (const v of access.values()) if (v.user === a.user && v.prov === a.prov) v.revoked = true; for (const rr of refresh.values()) if (rr.user === a.user && rr.prov === a.prov) rr.revoked = true; }
            return ok({});
          }
          if (req.method === 'POST' && path === `${P}/tt_user/token_info/get/`) { const t = access.get(j.access_token ?? ''); if (!t || t.revoked) return bad(40105, 'access_token is invalid'); return ok({ scope: t.scopes.join(','), open_id: `ttb-open-${t.user.id}` }); }
          if (req.method === 'GET' && path === `${P}/business/get/`) {
            const t = access.get(String(req.headers['access-token'] ?? '')); if (!t || t.revoked) return bad(40105, 'access_token is invalid');
            if (q.business_id !== `ttb-open-${t.user.id}`) return bad(40100, 'no permission for this business_id');
            return ok({ username: t.user.tiktokUsername, display_name: 'Brand TT Business' });
          }
          return send(404, { code: 40400, message: `fake: no route ${req.method} ${host}${path}` });
        }
        // ---------------------------------------------------- token endpoints
        const isTok = (prov === 'google' && path === '/token') || (prov === 'tiktok' && path === '/v2/oauth/token/') || (prov === 'meta_facebook' && /\/oauth\/access_token$/.test(path)) || (prov === 'meta_instagram' && host === 'api.instagram.com' && path === '/oauth/access_token');
        if (isTok && req.method === 'POST') {
          const f = form; const gt = f.grant_type ?? (f.code ? 'authorization_code' : undefined);
          if (!client(f.client_id ?? f.client_key, f.client_secret)) return oerr(401, 'invalid_client', 'bad client');
          if (prov === 'meta_facebook' && gt === 'fb_exchange_token') {
            counts.refresh++; if (faults.refreshDelayMs) await new Promise(r => setTimeout(r, faults.refreshDelayMs));
            if (faults.refreshError) return gerr(faults.refreshError.status ?? 400, 190, faults.refreshError.desc, faults.refreshError.error === 'revoked' ? 458 : 463);
            const t = access.get(f.fb_exchange_token ?? ''); if (!t || t.revoked) return gerr(400, 190, 'Invalid OAuth access token.', 463);
            const m = mintAccess(t.user, t.scopes, false); return send(200, { access_token: m.a, token_type: 'bearer', expires_in: faults.expiresIn ?? 5_184_000 });
          }
          if (gt === 'authorization_code') {
            counts.exchange++; const c = codes.get(f.code ?? '');
            if (!c || c.used || c.prov !== prov) return oerr(400, 'invalid_grant', 'Bad or reused code');
            if (c.redirect !== f.redirect_uri) return oerr(400, 'invalid_grant', 'redirect_uri mismatch');
            if (c.challenge) { const v = f.code_verifier ?? ''; if (crypto.createHash('sha256').update(v).digest('base64url') !== c.challenge) return oerr(400, 'invalid_grant', 'PKCE verification failed'); }
            c.used = true; const m = mintAccess(c.user, c.scopes, prov === 'google' || prov === 'tiktok');
            if (prov === 'google') return send(200, { access_token: m.a, expires_in: faults.expiresIn ?? 3599, refresh_token: m.r, scope: c.scopes.join(' '), token_type: 'Bearer' });
            if (prov === 'tiktok') return send(200, { access_token: m.a, expires_in: faults.expiresIn ?? 7200, refresh_token: m.r, refresh_expires_in: 15_552_000, open_id: `tt-open-${c.user.id}`, scope: c.scopes.join(','), token_type: 'Bearer' });
            if (prov === 'meta_instagram') return send(200, { data: [{ access_token: m.a, user_id: c.user.id, permissions: c.scopes.join(',') }] });
            return send(200, { access_token: m.a, token_type: 'bearer', expires_in: 3600 });         // Facebook short-lived
          }
          if (gt === 'refresh_token') {
            counts.refresh++; if (faults.refreshDelayMs) await new Promise(r => setTimeout(r, faults.refreshDelayMs));
            if (faults.refreshTransient) { faults.refreshTransient--; return send(503, { error: 'temporarily_unavailable' }); }
            if (faults.refreshError) return oerr(faults.refreshError.status ?? 400, faults.refreshError.error, faults.refreshError.desc);
            const r = refresh.get(f.refresh_token ?? '');
            if (!r || r.revoked || r.prov !== prov) return oerr(400, 'invalid_grant', 'Token has been expired or revoked.');
            if (prov === 'tiktok') {
              if (r.used) return oerr(400, 'invalid_grant', 'refresh token already used (rotated)');
              r.used = true; const m = mintAccess(r.user, r.scopes, true);
              return send(200, { access_token: m.a, expires_in: faults.expiresIn ?? 7200, refresh_token: m.r, refresh_expires_in: 15_552_000, open_id: `tt-open-${r.user.id}`, scope: r.scopes.join(','), token_type: 'Bearer' });
            }
            const m = mintAccess(r.user, r.scopes, false); return send(200, { access_token: m.a, expires_in: faults.expiresIn ?? 3599, scope: (faults.refreshScope ?? r.scopes).join(' '), token_type: 'Bearer' });
          }
          return oerr(400, 'unsupported_grant_type');
        }
        if (prov === 'meta_instagram' && host === 'graph.instagram.com' && path === '/access_token') {
          if (q.grant_type !== 'ig_exchange_token' || q.client_secret !== CLIENTS.meta_instagram.secret) return gerr(400, 100, 'bad exchange');
          const t = access.get(q.access_token ?? ''); if (!t) return gerr(400, 190, 'bad token', 463);
          const m = mintAccess(t.user, t.scopes, false); return send(200, { access_token: m.a, token_type: 'bearer', expires_in: faults.expiresIn ?? 5_183_944 });
        }
        if (prov === 'meta_instagram' && path === '/refresh_access_token') {
          counts.refresh++; if (faults.refreshDelayMs) await new Promise(r => setTimeout(r, faults.refreshDelayMs));
          if (faults.refreshError) return gerr(faults.refreshError.status ?? 400, 190, faults.refreshError.desc, faults.refreshError.error === 'revoked' ? 458 : 463);
          const t = access.get(q.access_token ?? ''); if (!t || t.revoked) return gerr(400, 190, 'Cannot refresh', 463);
          const m = mintAccess(t.user, t.scopes, false); return send(200, { access_token: m.a, token_type: 'bearer', expires_in: faults.expiresIn ?? 5_183_944 });
        }
        // ---------------------------------------------------- revoke
        if ((prov === 'google' && path === '/revoke') || (prov === 'tiktok' && path === '/v2/oauth/revoke/') || (prov === 'meta_facebook' && req.method === 'DELETE' && /\/me\/permissions$/.test(path))) {
          counts.revoke++; if (faults.revokeFails) return send(503, { error: 'temporarily_unavailable' });
          const tk = prov === 'meta_facebook' ? /^Bearer (.+)$/.exec(String(req.headers.authorization))?.[1] : form.token;
          const a = access.get(tk ?? ''); if (a) { for (const [k, v] of access) if (v.user === a.user && v.prov === a.prov) v.revoked = true; for (const r of refresh.values()) if (r.user === a.user && r.prov === a.prov) r.revoked = true; }
          const r = refresh.get(tk ?? ''); if (r) { r.revoked = true; for (const v of access.values()) if (v.user === r.user && v.prov === r.prov) v.revoked = true; }
          return send(200, prov === 'meta_facebook' ? { success: true } : {});
        }
        // ---------------------------------------------------- API
        if (prov === 'meta_facebook' || prov === 'meta_instagram') {
          if (req.method === 'POST' && /\/\d+\/accounts$/.test(path) && /^Bearer EAAFAKE/.test(String(req.headers.authorization))) { counts.create++; if (faults.pageCreateTimeout) { req.socket.destroy(); return; } return send(200, { id: `55500${counts.create}` }); }   // allowlisted-app Page creation
          const t = authed(); if (!t) return;
          if (/\/me\/permissions$/.test(path)) return send(200, { data: t.scopes.map(p => ({ permission: p, status: 'granted' })) });
          if (/\/me\/accounts$/.test(path)) return send(200, { data: t.user.pages.map(p => ({ id: p.id, name: p.name, username: p.username, access_token: p.token, business: p.business ? { id: p.business } : undefined, instagram_business_account: p.ig })) });
          if (/\/me$/.test(path)) { return send(200, prov === 'meta_instagram' ? { user_id: t.user.id, username: t.user.igUsername, account_type: 'BUSINESS' } : { id: t.user.id }); }
          const igm = /\/(\d{6,})$/.exec(path); const igPage = igm && [...Object.values(users)].flatMap(x => x.pages).find(p => p.ig?.id === igm[1]);
          if (igPage && req.method === 'GET') { const bt0 = /^Bearer (.+)$/.exec(String(req.headers.authorization))?.[1] ?? ''; if (bt0 !== igPage.token && !(access.get(bt0) && !access.get(bt0)!.revoked)) return gerr(401, 190, 'bad token', 463); return send(200, { id: igPage.ig!.id, username: igPage.ig!.username }); }
          const pm = /\/(\d{6,})(\/picture)?$/.exec(path);
          if (pm) {
            const page = [...Object.values(users)].flatMap(x => x.pages).find(p => p.id === pm[1]); if (!page) return gerr(404, 803, 'not found');
            const pageTok = [page.token]; const bt = /^Bearer (.+)$/.exec(String(req.headers.authorization))?.[1] ?? '';
            if (!pageTok.includes(bt) && !(access.get(bt) && !access.get(bt)!.revoked)) return gerr(401, 190, 'bad page token', 463);
            const prof = pageProfile.get(page.id) ?? {};
            if (req.method === 'POST') { if (!faults.profileApplyIgnored && !pm[2]) { for (const k of ['about', 'website', 'description']) if (form[k] !== undefined) prof[k] = form[k]; pageProfile.set(page.id, prof); } return send(200, { success: true }); }
            return send(200, { id: page.id, username: page.username, ...(page.business && { business: { id: page.business } }), about: prof.about ?? '', website: prof.website ?? '' });
          }
        }
        if (prov === 'google' && path.startsWith('/youtube/v3/channels')) {
          const t = authed(); if (!t) return; const ch = t.user.channels[0]!; const cur = ytProfile.get(ch.id) ?? { channel: {}, image: {} };
          if (req.method === 'PUT') { if (!faults.profileApplyIgnored) ytProfile.set(ch.id, { channel: json?.brandingSettings?.channel ?? {}, image: json?.brandingSettings?.image ?? {} }); return send(200, { id: ch.id }); }
          return send(200, { items: [{ id: ch.id, snippet: { title: ch.title, customUrl: ch.handle }, brandingSettings: { channel: cur.channel, image: cur.image } }] });
        }
        if (prov === 'tiktok' && path === '/v2/user/info/') {
          const t = authed(); if (!t) return; return send(200, { data: { user: { open_id: `tt-open-${t.user.id}`, union_id: 'un1', display_name: 'Brand TT', username: t.user.tiktokUsername } }, error: { code: 'ok', message: '', log_id: 'l' } });
        }
        return send(404, { error: { code: 803, message: `fake: no route ${req.method} ${host}${path}` } });
      } catch (e) { send(500, { error: 'fake_server_error', error_description: String((e as Error).message) }); }
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const port = (srv.address() as { port: number }).port;
  const mapUrl = (url: string) => { const u = new URL(url); return `http://127.0.0.1:${port}/${u.host}${u.pathname}${u.search}`; };
  const transport = (): OAuthHttp => ({
    async request(r: OAuthRequest): Promise<OAuthResponse> {
      const headers: Record<string, string> = { ...(r.headers ?? {}) }; let body: string | undefined;
      if (r.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(r.form).toString(); } else if (r.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(r.json); }
      const res = await fetch(mapUrl(r.url), { method: r.method, headers, ...(body !== undefined && { body }), redirect: 'manual' });
      const t = await res.text(); let json: unknown = null; try { json = t ? JSON.parse(t) : null; } catch { json = { _non_json: true }; }
      return { status: res.status, json, headers: Object.fromEntries(res.headers.entries()) };
    },
  });
  /** The human's browser: opens the authorize URL at the provider (302) and returns the redirect target (callback URL with code+state). */
  const browserConsent = async (authorizeUrl: string): Promise<string> => { const res = await fetch(mapUrl(authorizeUrl), { redirect: 'manual' }); if (res.status !== 302) throw new Error(`authorize failed ${res.status}: ${await res.text()}`); return res.headers.get('location')!; };
  return { port, transport, browserConsent, mapUrl, log, counts, faults, users, issued, access, refresh, codes, pageProfile, ytProfile, mkUser, close: () => new Promise<void>(r => srv.close(() => r())) };
}
