import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { appPool, freshBrand } from '../helpers/db.js';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { ingest } from '../../infrastructure/queues/inbox.js';
import { verifyShopifyWebhook, receiveShopifyWebhook, type RawHeaders } from '../../integrations/shopify/webhook.js';

const SECRET = 'test-only-shopify-secret-not-real';
const SHOP = 'acme-test.myshopify.com';
const NOW = new Date('2026-03-01T12:00:00.000Z');
let pool: Pool;
beforeAll(() => { pool = appPool(16); });
afterAll(async () => { await pool.end(); });

const mac = (body: Buffer, secret = SECRET) => crypto.createHmac('sha256', secret).update(body).digest('base64');
function hdrs(body: Buffer, o: Record<string, string | string[] | undefined> = {}): RawHeaders {
  const h: RawHeaders = {
    'x-shopify-hmac-sha256': mac(body), 'x-shopify-shop-domain': SHOP, 'x-shopify-topic': 'orders/paid',
    'x-shopify-webhook-id': crypto.randomUUID(), 'x-shopify-event-id': crypto.randomUUID(),
    'x-shopify-triggered-at': '2026-03-01T11:58:00.123456789Z',
  };
  for (const [k, v] of Object.entries(o)) { if (v === undefined) delete h[k]; else h[k] = v; }
  return h;
}
const body = Buffer.from(JSON.stringify({ id: 1, total: '10.00' }));
const verify = (h: RawHeaders, b = body, extra: object = {}) => verifyShopifyWebhook({ headers: h, rawBody: b, secret: SECRET, boundShopDomain: SHOP, now: () => NOW, ...extra });

