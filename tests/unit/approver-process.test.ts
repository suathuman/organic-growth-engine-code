/**
 * ADR-028 option (a): the loopback approver process. DB-free: a stub pool counts queries; nothing here touches PG, the keychain or the network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from '../../infrastructure/database/db.js';
import { assertLoopbackHost, isLoopbackHost, parseApproverConfig, startupBanner } from '../../apps/approver/config.js';
import { makeKeyLoader } from '../../apps/approver/key.js';
import { APPROVER_ROUTES, buildApproverServer } from '../../apps/approver/server.js';
import { CONSOLE_CSP, consoleCsp, isApproverOrigin } from '../../apps/api/console-routes.js';

const ORIGIN = 'http://127.0.0.1:55470';
const TENANT = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'A'.repeat(43);
const PREVIEW = '/v1/console/approve-all/preview', CONFIRM = '/v1/console/approve-all/confirm';
const JOB = '22222222-2222-4222-8222-222222222222';
const IDEM = 'idem-key-0000000001';

/** Stub pool: resolve_api_token answers with a tenant-wide release:approve token; every other query returns no rows. Counts everything. */
function stubPool(scopes = ['release:approve'], brandId: string | null = null) {
  const sqls: string[] = [];
  const run = async (sql: string) => {
    sqls.push(sql);
    if (/resolve_api_token/.test(sql)) return { rowCount: 1, rows: [{ token_id: 'tok-1', tenant_id: TENANT, brand_id: brandId, scopes }] };
    if (/INSERT INTO oge\.api_idempotency/.test(sql)) return { rowCount: 1, rows: [{ '?column?': 1 }] };
    return { rowCount: 0, rows: [] };
  };
  const pool = { query: run, connect: async () => ({ query: run, release: () => undefined }) } as unknown as Pool;
  return { pool, sqls };
}
const KEY = crypto.generateKeyPairSync('ed25519').privateKey;
const KEY_B64 = KEY.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
const KEY_PEM = KEY.export({ type: 'pkcs8', format: 'pem' }).toString();
function mk(over: { loadKey?: () => crypto.KeyObject; scopes?: string[]; brandId?: string | null } = {}) {
  const s = stubPool(over.scopes, over.brandId ?? null);
  const app = buildApproverServer(s.pool, { approver: { pool: s.pool, principal: 'policy-service', loadKey: over.loadKey ?? (() => KEY) }, consoleOrigin: ORIGIN });
  return { app, ...s };
}
const auth = { authorization: `Bearer ${TOKEN}` };
afterEach(() => vi.restoreAllMocks());

describe('host binding: loopback only', () => {
  it('accepts 127.x.x.x and ::1', () => { for (const h of ['127.0.0.1', '127.1.2.3', '::1']) expect(isLoopbackHost(h)).toBe(true); });
  it('refuses everything else: wildcard, empty, LAN, public, hostnames, malformed', () => {
    for (const h of ['0.0.0.0', '::', '', '192.168.1.5', '10.0.0.1', '8.8.8.8', 'localhost', 'example.com', '127.0.0.256', '127.0.0', '127.0.0.01', '1.127.0.0.1', '::ffff:127.0.0.1', ' 127.0.0.1'])
      expect(() => assertLoopbackHost(h), h).toThrow(/loopback/);
  });
  it('config: defaults are loopback + 55472; a non-loopback OGE_APPROVER_HOST makes startup throw; bad port/principal/origin throw', () => {
    const base = { OGE_APPROVER_PRINCIPAL: 'policy-service' };
    expect(parseApproverConfig(base)).toMatchObject({ host: '127.0.0.1', port: 55472, db: 'oge_dev', consoleOrigin: 'http://127.0.0.1:55470', keyRef: 'keychain:oge/guardian/release-approver/policy-service' });
    expect(parseApproverConfig({ ...base, OGE_APPROVER_PORT: '56001', OGE_API_PORT: '55999' })).toMatchObject({ port: 56001, consoleOrigin: 'http://127.0.0.1:55999' });
    expect(() => parseApproverConfig({ ...base, OGE_APPROVER_HOST: '0.0.0.0' })).toThrow(/loopback/);
    expect(() => parseApproverConfig({ ...base, OGE_APPROVER_HOST: '192.168.0.2' })).toThrow(/loopback/);
    for (const p of ['80', 'abc', '70000', '55470', '55471', '1.5']) expect(() => parseApproverConfig({ ...base, OGE_APPROVER_PORT: p }), p).toThrow();
    expect(() => parseApproverConfig({})).toThrow(/PRINCIPAL/);
    expect(() => parseApproverConfig({ OGE_APPROVER_PRINCIPAL: 'Bad Name' })).toThrow(/PRINCIPAL/);
    for (const o of ['http://localhost:55470', 'https://127.0.0.1:55470', 'http://127.0.0.1', 'http://127.0.0.1:55470/', 'http://evil.example:55470', '*']) expect(() => parseApproverConfig({ ...base, OGE_APPROVER_CONSOLE_ORIGIN: o }), o).toThrow(/ORIGIN/);
  });
  it('a request whose socket is not loopback gets 403, no DB', async () => {
    const { app, sqls } = mk();
    const r = await app.inject({ method: 'GET', url: PREVIEW, headers: auth, remoteAddress: '192.168.1.20' });
    expect(r.statusCode).toBe(403); expect(r.json()).toEqual({ error: 'loopback_only' }); expect(sqls).toHaveLength(0);
  });
  it('a foreign Host header (DNS rebinding) gets 403, no DB', async () => {
    const { app, sqls } = mk();
    const r = await app.inject({ method: 'GET', url: PREVIEW, headers: { ...auth, host: 'evil.example:55472' } });
    expect(r.statusCode).toBe(403); expect(sqls).toHaveLength(0);
  });
});

