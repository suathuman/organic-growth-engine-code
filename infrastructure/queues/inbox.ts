/**
 * Inbound event inbox (spec §3.2). Race-safe via INSERT .. ON CONFLICT DO NOTHING against
 * UNIQUE(tenant,provider,account,event,body_sha256) and the partial unique index inbox_one_accepted.
 *  - first delivery            -> ACCEPTED
 *  - same event id + same body -> DUPLICATE (no new row)
 *  - same event id + new body  -> row QUARANTINED (reason recorded), result CONFLICT
 *  - body is not valid UTF-8 / strict JSON (duplicate keys etc.) -> row QUARANTINED, result QUARANTINED
 * Known limitation: if the FIRST body for an event id was quarantined as malformed, a later well-formed body for
 * the same id is ACCEPTED (no accepted row exists yet); callers wanting stricter behavior can check quarantine rows.
 */
import crypto from 'node:crypto';
import { withScope, type Pool, type Scope } from '../database/db.js';
import { parseStrict } from '../../libraries/canonical/canonical-json.js';

export const MAX_BODY_BYTES = 5 * 1024 * 1024;
export type IngestStatus = 'ACCEPTED' | 'DUPLICATE' | 'CONFLICT' | 'QUARANTINED';
export interface IngestInput { provider: string; providerAccountRef: string; eventId: string; topic: string; body: Buffer }
export interface IngestResult { status: IngestStatus; inboxId?: number; reason?: string; bodySha256: string }
export class InboxError extends Error { constructor(m: string) { super(m); this.name = 'InboxError'; } }

export const sha256Hex = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');

function req(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 512) throw new InboxError(`${what} must be a non-empty string (<=512)`);
  return v;
}

export async function ingest(pool: Pool, scope: Scope, i: IngestInput): Promise<IngestResult> {
  const provider = req(i.provider, 'provider'), account = req(i.providerAccountRef, 'providerAccountRef');
  const eventId = req(i.eventId, 'eventId'), topic = req(i.topic, 'topic');
  if (!Buffer.isBuffer(i.body)) throw new InboxError('body must be a Buffer (raw bytes)');
  if (i.body.length > MAX_BODY_BYTES) throw new InboxError('body too large');
  const hash = sha256Hex(i.body);

  let parseError: string | null = null;
  try { parseStrict(new TextDecoder('utf-8', { fatal: true }).decode(i.body)); }
  catch (e) { parseError = `invalid body: ${(e as Error).message}`.slice(0, 500); }

  const INS = `INSERT INTO oge.inbox(tenant_id, provider, provider_account_ref, event_id, topic, body_sha256, body, status, reason)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`;

  return withScope(pool, scope, async c => {
    const ins = (status: string, reason: string | null) => c.query<{ id: string }>(INS, [scope.tenantId, provider, account, eventId, topic, hash, i.body, status, reason]);
    if (parseError) {
      const r = await ins('QUARANTINED', parseError);
      return { status: 'QUARANTINED', inboxId: r.rows[0] ? Number(r.rows[0].id) : undefined, reason: parseError, bodySha256: hash };
    }
    const a = await ins('ACCEPTED', null);
    if (a.rows[0]) return { status: 'ACCEPTED', inboxId: Number(a.rows[0].id), bodySha256: hash };
    // Conflict: a row for (event) exists (or a concurrent tx just committed it). New statement => fresh snapshot.
    const same = await c.query<{ id: string }>(
      `SELECT id FROM oge.inbox WHERE tenant_id=$1 AND provider=$2 AND provider_account_ref=$3 AND event_id=$4 AND body_sha256=$5`, [scope.tenantId, provider, account, eventId, hash]);
    if (same.rows[0]) return { status: 'DUPLICATE', inboxId: Number(same.rows[0].id), bodySha256: hash };
    // Review #5: the HMAC covers only the body; event-id/topic headers are unsigned. The same signed body re-sent under a
    // new event id is a replay, not a new event.
    const body = await c.query<{ id: string }>(`SELECT id FROM oge.inbox WHERE tenant_id=$1 AND provider=$2 AND provider_account_ref=$3 AND body_sha256=$4 AND status='ACCEPTED'`,
      [scope.tenantId, provider, account, hash]);
    if (body.rows[0]) { const q = await ins('QUARANTINED', 'signed body replayed under different event id/topic'); return { status: 'DUPLICATE', inboxId: q.rows[0] ? Number(q.rows[0].id) : Number(body.rows[0].id), reason: 'body_replay', bodySha256: hash }; }
    const reason = 'event id reused with different body';
    const q = await ins('QUARANTINED', reason);
    return { status: 'CONFLICT', inboxId: q.rows[0] ? Number(q.rows[0].id) : undefined, reason, bodySha256: hash };
  });
}
