/**
 * Meta (Facebook Page / Instagram) webhook verification (Extension 001; docs/research/facebook-graph-api.md §13).
 * - Subscription GET: hub.mode=subscribe + hub.verify_token (constant-time compare) → echo hub.challenge.
 * - Delivery POST: X-Hub-Signature-256: "sha256=<hex>" = HMAC-SHA256(app secret, RAW body bytes). (Docs say "SHA256 signature
 *   using the payload and your App Secret"; HMAC over the raw bytes is the documented sample implementation — we verify the
 *   raw Buffer, never re-serialized JSON.)
 * - Meta sends no event id and no signed timestamp, and retries for up to 36 h → dedupe = body hash (inbox), replay window
 *   on every entry[].time, and every entry must belong to the bound Page/IG account (no cross-account injection).
 */
import crypto from 'node:crypto';
import type { Pool, Scope } from '../../infrastructure/database/db.js';
import { ingest, sha256Hex, type IngestResult } from '../../infrastructure/queues/inbox.js';

export type MetaVerifyFailure = 'MISSING_SECRET' | 'BODY_NOT_BUFFER' | 'MISSING_HEADER' | 'DUPLICATE_HEADER' | 'MALFORMED_SIGNATURE' | 'BAD_SIGNATURE'
  | 'BAD_JSON' | 'BAD_OBJECT' | 'ACCOUNT_NOT_BOUND' | 'BAD_TIMESTAMP' | 'REPLAY_WINDOW' | 'FIELD_NOT_ALLOWED';
export interface MetaVerified { object: 'page' | 'instagram'; accountId: string; fields: string[]; eventId: string; oldestEntryAt: Date }
export type MetaVerifyResult = ({ ok: true } & MetaVerified) | { ok: false; reason: MetaVerifyFailure };

export const META_ALLOWED_FIELDS: readonly string[] = ['feed', 'videos', 'mention', 'comments', 'live_videos', 'live_comments'];
export const META_REPLAY_WINDOW_MS = 36 * 3600_000 + 15 * 60_000; // Meta retries up to 36 h

export function verifySubscription(q: Record<string, string | string[] | undefined>, verifyToken: string): { ok: true; challenge: string } | { ok: false } {
  const s = (k: string) => (typeof q[k] === 'string' ? (q[k] as string) : undefined);
  const mode = s('hub.mode'), tok = s('hub.verify_token'), ch = s('hub.challenge');
  if (mode !== 'subscribe' || !tok || !ch || !verifyToken || !/^[A-Za-z0-9_-]{1,128}$/.test(ch)) return { ok: false };
  const a = crypto.createHash('sha256').update(tok).digest(), b = crypto.createHash('sha256').update(verifyToken).digest();
  return crypto.timingSafeEqual(a, b) ? { ok: true, challenge: ch } : { ok: false };
}

export function verifyMetaWebhook(o: { headers: Record<string, string | string[] | undefined>; rawBody: Buffer; appSecret: string | Buffer;
  boundAccountId: string; allowedFields?: readonly string[]; replayWindowMs?: number; now?: () => Date }): MetaVerifyResult {
  if (!o.appSecret || o.appSecret.length === 0) return { ok: false, reason: 'MISSING_SECRET' };
  if (!Buffer.isBuffer(o.rawBody)) return { ok: false, reason: 'BODY_NOT_BUFFER' };
  const keys = Object.keys(o.headers).filter(k => k.toLowerCase() === 'x-hub-signature-256');
  if (keys.length === 0) return { ok: false, reason: 'MISSING_HEADER' };
  const raw = o.headers[keys[0]!];
  if (keys.length > 1 || Array.isArray(raw) || typeof raw !== 'string' || raw.includes(',')) return { ok: false, reason: 'DUPLICATE_HEADER' };
  const m = /^sha256=([0-9a-f]{64})$/.exec(raw.trim());
  if (!m) return { ok: false, reason: 'MALFORMED_SIGNATURE' };
  const given = Buffer.from(m[1]!, 'hex'), expected = crypto.createHmac('sha256', o.appSecret).update(o.rawBody).digest();
  if (!crypto.timingSafeEqual(given, expected)) return { ok: false, reason: 'BAD_SIGNATURE' };
  // Authenticated from here on.
  let j: { object?: unknown; entry?: { id?: unknown; time?: unknown; changes?: { field?: unknown }[] }[] };
  try { j = JSON.parse(o.rawBody.toString('utf8')); } catch { return { ok: false, reason: 'BAD_JSON' }; }
  if ((j.object !== 'page' && j.object !== 'instagram') || !Array.isArray(j.entry) || j.entry.length === 0) return { ok: false, reason: 'BAD_OBJECT' };
  const now = (o.now ?? (() => new Date()))().getTime(), win = o.replayWindowMs ?? META_REPLAY_WINDOW_MS;
  const allowed = o.allowedFields ?? META_ALLOWED_FIELDS; const fields = new Set<string>(); let oldest = Infinity;
  for (const e of j.entry) {
    if (String(e.id) !== o.boundAccountId) return { ok: false, reason: 'ACCOUNT_NOT_BOUND' };
    const t = typeof e.time === 'number' ? (e.time > 1e12 ? e.time : e.time * 1000) : NaN; // seconds (docs) or ms
    if (!Number.isFinite(t)) return { ok: false, reason: 'BAD_TIMESTAMP' };
    if (t > now + 5 * 60_000 || now - t > win) return { ok: false, reason: 'REPLAY_WINDOW' };
    oldest = Math.min(oldest, t);
    for (const ch of e.changes ?? []) { const f = String(ch.field); if (!allowed.includes(f)) return { ok: false, reason: 'FIELD_NOT_ALLOWED' }; fields.add(f); }
  }
  return { ok: true, object: j.object, accountId: o.boundAccountId, fields: [...fields].sort(), eventId: `body:${sha256Hex(o.rawBody)}`, oldestEntryAt: new Date(oldest) };
}

/** Verify + durable inbox ingest (dedupe/quarantine semantics shared with Shopify). Unverified bodies are never stored. */
export async function receiveMetaWebhook(pool: Pool, scope: Scope, o: Parameters<typeof verifyMetaWebhook>[0]): Promise<{ verify: MetaVerifyResult; ingest?: IngestResult }> {
  const v = verifyMetaWebhook(o);
  if (!v.ok) return { verify: v };
  const r = await ingest(pool, scope, { provider: v.object === 'page' ? 'facebook' : 'instagram', providerAccountRef: v.accountId, eventId: v.eventId, topic: v.fields.join(',') || 'none', body: o.rawBody });
  return { verify: v, ingest: r };
}
