/**
 * GDPR retention for community data (market: global incl. EEA/UK; comment→DM research 2026-12-02 §6, §9.11). Redaction by UPDATE (the app role
 * has no DELETE; identities/hashes are immutable by trigger). What is kept: pseudonymous hashes, classes, decisions, counters (no free text).
 *  - comment text: blanked after `commentTextDays` (default 90; FAQ mining reads 60 days);
 *  - sensitive comment text (medical / safety): blanked once its escalation is closed, at the latest after `sensitiveTextDays` (default 30);
 *  - DM threads: the raw platform user id is erased `refGraceHours` (default 48) after the 24h window closed (or after creation if it never opened);
 *  - our own outbound DM text: blanked after `dmTextDays` (default 30; the hash stays). Inbound DM text is never stored (dm.ts).
 * Idempotent; returns counts for the evidence log.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';

export interface RetentionOptions { now?: () => Date; commentTextDays?: number; sensitiveTextDays?: number; refGraceHours?: number; dmTextDays?: number }
export interface RetentionStats { commentText: number; sensitiveText: number; dmRefs: number; dmText: number }

export async function purgeCommunityPersonalData(pool: Pool, scope: { tenantId: string; brandId: string }, o: RetentionOptions = {}): Promise<RetentionStats> {
  const now = (o.now ?? (() => new Date()))();
  const days = (n: number | undefined, d: number) => String(Math.max(1, Math.floor(n ?? d)));
  return withScope(pool, scope, async c => {
    // never blank a comment the engine still has to act on
    const open = `state NOT IN ('NEW','CLASSIFIED') AND NOT EXISTS (SELECT 1 FROM oge.community_decisions d WHERE d.event_id=e.id AND d.state IN ('PLANNED','QUEUED','UNKNOWN_REMOTE'))`;
    const sensitive = (await c.query(`UPDATE oge.community_events e SET text='' WHERE e.brand_id=$1 AND e.text <> '' AND e.labels && ARRAY['medical_legal_sensitive','safety_concern']::text[] AND ${open}
        AND (e.received_at < $2::timestamptz - ($3 || ' days')::interval
             OR (EXISTS (SELECT 1 FROM oge.community_escalations x WHERE x.event_id=e.id) AND NOT EXISTS (SELECT 1 FROM oge.community_escalations x WHERE x.event_id=e.id AND x.state='OPEN')))`,
      [scope.brandId, now, days(o.sensitiveTextDays, 30)])).rowCount ?? 0;
    const comments = (await c.query(`UPDATE oge.community_events e SET text='' WHERE e.brand_id=$1 AND e.text <> '' AND e.received_at < $2::timestamptz - ($3 || ' days')::interval AND ${open}`,
      [scope.brandId, now, days(o.commentTextDays, 90)])).rowCount ?? 0;
    const grace = `${Math.max(0, Math.floor(o.refGraceHours ?? 48))} hours`;
    const refs = (await c.query(`UPDATE oge.community_dm_threads SET recipient_ref=NULL, updated_at=now() WHERE brand_id=$1 AND recipient_ref IS NOT NULL
        AND coalesce(window_until, created_at) < $2::timestamptz - $3::interval`, [scope.brandId, now, grace])).rowCount ?? 0;
    const dmText = (await c.query(`UPDATE oge.community_dm_messages SET text=NULL, updated_at=now() WHERE brand_id=$1 AND direction='out' AND text IS NOT NULL AND state NOT IN ('PLANNED','QUEUED')
        AND at < $2::timestamptz - ($3 || ' days')::interval`, [scope.brandId, now, days(o.dmTextDays, 30)])).rowCount ?? 0;
    return { commentText: comments, sensitiveText: sensitive, dmRefs: refs, dmText };
  });
}
