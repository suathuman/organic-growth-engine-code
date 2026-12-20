/** Meta webhook verification: raw-body HMAC, single header, bound account, replay window, dedupe through the shared inbox. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import type { Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { receiveMetaWebhook, verifyMetaWebhook, verifySubscription } from '../../integrations/meta/webhook.js';

const SECRET = crypto.randomBytes(32).toString('hex'); const PAGE = '104857600123456';
const T0 = new Date('2026-11-28T12:00:00Z');
const body = (over: object = {}) => Buffer.from(JSON.stringify({ object: 'page', entry: [{ id: PAGE, time: Math.floor(T0.getTime() / 1000), changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', message: 'love it' } }] }], ...over }));
const sig = (b: Buffer, s = SECRET) => `sha256=${crypto.createHmac('sha256', s).update(b).digest('hex')}`;
const v = (b: Buffer, headers: Record<string, string | string[]> = { 'x-hub-signature-256': sig(b) }, now = T0) => verifyMetaWebhook({ headers, rawBody: b, appSecret: SECRET, boundAccountId: PAGE, now: () => now });

describe('verifyMetaWebhook', () => {
  it('valid delivery is accepted; event id is the body hash', () => {
    const r = v(body()); expect(r.ok).toBe(true);
    if (r.ok) { expect(r.fields).toEqual(['feed']); expect(r.eventId).toMatch(/^body:[0-9a-f]{64}$/); }
  });
  it.each([
    ['wrong secret', (b: Buffer) => ({ 'x-hub-signature-256': sig(b, 'other') }), 'BAD_SIGNATURE'],
    ['sha1 header only', (b: Buffer) => ({ 'x-hub-signature': `sha1=${crypto.createHmac('sha1', SECRET).update(b).digest('hex')}` }), 'MISSING_HEADER'],
    ['uppercase hex / malformed', () => ({ 'x-hub-signature-256': 'sha256=ABC' }), 'MALFORMED_SIGNATURE'],
    ['duplicate header', (b: Buffer) => ({ 'x-hub-signature-256': [sig(b), sig(b)] }), 'DUPLICATE_HEADER'],
  ])('%s → %s', (_n, h, reason) => { const b = body(); expect(v(b, h(b) as Record<string, string>)).toEqual({ ok: false, reason }); });
  it('re-serialized JSON (whitespace change) breaks the signature — raw bytes only', () => {
    const b = body(); const re = Buffer.from(JSON.stringify(JSON.parse(b.toString()), null, 1));
    expect(v(re, { 'x-hub-signature-256': sig(b) })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });
  it('signed delivery for ANOTHER Page is refused (cross-account injection)', () => {
    const b = body({ entry: [{ id: '999999999999', time: Math.floor(T0.getTime() / 1000), changes: [{ field: 'feed' }] }] });
    expect(v(b)).toEqual({ ok: false, reason: 'ACCOUNT_NOT_BOUND' });
  });
  it('stale (>36h) and future entries are refused; unknown field refused', () => {
    expect(v(body(), undefined, new Date(T0.getTime() + 37 * 3600_000))).toEqual({ ok: false, reason: 'REPLAY_WINDOW' });
    expect(v(body(), undefined, new Date(T0.getTime() - 3600_000))).toEqual({ ok: false, reason: 'REPLAY_WINDOW' });
    const b = body({ entry: [{ id: PAGE, time: Math.floor(T0.getTime() / 1000), changes: [{ field: 'leadgen' }] }] });
    expect(v(b)).toEqual({ ok: false, reason: 'FIELD_NOT_ALLOWED' });
  });
  it('subscription challenge: exact token only, challenge charset restricted', () => {
    expect(verifySubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok-1', 'hub.challenge': '12345' }, 'tok-1')).toEqual({ ok: true, challenge: '12345' });
    expect(verifySubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok-2', 'hub.challenge': '12345' }, 'tok-1')).toEqual({ ok: false });
    expect(verifySubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok-1', 'hub.challenge': '<script>' }, 'tok-1')).toEqual({ ok: false });
  });
});

describe('receiveMetaWebhook → shared inbox', () => {
  let pool: Pool;
  beforeAll(() => { pool = appPool(3); });
  afterAll(async () => { await pool.end(); });
  it('accepted once; a retry of the same body is a DUPLICATE; unverified bodies are never stored', async () => {
    const s = await freshBrand(pool, 'meta-wh'); const b = body();
    const o = { headers: { 'x-hub-signature-256': sig(b) }, rawBody: b, appSecret: SECRET, boundAccountId: PAGE, now: () => T0 };
    expect((await receiveMetaWebhook(pool, { tenantId: s.tenantId }, o)).ingest?.status).toBe('ACCEPTED');
    expect((await receiveMetaWebhook(pool, { tenantId: s.tenantId }, o)).ingest?.status).toBe('DUPLICATE');
    const bad = await receiveMetaWebhook(pool, { tenantId: s.tenantId }, { ...o, headers: { 'x-hub-signature-256': sig(b, 'x') } });
    expect(bad.ingest).toBeUndefined();
  });
});