describe('Shopify webhook verification', () => {
  it('accepts a valid signed delivery', () => {
    const h = hdrs(body);
    const r = verify(h);
    expect(r).toMatchObject({ ok: true, shopDomain: SHOP, topic: 'orders/paid', eventId: h['x-shopify-event-id'] });
  });
  it('falls back to webhook id when event id absent; header names are case-insensitive', () => {
    const h = hdrs(body, { 'x-shopify-event-id': undefined });
    expect(verify(h)).toMatchObject({ ok: true, eventId: h['x-shopify-webhook-id'] });
    const up: RawHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.replace(/(^|-)(\w)/g, (_m, a, b) => a + b.toUpperCase()), v]));
    expect(verify(up).ok).toBe(true);
  });
  it('rejects invalid / tampered / wrong-secret / non-raw signatures', () => {
    expect(verify(hdrs(body, { 'x-shopify-hmac-sha256': mac(body).replace(/.$/, m => (m === 'A' ? 'B' : 'A')).replace(/.(?==)/, 'A') }))).toMatchObject({ ok: false });
    expect(verify(hdrs(body, { 'x-shopify-hmac-sha256': 'not-base64!!' }))).toMatchObject({ ok: false, reason: 'MALFORMED_HMAC' });
    expect(verify(hdrs(body, { 'x-shopify-hmac-sha256': Buffer.alloc(16).toString('base64') }))).toMatchObject({ ok: false, reason: 'MALFORMED_HMAC' });
    const tampered = Buffer.from(JSON.stringify({ id: 1, total: '99.00' }));
    expect(verify(hdrs(body), tampered)).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(hdrs(body, { 'x-shopify-hmac-sha256': mac(body, 'other-secret') }))).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
    // whitespace-reformatted JSON is a different raw body: signature over original must fail (no re-serialization)
    expect(verify(hdrs(body), Buffer.from(JSON.stringify({ id: 1, total: '10.00' }, null, 1)))).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifyShopifyWebhook({ headers: hdrs(body), rawBody: body, secret: '', boundShopDomain: SHOP, now: () => NOW })).toMatchObject({ ok: false, reason: 'MISSING_SECRET' });
    expect(verifyShopifyWebhook({ headers: hdrs(body), rawBody: body.toString() as unknown as Buffer, secret: SECRET, boundShopDomain: SHOP, now: () => NOW })).toMatchObject({ ok: false, reason: 'BODY_NOT_BUFFER' });
  });
  it('rejects missing and duplicate headers', () => {
    for (const k of ['x-shopify-hmac-sha256', 'x-shopify-shop-domain', 'x-shopify-topic', 'x-shopify-webhook-id', 'x-shopify-triggered-at'])
      expect(verify(hdrs(body, { [k]: undefined }))).toMatchObject({ ok: false, reason: 'MISSING_HEADER', header: k });
    expect(verify(hdrs(body, { 'x-shopify-hmac-sha256': '' }))).toMatchObject({ ok: false, reason: 'MISSING_HEADER' });
    expect(verify(hdrs(body, { 'x-shopify-topic': ['orders/paid', 'orders/paid'] }))).toMatchObject({ ok: false, reason: 'DUPLICATE_HEADER' });
    expect(verify(hdrs(body, { 'x-shopify-topic': 'orders/paid, orders/updated' }))).toMatchObject({ ok: false, reason: 'DUPLICATE_HEADER' });
    const h = hdrs(body); (h as any)['X-Shopify-Topic'] = 'orders/paid';
    expect(verify(h)).toMatchObject({ ok: false, reason: 'DUPLICATE_HEADER' });
  });
  it('rejects wrong shop and unknown topics', () => {
    expect(verify(hdrs(body, { 'x-shopify-shop-domain': 'evil.myshopify.com' }))).toMatchObject({ ok: false, reason: 'SHOP_NOT_BOUND' });
    expect(verify(hdrs(body), body, { boundShopDomain: 'other.myshopify.com' })).toMatchObject({ ok: false, reason: 'SHOP_NOT_BOUND' });
    for (const topic of ['customers/data_request', 'app/uninstalled', 'orders/create', 'ORDERS/PAID', ''])
      expect(verify(hdrs(body, { 'x-shopify-topic': topic }))).toMatchObject({ ok: false });
    for (const topic of ['orders/paid', 'orders/updated', 'orders/cancelled', 'refunds/create', 'orders/fulfilled'])
      expect(verify(hdrs(body, { 'x-shopify-topic': topic })).ok).toBe(true);
  });
  it('enforces replay window (past + future skew, configurable, injectable clock)', () => {
    expect(verify(hdrs(body, { 'x-shopify-triggered-at': '2026-03-01T11:54:00Z' }))).toMatchObject({ ok: false, reason: 'REPLAY_WINDOW' });
    expect(verify(hdrs(body, { 'x-shopify-triggered-at': '2026-03-01T12:06:00Z' }))).toMatchObject({ ok: false, reason: 'REPLAY_WINDOW' });
    expect(verify(hdrs(body, { 'x-shopify-triggered-at': '2026-03-01T11:56:00Z' })).ok).toBe(true);
    expect(verify(hdrs(body, { 'x-shopify-triggered-at': '2026-03-01T11:54:00Z' }), body, { replayWindowMs: 10 * 60_000 }).ok).toBe(true);
    expect(verify(hdrs(body, { 'x-shopify-triggered-at': 'yesterday' }))).toMatchObject({ ok: false, reason: 'BAD_TIMESTAMP' });
    expect(verify(hdrs(body, { 'x-shopify-triggered-at': '2026-13-45T11:56:00Z' }))).toMatchObject({ ok: false, reason: 'BAD_TIMESTAMP' });
  });
  it('failure results never contain the secret', () => {
    expect(JSON.stringify(verify(hdrs(body, { 'x-shopify-hmac-sha256': mac(body, 'zzz') })))).not.toContain(SECRET);
  });
});

const count = (tenantId: string, eventId: string) => withScope(pool, { tenantId }, async c =>
  (await c.query<{ status: string; n: string }>('SELECT status, count(*)::text n FROM oge.inbox WHERE event_id=$1 GROUP BY status', [eventId])).rows);

