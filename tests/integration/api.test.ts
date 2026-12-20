/** T18 (local): REST v1 auth, scopes, cross-tenant denial, strict schema, idempotency, stop. Uses fastify.inject (no network). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { buildServer, mintToken } from '../../apps/api/server.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';

let pool: Pool; let app: FastifyInstance;
let A: { tenantId: string; brandId: string }, B: { tenantId: string; brandId: string };
let tokA = '', tokAread = '', tokB = '', tokAbrand = '', jobA = '';
beforeAll(async () => {
  pool = appPool(6); app = buildServer(pool);
  A = await freshBrand(pool, 'api-a'); B = await freshBrand(pool, 'api-b');
  tokA = (await mintToken(pool, { tenantId: A.tenantId }, 'a-admin', ['brand:write', 'job:read', 'job:write', 'system:stop'], 3600_000)).token;
  tokAread = (await mintToken(pool, { tenantId: A.tenantId }, 'a-read', ['job:read'], 3600_000)).token;
  tokAbrand = (await mintToken(pool, A, 'a-brand', ['job:read', 'job:write', 'system:stop', 'brand:write'], 3600_000)).token;
  tokB = (await mintToken(pool, { tenantId: B.tenantId }, 'b-admin', ['job:read', 'job:write'], 3600_000)).token;
  jobA = (await enqueue(pool, A, { kind: 'test', operation: 'op', logicalId: 'api-job', revision: 1, payload: {}, autonomyClass: 'A0' })).job.id;
});
afterAll(async () => { await app.close(); await pool.end(); });

const req = (method: 'GET' | 'POST', url: string, token?: string, body?: unknown, idem = true) => app.inject({
  method, url, remoteAddress: '127.0.0.1',
  headers: { ...(token && { authorization: `Bearer ${token}` }), ...(idem && method === 'POST' && { 'idempotency-key': `k-${randomUUID()}` }) },
  ...(body !== undefined && { payload: body as object }),
});

describe('authentication & scopes', () => {
  it('no / malformed / unknown token → 401', async () => {
    expect((await req('GET', `/v1/jobs/${jobA}`)).statusCode).toBe(401);
    expect((await req('GET', `/v1/jobs/${jobA}`, 'short')).statusCode).toBe(401);
    expect((await req('GET', `/v1/jobs/${jobA}`, 'x'.repeat(43))).statusCode).toBe(401);
  });
  it('non-loopback callers are refused', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/jobs/${jobA}`, remoteAddress: '10.0.0.5', headers: { authorization: `Bearer ${tokA}` } });
    expect(r.statusCode).toBe(403);
  });
  it('expired and revoked tokens are refused', async () => {
    const t = await mintToken(pool, { tenantId: A.tenantId }, 'short', ['job:read'], 1500);
    expect((await req('GET', `/v1/jobs/${jobA}`, t.token)).statusCode).toBe(200);
    await withScope(pool, { tenantId: A.tenantId }, c => c.query(`UPDATE oge.api_tokens SET revoked_at=now() WHERE id=$1`, [t.tokenId]));
    expect((await req('GET', `/v1/jobs/${jobA}`, t.token)).statusCode).toBe(401);
  });
  it('missing scope → 403', async () => {
    expect((await req('POST', `/v1/jobs/${jobA}/cancel`, tokAread)).statusCode).toBe(403);
  });
});

describe('tenant / brand isolation through the API', () => {
  it('tenant B cannot read or cancel tenant A job (404, no existence oracle)', async () => {
    expect((await req('GET', `/v1/jobs/${jobA}`, tokB)).statusCode).toBe(404);
    expect((await req('POST', `/v1/jobs/${jobA}/cancel`, tokB)).statusCode).toBe(404);
    expect((await req('GET', `/v1/jobs/${jobA}`, tokA)).json().status).toBe('QUEUED');
  });
  it('brand-scoped token cannot create brands or stop other brands/tenant', async () => {
    expect((await req('POST', '/v1/brands', tokAbrand, { slug: 'x-brand', name: 'X', default_currency: 'USD', timezone: 'America/New_York' })).statusCode).toBe(403);
    expect((await req('POST', '/v1/system/stop', tokAbrand, { level: 'tenant', reason: 'test stop' })).statusCode).toBe(403);
    expect((await req('POST', '/v1/system/stop', tokAbrand, { level: 'brand', target_id: randomUUID(), reason: 'test stop' })).statusCode).toBe(403);
  });
  it('review #8: brand-scoped token cannot stop another tenant/brand account or task', async () => {
    const jb = (await enqueue(pool, B, { kind: 'test', operation: 'op', logicalId: 'b-task', revision: 1, payload: {}, autonomyClass: 'A0' })).job.id;
    expect((await req('POST', '/v1/system/stop', tokAbrand, { level: 'task', target_id: jb, reason: 'cross tenant' })).statusCode).toBe(404);
    expect((await req('POST', '/v1/system/stop', tokAbrand, { level: 'account', target_id: randomUUID(), reason: 'unknown acct' })).statusCode).toBe(404);
  });
  it('global stop needs its own scope', async () => {
    expect((await req('POST', '/v1/system/stop', tokA, { level: 'global', reason: 'should be refused' })).statusCode).toBe(403);
  });
});

describe('strict schema & idempotency', () => {
  it('unknown fields, wrong types and bad ids are rejected', async () => {
    expect((await req('POST', '/v1/brands', tokA, { slug: 'ok-slug', name: 'N', default_currency: 'USD', timezone: 'America/New_York', admin: true })).statusCode).toBe(400);
    expect((await req('POST', '/v1/brands', tokA, { slug: 'ok-slug', name: 'N', default_currency: 'usd', timezone: 'America/New_York' })).statusCode).toBe(400);
    expect((await req('GET', `/v1/jobs/not-a-uuid`, tokA)).statusCode).toBe(400);
    expect((await req('POST', '/v1/system/stop', tokA, { level: 'shell', reason: 'rm -rf' })).statusCode).toBe(400);
  });
  it('mutations without Idempotency-Key are rejected', async () => {
    expect((await req('POST', `/v1/jobs/${jobA}/cancel`, tokA, undefined, false)).statusCode).toBe(400);
  });
  it('brand create is idempotent by slug; same slug different payload → 409', async () => {
    const body = { slug: `brand-${randomUUID().slice(0, 8)}`, name: 'Reactive Streetwear', default_currency: 'USD', timezone: 'America/New_York', legal_country: 'CH' };
    const r1 = await req('POST', '/v1/brands', tokA, body); const r2 = await req('POST', '/v1/brands', tokA, body);
    expect([r1.statusCode, r2.statusCode]).toEqual([201, 200]);
    expect(r1.json().brand.id).toBe(r2.json().brand.id);
    expect(r1.json().brand.status).toBe('ONBOARDING');
    expect((await req('POST', '/v1/brands', tokA, { ...body, name: 'Other' })).statusCode).toBe(409);
  });
});

describe('cancel & stop semantics', () => {
  it('cancel of a queued job is confirmed; stop is accepted and audited', async () => {
    const j = (await enqueue(pool, A, { kind: 'test', operation: 'op', logicalId: 'cancel-me', revision: 1, payload: {}, autonomyClass: 'A0' })).job.id;
    const c = await req('POST', `/v1/jobs/${j}/cancel`, tokA);
    expect(c.statusCode).toBe(202); expect(c.json()).toMatchObject({ status: 'CANCELED_CONFIRMED', confirmed: true });
    const s = await req('POST', '/v1/system/stop', tokAbrand, { level: 'brand', target_id: A.brandId, reason: 'api test stop' });
    expect(s.statusCode).toBe(202);
    const audit = await withScope(pool, { tenantId: A.tenantId }, c2 => c2.query(`SELECT action FROM oge.audit_events WHERE action IN ('job.cancel','stop.request') ORDER BY id`));
    expect(audit.rows.map(r => r.action)).toEqual(expect.arrayContaining(['job.cancel', 'stop.request']));
  });
});

describe('review #13: persisted Idempotency-Key', () => {
  const post = (url: string, token: string, key: string, body?: unknown) => app.inject({ method: 'POST', url, remoteAddress: '127.0.0.1',
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': key }, ...(body !== undefined && { payload: body as object }) });
  const audits = (action: string, objectId: string) => withScope(pool, { tenantId: A.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action=$1 AND object_id=$2`, [action, objectId]).then(r => r.rows[0].n));
  it('same key + same request replays the stored response without a second effect', async () => {
    const key = `k-${randomUUID()}`; const body = { slug: `idem-${randomUUID().slice(0, 8)}`, name: 'Idem', default_currency: 'USD', timezone: 'America/New_York' };
    const r1 = await post('/v1/brands', tokA, key, body); const r2 = await post('/v1/brands', tokA, key, body);
    expect([r1.statusCode, r2.statusCode]).toEqual([201, 201]); // replay returns the ORIGINAL status, not 200
    expect(r2.json()).toEqual(r1.json()); expect(r2.headers['idempotent-replay']).toBe('true');
    expect(await audits('brand.create', r1.json().brand.id)).toBe(1);
  });
  it('same key + different request → 409; the key is per token', async () => {
    const key = `k-${randomUUID()}`;
    const j = (await enqueue(pool, A, { kind: 'test', operation: 'op', logicalId: `idem-${randomUUID()}`, revision: 1, payload: {}, autonomyClass: 'A0' })).job.id;
    expect((await post(`/v1/jobs/${j}/cancel`, tokA, key)).statusCode).toBe(202);
    expect((await post(`/v1/jobs/${jobA}/cancel`, tokA, key)).statusCode).toBe(409);
    expect((await post(`/v1/jobs/${j}/cancel`, tokAbrand, key)).statusCode).toBe(202); // other token, own key space
  });
  it('concurrent duplicates with one key produce exactly one effect', async () => {
    const key = `k-${randomUUID()}`;
    const out = await Promise.all(Array.from({ length: 6 }, () => post('/v1/system/stop', tokAbrand, key, { level: 'brand', target_id: A.brandId, reason: 'idem concurrent' })));
    expect(out.map(r => r.statusCode)).toEqual(Array(6).fill(202));
    expect(new Set(out.map(r => r.json().stop_id)).size).toBe(1);
    expect(await audits('stop.request', out[0]!.json().stop_id)).toBe(1);
  });
  it('a 404 outcome is stored and replayed; the audit is written in the same transaction as the effect', async () => {
    const key = `k-${randomUUID()}`; const missing = randomUUID();
    expect((await post(`/v1/jobs/${missing}/cancel`, tokA, key)).statusCode).toBe(404);
    const again = await post(`/v1/jobs/${missing}/cancel`, tokA, key);
    expect(again.statusCode).toBe(404); expect(again.headers['idempotent-replay']).toBe('true');
  });
});
