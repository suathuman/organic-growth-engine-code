/**
 * HTTP-facing entry for Meta comment webhooks: pre-auth account resolution (ids only) -> HMAC + account-binding + replay checks
 * (verifyMetaWebhook) -> durable inbox (dedupe by body hash) -> normalised community events (brand-scoped, misroute => quarantine).
 */
import crypto from 'node:crypto';
import type { Pool } from '../../infrastructure/database/db.js';
import { ingestEvents, type IngestStats } from '../../engines/community/ingest.js';
import { verifyMetaWebhook, type MetaVerifyFailure } from './webhook.js';
import { ingest as inboxIngest } from '../../infrastructure/queues/inbox.js';
import { parseMetaCommentWebhook, parseMetaMessagingWebhook } from './community-graph.js';
import { handleInbound, type InboundResult } from '../../engines/community/dm.js';

export type CommunityWebhookResult = { status: 'accepted'; stats: IngestStats; duplicate: boolean } | { status: 'rejected'; reason: MetaVerifyFailure | 'UNKNOWN_ACCOUNT' | 'AMBIGUOUS_ACCOUNT' | 'BAD_PAYLOAD' };
export async function receiveCommunityWebhook(pool: Pool, o: { rawBody: Buffer; headers: Record<string, string | string[] | undefined>; appSecret: string; pepper: string; now?: () => Date; platformHint?: 'facebook' | 'instagram' }): Promise<CommunityWebhookResult> {
  let j: { object?: string; entry?: { id?: string }[] };
  try { j = JSON.parse(o.rawBody.toString('utf8')); } catch { return { status: 'rejected', reason: 'BAD_JSON' }; }
  const platform = j.object === 'instagram' ? 'instagram' : j.object === 'page' ? 'facebook' : null; const subject = String(j.entry?.[0]?.id ?? '');
  if (!platform || !subject) return { status: 'rejected', reason: 'BAD_OBJECT' };
  const rows = (await pool.query(`SELECT account_id, tenant_id, brand_id FROM oge.resolve_meta_account($1,$2)`, [platform, subject])).rows;   // ids only; the HMAC below authenticates
  if (rows.length === 0) return { status: 'rejected', reason: 'UNKNOWN_ACCOUNT' };
  if (rows.length > 1) return { status: 'rejected', reason: 'AMBIGUOUS_ACCOUNT' };
  const { tenant_id: tenantId, brand_id: brandId } = rows[0];
  const v = verifyMetaWebhook({ headers: o.headers, rawBody: o.rawBody, appSecret: o.appSecret, boundAccountId: subject, ...(o.now && { now: o.now }) });
  if (!v.ok) return { status: 'rejected', reason: v.reason };
  const ib = await inboxIngest(pool, { tenantId }, { provider: platform, providerAccountRef: subject, eventId: v.eventId, topic: v.fields.join(',') || 'none', body: o.rawBody });
  if (ib.status === 'DUPLICATE') return { status: 'accepted', stats: { inserted: 0, duplicates: 0, quarantined: 0, removed: 0, own: 0, edited: 0, ignoredDuplicateContent: 0 }, duplicate: true };
  if (ib.status !== 'ACCEPTED') return { status: 'rejected', reason: 'BAD_PAYLOAD' };
  const events = parseMetaCommentWebhook(j, platform);
  const stats = await ingestEvents(pool, { tenantId, brandId }, events, { pepper: o.pepper, ...(o.now && { now: o.now }) });
  return { status: 'accepted', stats, duplicate: false };
}

/**
 * Inbound DMs (IG `messages` / Messenger `messages`, `messaging_postbacks`; entry[].messaging[]) for the comment→DM follow-ups (engines/community/dm.ts).
 * BEHIND A FLAG: `inboundMessaging` must be true (runtime wiring) AND the account's policy must have messaging_enabled (operator) — otherwise the
 * body is authenticated and acknowledged but nothing is stored. Same HMAC + account binding + replay window + durable inbox dedupe as comments.
 */