describe('inbox ingest (PostgreSQL, oge_app)', () => {
  it('first ACCEPTED, replay DUPLICATE, no extra row', async () => {
    const { tenantId } = await freshBrand(pool, 'inb'); const scope = { tenantId };
    const base = { provider: 'shopify', providerAccountRef: SHOP, eventId: 'ev-1', topic: 'orders/paid' };
    expect((await ingest(pool, scope, { ...base, body })).status).toBe('ACCEPTED');
    expect((await ingest(pool, scope, { ...base, body })).status).toBe('DUPLICATE');
    expect(await count(tenantId, 'ev-1')).toEqual([{ status: 'ACCEPTED', n: '1' }]);
  });

  it('8+ concurrent duplicate deliveries -> exactly 1 ACCEPTED, rest DUPLICATE', async () => {
    const { tenantId } = await freshBrand(pool, 'inbc'); const scope = { tenantId };
    for (const n of [8, 16]) {
      const eventId = `ev-par-${n}`;
      const roundBody = Buffer.from(JSON.stringify({ id: n, total: '10.00' })); // distinct body per round: same body under a new event id is a replay (review #5)
      const rs = await Promise.all(Array.from({ length: n }, () => ingest(pool, scope, { provider: 'shopify', providerAccountRef: SHOP, eventId, topic: 'orders/paid', body: roundBody })));
      expect(rs.filter(r => r.status === 'ACCEPTED')).toHaveLength(1);
      expect(rs.filter(r => r.status === 'DUPLICATE')).toHaveLength(n - 1);
      expect(await count(tenantId, eventId)).toEqual([{ status: 'ACCEPTED', n: '1' }]);
    }
  });

  it('concurrent conflicting bodies: exactly 1 ACCEPTED, others CONFLICT/DUPLICATE, quarantine rows recorded', async () => {
    const { tenantId } = await freshBrand(pool, 'inbx'); const scope = { tenantId };
    const bodies = [0, 1, 2].map(i => Buffer.from(JSON.stringify({ v: i })));
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => ingest(pool, scope, { provider: 'shopify', providerAccountRef: SHOP, eventId: 'ev-mix', topic: 'orders/paid', body: bodies[i % 3]! })));
    expect(rs.filter(r => r.status === 'ACCEPTED')).toHaveLength(1);
    const acceptedHash = rs.find(r => r.status === 'ACCEPTED')!.bodySha256;
    for (const r of rs) {
      if (r.bodySha256 === acceptedHash) expect(['ACCEPTED', 'DUPLICATE']).toContain(r.status);
      else expect(['CONFLICT', 'DUPLICATE']).toContain(r.status); // later redeliveries of an already-quarantined body are DUPLICATE
    }
    for (const h of new Set(rs.map(r => r.bodySha256))) if (h !== acceptedHash) expect(rs.some(r => r.bodySha256 === h && r.status === 'CONFLICT')).toBe(true);
    const rows = await count(tenantId, 'ev-mix');
    expect(rows.find(x => x.status === 'ACCEPTED')!.n).toBe('1');
    expect(rows.find(x => x.status === 'QUARANTINED')!.n).toBe('2');
  });

  it('conflicting body -> CONFLICT + QUARANTINED row; redelivery of either is stable', async () => {
    const { tenantId } = await freshBrand(pool, 'inbq'); const scope = { tenantId };
    const base = { provider: 'shopify', providerAccountRef: SHOP, eventId: 'ev-c', topic: 'orders/paid' };
    const b2 = Buffer.from(JSON.stringify({ id: 1, total: '999.00' }));
    await ingest(pool, scope, { ...base, body });
    const c = await ingest(pool, scope, { ...base, body: b2 });
    expect(c.status).toBe('CONFLICT');
    expect((await ingest(pool, scope, { ...base, body: b2 })).status).toBe('DUPLICATE');
    expect((await ingest(pool, scope, { ...base, body })).status).toBe('DUPLICATE');
    const rows = await withScope(pool, scope, async cl => (await cl.query<{ status: string; reason: string | null; body: Buffer }>(`SELECT status, reason, body FROM oge.inbox WHERE event_id='ev-c' ORDER BY id`)).rows);
    expect(rows.map(r => r.status)).toEqual(['ACCEPTED', 'QUARANTINED']);
    expect(rows[1]!.reason).toMatch(/different body/);
    expect(rows[1]!.body.equals(b2)).toBe(true);
  });

  it('duplicate JSON keys / invalid JSON / invalid UTF-8 -> quarantined with reason', async () => {
    const { tenantId } = await freshBrand(pool, 'inbj'); const scope = { tenantId };
    const cases: [string, Buffer][] = [
      ['dup', Buffer.from('{"id":1,"id":2}')], ['bad', Buffer.from('{"id":')], ['utf8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]];
    for (const [id, b] of cases) {
      const r = await ingest(pool, scope, { provider: 'shopify', providerAccountRef: SHOP, eventId: `ev-${id}`, topic: 'orders/paid', body: b });
      expect(r.status).toBe('QUARANTINED'); expect(r.reason).toBeTruthy();
      expect((await ingest(pool, scope, { provider: 'shopify', providerAccountRef: SHOP, eventId: `ev-${id}`, topic: 'orders/paid', body: b })).status).toBe('QUARANTINED');
      expect(await count(tenantId, `ev-${id}`)).toEqual([{ status: 'QUARANTINED', n: '1' }]);
    }
    const dup = await withScope(pool, scope, async c => (await c.query<{ reason: string }>(`SELECT reason FROM oge.inbox WHERE event_id='ev-dup'`)).rows[0]!);
    expect(dup.reason).toMatch(/duplicate key/);
  });

  it('input validation', async () => {
    const { tenantId } = await freshBrand(pool, 'inbv');
    await expect(ingest(pool, { tenantId }, { provider: 'shopify', providerAccountRef: SHOP, eventId: 'x', topic: 't', body: '{}' as unknown as Buffer })).rejects.toThrow();
    await expect(ingest(pool, { tenantId }, { provider: '', providerAccountRef: SHOP, eventId: 'x', topic: 't', body })).rejects.toThrow();
  });

  it('tenant isolation: same event id in two tenants is independent; no cross-tenant visibility', async () => {
    const A = await freshBrand(pool, 'iso-a'), B = await freshBrand(pool, 'iso-b');
    const base = { provider: 'shopify', providerAccountRef: SHOP, eventId: 'ev-iso', topic: 'orders/paid' };
    expect((await ingest(pool, { tenantId: A.tenantId }, { ...base, body })).status).toBe('ACCEPTED');
    expect((await ingest(pool, { tenantId: B.tenantId }, { ...base, body })).status).toBe('ACCEPTED');
    expect(await count(A.tenantId, 'ev-iso')).toEqual([{ status: 'ACCEPTED', n: '1' }]);
    const seenByB = await withScope(pool, { tenantId: B.tenantId }, async c => (await c.query('SELECT tenant_id FROM oge.inbox WHERE event_id=$1', ['ev-iso'])).rows);
    expect(seenByB).toHaveLength(1); expect(seenByB[0].tenant_id).toBe(B.tenantId);
    // cannot write a row for another tenant
    await expect(withScope(pool, { tenantId: B.tenantId }, c => c.query(
      `INSERT INTO oge.inbox(tenant_id, provider, provider_account_ref, event_id, topic, body_sha256, body, status) VALUES ($1,'x','x','x','x',repeat('a',64),'\\x00','ACCEPTED')`, [A.tenantId]))).rejects.toThrow();
    // app role cannot delete or update inbox
    await expect(withScope(pool, { tenantId: A.tenantId }, c => c.query('DELETE FROM oge.inbox'))).rejects.toThrow();
    await expect(withScope(pool, { tenantId: A.tenantId }, c => c.query(`UPDATE oge.inbox SET status='QUARANTINED'`))).rejects.toThrow();
  });

  it('receiveShopifyWebhook: verify + ingest end to end; bad signature never touches the inbox', async () => {
    const { tenantId } = await freshBrand(pool, 'e2e'); const scope = { tenantId };
    const h = hdrs(body);
    const o = { headers: h, rawBody: body, secret: SECRET, boundShopDomain: SHOP, now: () => NOW };
    expect(await receiveShopifyWebhook(pool, scope, o)).toMatchObject({ verified: true, ingest: { status: 'ACCEPTED' } });
    expect(await receiveShopifyWebhook(pool, scope, o)).toMatchObject({ verified: true, ingest: { status: 'DUPLICATE' } });
    const bad = hdrs(body, { 'x-shopify-hmac-sha256': mac(body, 'wrong') });
    expect(await receiveShopifyWebhook(pool, scope, { ...o, headers: bad })).toEqual({ verified: false, reason: 'BAD_SIGNATURE' });
    expect(await count(tenantId, bad['x-shopify-event-id'] as string)).toEqual([]);
    expect(await receiveShopifyWebhook(pool, scope, { ...o, headers: hdrs(body, { 'x-shopify-triggered-at': '2020-01-01T00:00:00Z' }) })).toEqual({ verified: false, reason: 'REPLAY_WINDOW' });
  });
});

describe('review #5: signed body replayed under a new unsigned event id', () => {
  it('is not accepted twice', async () => {
    const { ingest: ing } = await import('../../infrastructure/queues/inbox.js');
    const { appPool: ap, freshBrand: fb } = await import('../helpers/db.js');
    const p = ap(2); const s = await fb(p, 'inbox-replay');
    try {
      const body = Buffer.from(JSON.stringify({ id: 9001, total_price: '59.00' }));
      const T = { tenantId: s.tenantId }; // webhooks are tenant infrastructure; brand sessions have no inbox access (0007)
      const a = await ing(p, T, { provider: 'shopify', providerAccountRef: 'shop.myshopify.com', eventId: 'evt-1', topic: 'orders/paid', body });
      const b = await ing(p, T, { provider: 'shopify', providerAccountRef: 'shop.myshopify.com', eventId: 'evt-forged-2', topic: 'refunds/create', body });
      expect(a.status).toBe('ACCEPTED'); expect(b.status).toBe('DUPLICATE'); expect(b.reason).toBe('body_replay');
    } finally { await p.end(); }
  });
});