describe('route allowlist', () => {
  it('exposes exactly GET preview + POST confirm', () => { expect(APPROVER_ROUTES).toEqual({ [PREVIEW]: 'GET', [CONFIRM]: 'POST' }); });
  it('every other path/method is 404 BEFORE auth, with zero queries (even with a valid token)', async () => {
    const { app, sqls } = mk();
    const probes: [string, string][] = [
      ['GET', '/console'], ['GET', '/console/app.js'], ['GET', '/console/approve-all.js'], ['GET', '/'], ['GET', '/v1/console/wall'], ['GET', '/v1/console/budget'],
      ['POST', '/v1/console/cards/pause/confirm'], ['GET', '/v1/brands'], ['POST', '/v1/brands'], ['GET', '/v1/jobs/22222222-2222-4222-8222-222222222222'],
      ['POST', '/v1/system/stop'], ['POST', '/v1/webhooks/shopify'], ['GET', '/v1/webhooks/x'], ['GET', PREVIEW + '/'], ['GET', CONFIRM], ['POST', PREVIEW],
      ['HEAD', PREVIEW], ['PUT', PREVIEW], ['DELETE', CONFIRM], ['PATCH', CONFIRM], ['OPTIONS', '/v1/brands'], ['OPTIONS', '/console'], ['GET', '//v1/console/approve-all/preview'],
      ['GET', '/v1/console/approve-all'], ['GET', '/v1/console/approve-all/preview/x'], ['GET', '/V1/console/approve-all/preview'], ['GET', '/v1/console/approve-all/preview%2f'],
    ];
    for (const [method, url] of probes) {
      for (const headers of [auth, {}]) {
        const r = await app.inject({ method: method as 'GET', url, headers });
        expect(r.statusCode, `${method} ${url}`).toBe(404);
      }
    }
    expect(sqls).toHaveLength(0);
  });
  it('the two allowed routes do authenticate: no token = 401 without touching the DB; wrong scope = 403', async () => {
    const a = mk();
    expect((await a.app.inject({ method: 'GET', url: PREVIEW })).statusCode).toBe(401); expect(a.sqls).toHaveLength(0);
    const b = mk({ scopes: ['console:read'] });
    expect((await b.app.inject({ method: 'GET', url: PREVIEW, headers: auth })).json()).toEqual({ error: 'missing_scope:release:approve' });
  });
  it('registers no other route on the instance', () => {
    const { app } = mk();
    const printed = app.printRoutes({ commonPrefix: false });
    expect(printed).toContain('approve-all/preview'); expect(printed).toContain('approve-all/confirm');
    for (const bad of ['brands', 'jobs', 'system', 'wall', 'budget', 'phones', 'webhooks', 'static']) expect(printed, bad).not.toContain(bad);
  });
  it('shared handler contract still holds: ?days=7 passes schema validation (querystring is a string); ?days=0 / abc are 400; tenant token required', async () => {
    const { app } = mk();
    expect((await app.inject({ method: 'GET', url: PREVIEW + '?days=7', headers: auth })).statusCode).toBe(200);
    for (const q of ['?days=0', '?days=31', '?days=abc', '?x=1']) expect((await app.inject({ method: 'GET', url: PREVIEW + q, headers: auth })).statusCode, q).toBe(400);
    const brand = mk({ brandId: '33333333-3333-4333-8333-333333333333' });
    expect((await brand.app.inject({ method: 'GET', url: PREVIEW, headers: auth })).json()).toEqual({ error: 'tenant_token_required' });
  });
  it('confirm needs Idempotency-Key and a strict body (extra fields are 400, not stripped)', async () => {
    const { app } = mk(); const body = { items: [{ job_id: JOB, digest: 'a'.repeat(64) }] };
    expect((await app.inject({ method: 'POST', url: CONFIRM, headers: auth, payload: body })).json()).toEqual({ error: 'idempotency_key_required' });
    expect((await app.inject({ method: 'POST', url: CONFIRM, headers: { ...auth, 'idempotency-key': IDEM }, payload: { items: [{ job_id: JOB, digest: 'a'.repeat(64), disclosures: { synthetic: false } }] } })).statusCode).toBe(400);
  });
});

