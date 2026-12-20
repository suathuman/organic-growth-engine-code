/**
 * Webhook HTTP ingress (Shopify + Meta) over fastify.inject with REAL HMACs on raw bytes, real PostgreSQL.
 * Not evidence of live provider behaviour (fixtures shaped from provider docs; field names re-verified in B5).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { factEvidence } from '../helpers/signers.js';
import { buildServer } from '../../apps/api/server.js';
import { makeStore, NOW, orderBody, orderRow, secretFor, signedHeaders, type TestStore } from '../helpers/commerce.js';

let pool: Pool; let app: FastifyInstance; let S: { tenantId: string; brandId: string }; let store: TestStore; let other: TestStore;
const rejects: { provider: string; reason: string }[] = [];
const META_SECRET = crypto.randomBytes(32).toString('hex'), META_TOKEN = 'verify-token-123';
const PAGE = String(100_000_000_000_000 + Math.floor(Math.random() * 1e12));
const post = (url: string, body: Buffer | string, headers: Record<string, string>, remoteAddress = '127.0.0.1') => app.inject({ method: 'POST', url, remoteAddress, headers, payload: body });
const shopify = (st: TestStore, topic: string, payload: object, o: Parameters<typeof signedHeaders>[3] = {}) => { const b = Buffer.from(JSON.stringify(payload)); return post('/v1/webhooks/shopify', b, signedHeaders(st, topic, b, o)); };
const inboxCount = (provider: string, account: string) => withScope(pool, { tenantId: S.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.inbox WHERE provider=$1 AND provider_account_ref=$2`, [provider, account]).then(r => r.rows[0].n as number));
const metaBody = (over: object = {}, page = PAGE) => Buffer.from(JSON.stringify({ object: 'page', entry: [{ id: page, time: Math.floor(NOW.getTime() / 1000), changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', message: `m-${randomUUID()}` } }] }], ...over }));
const metaSig = (b: Buffer, s = META_SECRET) => ({ 'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', s).update(b).digest('hex')}`, 'content-type': 'application/json' });

const metaAccount = (T: { tenantId: string; brandId: string }, page: string, status = 'ACTIVE') => withScope(pool, T, async c => {
  const ev = await factEvidence(c, { tenantId: T.tenantId, brandId: T.brandId, kind: 'owner', subjectRef: page });
  await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, ownership_verified_at, ownership_evidence_id) VALUES ($1,$2,'facebook',$3,$4,now(),$5)`, [T.tenantId, T.brandId, page, status, ev]);
});
beforeAll(async () => {
  pool = appPool(6);
  app = buildServer(pool, { webhooks: { secretFor, now: () => NOW, maxBodyBytes: 20_000, metaAppSecret: () => META_SECRET, metaVerifyToken: () => META_TOKEN, onReject: e => rejects.push(e) } });
  S = await freshBrand(pool, 'ingress'); store = await makeStore(pool, S, 'USD', 'ing'); other = await makeStore(pool, (await freshBrand(pool, 'ingress-o')), 'USD', 'oth');
  await metaAccount(S, PAGE);
});
afterAll(async () => { await app.close(); await pool.end(); });

describe('Shopify ingress', () => {
  it('valid signed delivery is accepted, applied (order + lines + extras) with no bearer token', async () => {
    const o = orderBody({ id: 71001, tax: '8.00', lines: [{ variant: 5, qty: 2, price: '46.00' }], codes: ['Summer10'] });
    const r = await shopify(store, 'orders/paid', o);
    expect(r.statusCode).toBe(200); expect(r.json()).toMatchObject({ status: 'accepted', applied: 'inserted' });
    const row = await orderRow(pool, S, 71001); expect(row).toMatchObject({ financial_status: 'paid', total_minor: '10000' });
    const x = await withScope(pool, S, async c => ({ lines: (await c.query(`SELECT variant_ref, quantity FROM oge.order_lines WHERE order_id=$1`, [row.id])).rows, ex: (await c.query(`SELECT tax_minor::int, discount_codes FROM oge.order_extras WHERE order_id=$1`, [row.id])).rows[0] }));
    expect(x.lines).toEqual([{ variant_ref: '5', quantity: 2 }]); expect(x.ex).toEqual({ tax_minor: 800, discount_codes: ['SUMMER10'] });
  });
  it('duplicate webhook id / event id is idempotent (200 duplicate, applied once); same signed body under a NEW event id is also a duplicate', async () => {
    const o = orderBody({ id: 71002 }); const ev = randomUUID();
    expect((await shopify(store, 'orders/paid', o, { eventId: ev })).json()).toMatchObject({ status: 'accepted' });
    expect((await shopify(store, 'orders/paid', o, { eventId: ev })).json()).toEqual({ status: 'duplicate' });
    expect((await shopify(store, 'orders/updated', o, { eventId: randomUUID() })).json()).toEqual({ status: 'duplicate' });
    const n = await withScope(pool, S, c => c.query(`SELECT count(*)::int n FROM oge.orders WHERE external_order_id='71002'`).then(r => r.rows[0].n)); expect(n).toBe(1);
  });
  it('duplicate by X-Shopify-Webhook-Id alone (no X-Shopify-Event-Id header) is idempotent', async () => {
    const b = Buffer.from(JSON.stringify(orderBody({ id: 71020 }))); const wid = randomUUID();
    const h = () => { const x = signedHeaders(store, 'orders/paid', b, { webhookId: wid }) as Record<string, string>; delete x['x-shopify-event-id']; return x; };
    expect((await post('/v1/webhooks/shopify', b, h())).json()).toMatchObject({ status: 'accepted' }); expect((await post('/v1/webhooks/shopify', b, h())).json()).toEqual({ status: 'duplicate' });
    const n = await withScope(pool, S, c => c.query(`SELECT count(*)::int n FROM oge.orders WHERE external_order_id='71020'`).then(r => r.rows[0].n)); expect(n).toBe(1);
  });
  it('bad HMAC, tampered body, missing headers, replay window, unknown store, foreign secret → uniform 401 and nothing stored', async () => {
    const before = await inboxCount('shopify', store.shop); rejects.length = 0;
    const o = orderBody({ id: 71003 }); const b = Buffer.from(JSON.stringify(o));
    const bad = await post('/v1/webhooks/shopify', b, signedHeaders(store, 'orders/paid', b, { secret: 'wrong-secret' }));
    expect(bad.statusCode).toBe(401); expect(bad.json()).toEqual({ error: 'unauthorized' });
    const tampered = await post('/v1/webhooks/shopify', Buffer.from(JSON.stringify({ ...o, total_price: '1.00' })), signedHeaders(store, 'orders/paid', b)); expect(tampered.statusCode).toBe(401);
    const h = signedHeaders(store, 'orders/paid', b); delete (h as Record<string, string>)['x-shopify-hmac-sha256']; expect((await post('/v1/webhooks/shopify', b, h)).statusCode).toBe(401);
    expect((await shopify(store, 'orders/paid', o, { at: new Date(NOW.getTime() - 3600_000) })).statusCode).toBe(401);
    const ghost = { shop: `nobody-${randomUUID().slice(0, 6)}.myshopify.com`, secret: 'x' }; const gb = Buffer.from(JSON.stringify(o));
    expect((await post('/v1/webhooks/shopify', gb, signedHeaders(ghost, 'orders/paid', gb))).statusCode).toBe(401);
    const xs = await post('/v1/webhooks/shopify', b, signedHeaders(store, 'orders/paid', b, { secret: other.secret })); expect(xs.statusCode).toBe(401);
    expect(rejects.map(r => r.reason)).toEqual(expect.arrayContaining(['BAD_SIGNATURE', 'MISSING_HEADER', 'REPLAY_WINDOW', 'UNKNOWN_SHOP']));
    expect(await inboxCount('shopify', store.shop)).toBe(before); expect(await orderRow(pool, S, 71003)).toBeUndefined();
  });
  it('oversized body → 413 before any verification or storage', async () => {
    const before = await inboxCount('shopify', store.shop);
    const big = Buffer.from(JSON.stringify({ ...orderBody({ id: 71004 }), note: 'x'.repeat(30_000) }));
    const r = await post('/v1/webhooks/shopify', big, signedHeaders(store, 'orders/paid', big)); expect(r.statusCode).toBe(413); expect(r.json()).toEqual({ error: 'payload_too_large' });
    expect(await inboxCount('shopify', store.shop)).toBe(before);
  });
  it('verified but unsupported topic is acknowledged (no retry storm) and not stored', async () => {
    const before = await inboxCount('shopify', store.shop);
    const r = await shopify(store, 'orders/fulfilled', orderBody({ id: 71005 })); expect(r.statusCode).toBe(200); expect(r.json()).toEqual({ status: 'ignored' });
    expect(await inboxCount('shopify', store.shop)).toBe(before);
  });
  it('lifecycle over HTTP: out-of-order older state ignored; partial then full refund; cancellation; test order', async () => {
    await shopify(store, 'orders/paid', orderBody({ id: 71010, updatedAt: '2026-11-20T11:00:00Z' }));
    expect((await shopify(store, 'orders/updated', orderBody({ id: 71010, status: 'pending', updatedAt: '2026-11-20T10:30:00Z' }))).json()).toMatchObject({ applied: 'stale_ignored' });
    expect((await orderRow(pool, S, 71010)).financial_status).toBe('paid');
    await shopify(store, 'refunds/create', { order_id: 71010, transactions: [{ kind: 'refund', status: 'success', amount: '30.00' }] });
    expect(await orderRow(pool, S, 71010)).toMatchObject({ financial_status: 'partially_refunded', refunded_minor: '3000' });
    await shopify(store, 'refunds/create', { order_id: 71010, transactions: [{ kind: 'refund', status: 'success', amount: '70.00' }] });
    expect(await orderRow(pool, S, 71010)).toMatchObject({ financial_status: 'refunded', refunded_minor: '10000' });
    await shopify(store, 'orders/cancelled', orderBody({ id: 71011, cancelled: true, updatedAt: '2026-11-20T12:00:00Z' })); expect((await orderRow(pool, S, 71011)).cancelled_at).not.toBeNull();
    await shopify(store, 'orders/paid', orderBody({ id: 71012, test: true })); expect((await orderRow(pool, S, 71012)).is_test).toBe(true);
  });
  it('non-loopback peers are refused; other API routes still need a bearer token', async () => {
    const b = Buffer.from('{}'); expect((await post('/v1/webhooks/shopify', b, signedHeaders(store, 'orders/paid', b), '10.1.2.3')).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/v1/jobs/${randomUUID()}`, remoteAddress: '127.0.0.1' })).statusCode).toBe(401);
  });
});

describe('Meta ingress', () => {
  it('GET handshake: exact verify token echoes the challenge; wrong token / mode refused', async () => {
    const g = (q: string) => app.inject({ method: 'GET', url: `/v1/webhooks/meta?${q}`, remoteAddress: '127.0.0.1' });
    const ok = await g(`hub.mode=subscribe&hub.verify_token=${META_TOKEN}&hub.challenge=424242`); expect(ok.statusCode).toBe(200); expect(ok.body).toBe('424242');
    expect((await g(`hub.mode=subscribe&hub.verify_token=nope&hub.challenge=424242`)).statusCode).toBe(401);
    expect((await g(`hub.mode=unsubscribe&hub.verify_token=${META_TOKEN}&hub.challenge=1`)).statusCode).toBe(401);
  });
  it('signed POST accepted and stored once; replay → duplicate; no bearer needed', async () => {
    const b = metaBody(); const before = await inboxCount('facebook', PAGE);
    expect((await post('/v1/webhooks/meta', b, metaSig(b))).json()).toEqual({ status: 'accepted' });
    expect((await post('/v1/webhooks/meta', b, metaSig(b))).json()).toEqual({ status: 'duplicate' });
    expect(await inboxCount('facebook', PAGE)).toBe(before + 1);
  });
  it('bad signature, re-serialized body, unknown page, mixed pages, oversized, unsupported field', async () => {
    rejects.length = 0; const before = await inboxCount('facebook', PAGE);
    const b = metaBody();
    expect((await post('/v1/webhooks/meta', b, metaSig(b, 'other-secret'))).statusCode).toBe(401);
    expect((await post('/v1/webhooks/meta', Buffer.from(JSON.stringify(JSON.parse(b.toString()), null, 1)), metaSig(b))).statusCode).toBe(401);
    const unknown = metaBody({}, '999999999999999'); expect((await post('/v1/webhooks/meta', unknown, metaSig(unknown))).statusCode).toBe(401);
    const mixed = metaBody({ entry: [{ id: PAGE, time: Math.floor(NOW.getTime() / 1000), changes: [{ field: 'feed' }] }, { id: '999999999999999', time: Math.floor(NOW.getTime() / 1000), changes: [{ field: 'feed' }] }] });
    expect((await post('/v1/webhooks/meta', mixed, metaSig(mixed))).statusCode).toBe(401);
    const big = Buffer.from(JSON.stringify({ object: 'page', entry: [{ id: PAGE, time: 1 }], pad: 'x'.repeat(30_000) })); expect((await post('/v1/webhooks/meta', big, metaSig(big))).statusCode).toBe(413);
    const field = metaBody({ entry: [{ id: PAGE, time: Math.floor(NOW.getTime() / 1000), changes: [{ field: 'leadgen' }] }] }); expect((await post('/v1/webhooks/meta', field, metaSig(field))).json()).toEqual({ status: 'ignored' });
    expect(rejects.map(r => r.reason)).toEqual(expect.arrayContaining(['BAD_SIGNATURE', 'UNKNOWN_ACCOUNT', 'BAD_OBJECT']));
    expect(await inboxCount('facebook', PAGE)).toBe(before);
  });
  it('an account without verified ownership / not connected is never a webhook target', async () => {
    const T3 = await freshBrand(pool, 'meta-intent'); const p = String(200_000_000_000_000 + Math.floor(Math.random() * 1e12));
    await withScope(pool, T3, c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id) VALUES ($1,$2,'facebook',$3)`, [T3.tenantId, T3.brandId, p]));
    rejects.length = 0; const b = metaBody({}, p); expect((await post('/v1/webhooks/meta', b, metaSig(b))).statusCode).toBe(401); expect(rejects[0]?.reason).toBe('UNKNOWN_ACCOUNT');
  });
  it('a page id registered by two tenants is refused (ambiguous), not routed to either', async () => {
    const T2 = await freshBrand(pool, 'meta-dup'); await metaAccount(T2, PAGE);
    rejects.length = 0; const b = metaBody(); expect((await post('/v1/webhooks/meta', b, metaSig(b))).statusCode).toBe(401); expect(rejects[0]?.reason).toBe('AMBIGUOUS_ACCOUNT');
  });
});