/** Deterministic redaction of a messaging webhook body for the inbox (same body => same redaction => inbox dedupe still works). */
export function redactMessagingBody(j: unknown, pepper: string): Buffer {
  const h = (s: unknown) => `h:${crypto.createHmac('sha256', pepper).update(String(s ?? '')).digest('hex').slice(0, 24)}`;
  const b = j as { object?: string; entry?: Array<{ id?: unknown; time?: unknown; messaging?: any[] }> };
  return Buffer.from(JSON.stringify({ object: b.object, entry: (b.entry ?? []).map(e => ({ id: e.id, time: e.time, messaging: (e.messaging ?? []).map(m => ({
    sender: { id: h(m?.sender?.id) }, recipient: m?.recipient, timestamp: m?.timestamp,
    ...(m?.message && { message: { mid: m.message.mid, is_echo: m.message.is_echo === true, text_sha256: crypto.createHash('sha256').update(String(m.message.text ?? '')).digest('hex') } }),
    ...(m?.postback && { postback: { mid: m.postback.mid, payload: typeof m.postback.payload === 'string' ? m.postback.payload.slice(0, 64) : null } }) })) })) }), 'utf8');
}
export type MessagingWebhookResult = { status: 'accepted'; recorded: number; duplicate: boolean; results: InboundResult[] } | { status: 'ignored'; reason: 'FLAG_OFF' } | { status: 'rejected'; reason: MetaVerifyFailure | 'UNKNOWN_ACCOUNT' | 'AMBIGUOUS_ACCOUNT' | 'BAD_PAYLOAD' };
export async function receiveMessagingWebhook(pool: Pool, o: { rawBody: Buffer; headers: Record<string, string | string[] | undefined>; appSecret: string; pepper: string; inboundMessaging: boolean; now?: () => Date }): Promise<MessagingWebhookResult> {
  let j: { object?: string; entry?: { id?: string }[] };
  try { j = JSON.parse(o.rawBody.toString('utf8')); } catch { return { status: 'rejected', reason: 'BAD_JSON' }; }
  const platform = j.object === 'instagram' ? 'instagram' : j.object === 'page' ? 'facebook' : null; const subject = String(j.entry?.[0]?.id ?? '');
  if (!platform || !subject) return { status: 'rejected', reason: 'BAD_OBJECT' };
  const rows = (await pool.query(`SELECT account_id, tenant_id, brand_id FROM oge.resolve_meta_account($1,$2)`, [platform, subject])).rows;
  if (rows.length === 0) return { status: 'rejected', reason: 'UNKNOWN_ACCOUNT' };
  if (rows.length > 1) return { status: 'rejected', reason: 'AMBIGUOUS_ACCOUNT' };
  const { tenant_id: tenantId, brand_id: brandId } = rows[0];
  const v = verifyMetaWebhook({ headers: o.headers, rawBody: o.rawBody, appSecret: o.appSecret, boundAccountId: subject, ...(o.now && { now: o.now }) });
  if (!v.ok) return { status: 'rejected', reason: v.reason };
  if (!o.inboundMessaging) return { status: 'ignored', reason: 'FLAG_OFF' };
  // the durable inbox keeps a REDACTED copy (no message text, no raw sender id): DM text may be special-category data and is never stored
  const ib = await inboxIngest(pool, { tenantId }, { provider: platform, providerAccountRef: subject, eventId: v.eventId, topic: 'messages', body: redactMessagingBody(j, o.pepper) });
  if (ib.status === 'DUPLICATE') return { status: 'accepted', recorded: 0, duplicate: true, results: [] };
  if (ib.status !== 'ACCEPTED') return { status: 'rejected', reason: 'BAD_PAYLOAD' };
  const results: InboundResult[] = [];
  for (const m of parseMetaMessagingWebhook(j, platform)) results.push(await handleInbound(pool, { tenantId, brandId }, m, { pepper: o.pepper, ...(o.now && { now: o.now }) }));
  return { status: 'accepted', recorded: results.filter(r => r.status === 'recorded').length, duplicate: false, results };
}