describe('CORS: exactly the console origin', () => {
  const pre = (origin?: string, url = PREVIEW) => ({ method: 'OPTIONS' as const, url, headers: { ...(origin && { origin }), 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
  it('preflight from the console origin: 204, echoes the origin only, no credentials, no token needed, no DB', async () => {
    const { app, sqls } = mk();
    for (const [url, m] of [[PREVIEW, 'GET'], [CONFIRM, 'POST']] as const) {
      const r = await app.inject(pre(ORIGIN, url));
      expect(r.statusCode).toBe(204);
      expect(r.headers['access-control-allow-origin']).toBe(ORIGIN); expect(r.headers['vary']).toBe('Origin');
      expect(r.headers['access-control-allow-methods']).toBe(`${m}, OPTIONS`);
      expect(String(r.headers['access-control-allow-headers']).split(/,\s*/).sort()).toEqual(['authorization', 'content-type', 'idempotency-key']);
      expect(r.headers['access-control-allow-credentials']).toBeUndefined();
    }
    expect(sqls).toHaveLength(0);
  });
  it('foreign / null / look-alike origins get 403 and NO allow-origin header (preflight and real requests), no DB', async () => {
    const { app, sqls } = mk();
    for (const o of ['http://evil.example', 'null', 'http://127.0.0.1:55471', 'http://localhost:55470', ORIGIN + '.evil.example', ORIGIN + '/', 'https://127.0.0.1:55470']) {
      for (const req of [pre(o), { method: 'GET' as const, url: PREVIEW, headers: { ...auth, origin: o } }]) {
        const r = await app.inject(req);
        expect(r.statusCode, o).toBe(403); expect(r.headers['access-control-allow-origin']).toBeUndefined();
      }
    }
    expect(sqls).toHaveLength(0);
  });
  it('a preflight without Origin is not a CORS preflight: 404', async () => {
    expect((await mk().app.inject(pre(undefined))).statusCode).toBe(404);
  });
  it('error replies carry the allow-origin header too (the browser must be able to read a 401 / 403 / 400)', async () => {
    const { app } = mk({ scopes: ['console:read'] });
    const r401 = await app.inject({ method: 'GET', url: PREVIEW, headers: { origin: ORIGIN } });
    expect(r401.statusCode).toBe(401); expect(r401.headers['access-control-allow-origin']).toBe(ORIGIN);
    const r403 = await app.inject({ method: 'GET', url: PREVIEW, headers: { ...auth, origin: ORIGIN } });
    expect(r403.statusCode).toBe(403); expect(r403.headers['access-control-allow-origin']).toBe(ORIGIN);
    const ok = mk(); const r400 = await ok.app.inject({ method: 'GET', url: PREVIEW + '?days=0', headers: { ...auth, origin: ORIGIN } });
    expect(r400.statusCode).toBe(400); expect(r400.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(String(r400.headers['access-control-expose-headers'])).toContain('idempotent-replay');
  });
  it('requests without an Origin header (curl, tests) carry no CORS headers', async () => {
    const r = await mk().app.inject({ method: 'GET', url: PREVIEW, headers: auth });
    expect(r.statusCode).toBe(200); expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('console side: CSP + origin template', () => {
  it('CSP gains exactly the one approver origin in connect-src; default stays unchanged', () => {
    expect(consoleCsp()).toBe(CONSOLE_CSP);
    expect(consoleCsp('http://127.0.0.1:55472')).toBe(CONSOLE_CSP.replace("connect-src 'self'", "connect-src 'self' http://127.0.0.1:55472"));
    for (const o of ['*', 'http://evil.example:1', 'http://127.0.0.1:55472 http://evil.example', 'http://127.0.0.1:99999', "http://127.0.0.1:1; script-src *"]) expect(() => consoleCsp(o), o).toThrow();
    expect(isApproverOrigin('http://127.0.0.1:55472')).toBe(true);
  });
  it('the static page carries the default origin meta that the server rewrites (and approve-all.js validates it before use)', () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'apps', 'console', 'public');
    expect(fs.readFileSync(path.join(dir, 'index.html'), 'utf8')).toMatch(/<meta name="oge-approver-origin" content="http:\/\/127\.0\.0\.1:55472">/);
    const js = fs.readFileSync(path.join(dir, 'approve-all.js'), 'utf8');
    expect(js).toContain('ORIGIN_RE'); expect(js).toContain("credentials: 'omit'"); expect(js).not.toMatch(/localStorage/);
    expect(js).toMatch(/!e\.status \|\| \[401, 403, 404, 503\]\.includes\(e\.status\)\) \{ panel\.hidden = true/);   // unreachable approver or 401 => hidden, never a logout
  });
});

describe('the approval key is never logged or returned', () => {
  const capture = () => {
    const out: string[] = [];
    const take = (...a: unknown[]) => { out.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')); };
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation(take);
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true; }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true; }) as never);
    return out;
  };
  const leaks = (s: string) => s.includes(KEY_B64) || s.includes(KEY_PEM.replace(/-----[^-]+-----|\s/g, '')) || /PRIVATE KEY/.test(s);
  const cfg = parseApproverConfig({ OGE_APPROVER_PRINCIPAL: 'policy-service' });

  it('banner and config name only the key REFERENCE', () => {
    const out = capture(); out.push(startupBanner(cfg), JSON.stringify(cfg));
    expect(out.some(leaks)).toBe(false); expect(startupBanner(cfg)).not.toMatch(/keychain|guardian\//);
  });
  it('key loader: valid secret loads; failures throw a fixed message that carries neither the secret nor the reader\'s error text', () => {
    const out = capture();
    const ok = makeKeyLoader(cfg.keyRef, ref => { expect(ref).toBe('keychain:oge/guardian/release-approver/policy-service'); return KEY_B64; });
    expect(ok().asymmetricKeyType).toBe('ed25519');
    const bad = makeKeyLoader(cfg.keyRef, () => { throw new Error(`security: could not read ${KEY_B64}`); });
    expect(() => bad()).toThrowError(/^approver_key_unavailable$/);
    const junk = makeKeyLoader(cfg.keyRef, () => 'not-a-key-' + KEY_B64.slice(0, 20));
    try { junk(); } catch (e) { expect(String((e as Error).message) + String((e as Error).stack?.split('\n')[0])).not.toContain(KEY_B64.slice(0, 20)); expect((e as Error).cause).toBeUndefined(); }
    expect(out.some(leaks)).toBe(false);
  });
  it('confirm end to end on the stub: key is loaded per confirm, never cached, and appears in no response body, header or log line', async () => {
    const out = capture(); let loads = 0;
    const { app } = mk({ loadKey: () => { loads++; return KEY; } });
    const body = { items: [{ job_id: JOB, digest: 'a'.repeat(64) }] };
    const r1 = await app.inject({ method: 'POST', url: CONFIRM, headers: { ...auth, 'idempotency-key': IDEM, origin: ORIGIN }, payload: body });
    const r2 = await app.inject({ method: 'POST', url: CONFIRM, headers: { ...auth, 'idempotency-key': 'idem-key-0000000002' }, payload: body });
    expect(r1.statusCode).toBe(200); expect(r2.statusCode).toBe(200); expect(loads).toBe(2);
    expect(r1.json()).toMatchObject({ approved: 0, alreadyHandled: 1 });   // stub: no open request; the point here is the path + the secrecy
    for (const r of [r1, r2]) expect(leaks(r.body + JSON.stringify(r.headers))).toBe(false);
    expect(out.some(leaks)).toBe(false);
  });
  it('unavailable key: clean 503 approver_key_unavailable, no idempotency row, nothing leaked', async () => {
    const out = capture();
    const { app, sqls } = mk({ loadKey: makeKeyLoader(cfg.keyRef, () => { throw new Error(KEY_B64); }) });
    const r = await app.inject({ method: 'POST', url: CONFIRM, headers: { ...auth, 'idempotency-key': IDEM }, payload: { items: [{ job_id: JOB, digest: 'b'.repeat(64) }] } });
    expect(r.statusCode).toBe(503); expect(r.json()).toEqual({ error: 'approver_key_unavailable' });
    expect(sqls.some(s => /api_idempotency/.test(s))).toBe(false);
    expect(leaks(r.body) || out.some(leaks)).toBe(false);
  });
  it('source hygiene: approver sources never print a key-bearing value', () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'apps', 'approver');
    for (const f of fs.readdirSync(dir)) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const line of src.split('\n').filter(l => /console\.(log|error|warn|info|debug)|process\.std(out|err)/.test(l))) expect(line, `${f}: ${line}`).not.toMatch(/readSecret|loadKey\(\)|privateKey|KeyObject|pkcs8/);
    }
  });
});
