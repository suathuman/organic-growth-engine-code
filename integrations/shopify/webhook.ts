/**
 * Shopify webhook verification (spec §14.1) per Shopify docs: X-Shopify-Hmac-Sha256 = base64(HMAC-SHA256(client secret, RAW body bytes)).
 * The secret is supplied by the caller (Keychain via readSecret) and is never logged or returned.
 * Failure reasons are fixed enum strings (no secret/body material).
 * Note: Shopify retries failed deliveries with the original X-Shopify-Triggered-At; with the default 5 min replay
 * window late retries are rejected by design (configurable via replayWindowMs).
 */
import crypto from 'node:crypto';
import type { Pool, Scope } from '../../infrastructure/database/db.js';
import { ingest, type IngestResult } from '../../infrastructure/queues/inbox.js';

export const ALLOWED_TOPICS: readonly string[] = ['orders/paid', 'orders/updated', 'orders/cancelled', 'refunds/create', 'orders/fulfilled'];
export const DEFAULT_REPLAY_WINDOW_MS = 5 * 60_000;

export type RawHeaders = Record<string, string | string[] | undefined>;
export type VerifyFailure =
  | 'MISSING_SECRET' | 'BODY_NOT_BUFFER' | 'MISSING_HEADER' | 'DUPLICATE_HEADER' | 'MALFORMED_HMAC' | 'BAD_SIGNATURE'
  | 'SHOP_NOT_BOUND' | 'TOPIC_NOT_ALLOWED' | 'BAD_TIMESTAMP' | 'REPLAY_WINDOW';
export interface VerifiedWebhook { shopDomain: string; topic: string; webhookId: string; eventId: string; triggeredAt: Date }
export type VerifyResult = ({ ok: true } & VerifiedWebhook) | { ok: false; reason: VerifyFailure; header?: string };

export interface VerifyOptions {
  headers: RawHeaders;
  rawBody: Buffer;
  secret: string | Buffer;
  boundShopDomain: string;
  allowedTopics?: readonly string[];
  replayWindowMs?: number;
  now?: () => Date;
}

/** Single-valued header: undefined/empty -> missing; array or comma-joined (Node merges duplicates) -> duplicate. */
function one(h: RawHeaders, name: string): { v?: string; fail?: VerifyFailure } {
  const lower = name.toLowerCase();
  const matches = Object.keys(h).filter(k => k.toLowerCase() === lower);
  if (matches.length > 1) return { fail: 'DUPLICATE_HEADER' };
  const raw = matches.length ? h[matches[0]!] : undefined;
  if (raw === undefined) return {};
  if (Array.isArray(raw)) return raw.length === 1 && !raw[0]!.includes(',') ? { v: raw[0]!.trim() || undefined } : { fail: 'DUPLICATE_HEADER' };
  if (raw.includes(',')) return { fail: 'DUPLICATE_HEADER' };
  return { v: raw.trim() || undefined };
}

export function verifyShopifyWebhook(o: VerifyOptions): VerifyResult {
  if (o.secret === undefined || o.secret === null || o.secret.length === 0) return { ok: false, reason: 'MISSING_SECRET' };
  if (!Buffer.isBuffer(o.rawBody)) return { ok: false, reason: 'BODY_NOT_BUFFER' };
  const g: Record<string, string> = {};
  for (const [key, required] of [['x-shopify-hmac-sha256', true], ['x-shopify-shop-domain', true], ['x-shopify-topic', true],
    ['x-shopify-triggered-at', true], ['x-shopify-webhook-id', true], ['x-shopify-event-id', false]] as const) {
    const r = one(o.headers, key);
    if (r.fail) return { ok: false, reason: r.fail, header: key };
    if (r.v === undefined) { if (required) return { ok: false, reason: 'MISSING_HEADER', header: key }; continue; }
    g[key] = r.v;
  }
  // Signature first: nothing else is trusted until the body is authenticated.
  const given = g['x-shopify-hmac-sha256']!;
  if (!/^[A-Za-z0-9+/]{43}=$/.test(given)) return { ok: false, reason: 'MALFORMED_HMAC' };
  const providedMac = Buffer.from(given, 'base64');
  const expected = crypto.createHmac('sha256', o.secret).update(o.rawBody).digest();
  if (providedMac.length !== expected.length || !crypto.timingSafeEqual(providedMac, expected)) return { ok: false, reason: 'BAD_SIGNATURE' };

  const shop = g['x-shopify-shop-domain']!.toLowerCase();
  if (typeof o.boundShopDomain !== 'string' || o.boundShopDomain.length === 0 || shop !== o.boundShopDomain.toLowerCase()) return { ok: false, reason: 'SHOP_NOT_BOUND' };
  const topic = g['x-shopify-topic']!;
  if (!(o.allowedTopics ?? ALLOWED_TOPICS).includes(topic)) return { ok: false, reason: 'TOPIC_NOT_ALLOWED' };

  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(g['x-shopify-triggered-at']!);
  if (!m) return { ok: false, reason: 'BAD_TIMESTAMP' };
  const ms = (m[2] ?? '').slice(0, 3).padEnd(3, '0'); // Shopify sends nanoseconds; keep ms
  const t = new Date(`${m[1]}.${ms}${m[3]}`);
  if (Number.isNaN(t.getTime())) return { ok: false, reason: 'BAD_TIMESTAMP' };
  const window = o.replayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
  const now = (o.now ?? (() => new Date()))();
  if (Math.abs(now.getTime() - t.getTime()) > window) return { ok: false, reason: 'REPLAY_WINDOW' };

  const webhookId = g['x-shopify-webhook-id']!;
  return { ok: true, shopDomain: shop, topic, webhookId, eventId: g['x-shopify-event-id'] ?? webhookId, triggeredAt: t };
}

export type ReceiveResult = { verified: false; reason: VerifyFailure } | { verified: true; ingest: IngestResult };

/** Verify then ingest into the inbox (provider 'shopify', account = shop domain, event id = Event-Id else Webhook-Id). */
export async function receiveShopifyWebhook(pool: Pool, scope: Scope, o: VerifyOptions): Promise<ReceiveResult> {
  const v = verifyShopifyWebhook(o);
  if (!v.ok) return { verified: false, reason: v.reason };
  const r = await ingest(pool, scope, { provider: 'shopify', providerAccountRef: v.shopDomain, eventId: v.eventId, topic: v.topic, body: o.rawBody });
  return { verified: true, ingest: r };
}
