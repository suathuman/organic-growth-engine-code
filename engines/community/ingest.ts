/**
 * Community event ingestion: webhook and poll events -> normalised oge.community_events.
 *  - routing: the event's account must be one of THIS brand's usable accounts, else the event is QUARANTINED (never triaged);
 *  - dedup: provider ids (unique key) + content hash (same author/post/text re-posted under another id is IGNORED);
 *  - out-of-order: removal tombstones win over late "add"s, edits only apply while nothing was done, replies may precede parents;
 *  - own replies echoed back by the provider are flagged is_own and never triaged (loop protection) + used to confirm ambiguous sends;
 *  - PII: only a keyed author hash is stored (never ids/handles/names); text is normalised and capped.
 */
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { authorHash, contentHash, normalizeText, sha256 } from './text.js';
import type { RawCommunityEvent } from './types.js';

export const USABLE_ACCOUNT = ['OAUTH_CONNECTED', 'PROFILE_VERIFIED', 'READY_FOR_PILOT', 'ACTIVE'];
export interface IngestStats { inserted: number; duplicates: number; quarantined: number; removed: number; own: number; edited: number; ignoredDuplicateContent: number }
export interface BrandScope { tenantId: string; brandId: string }

export async function ingestEvents(pool: Pool, scope: BrandScope, events: RawCommunityEvent[], o: { pepper: string; now?: () => Date }): Promise<IngestStats> {
  const st: IngestStats = { inserted: 0, duplicates: 0, quarantined: 0, removed: 0, own: 0, edited: 0, ignoredDuplicateContent: 0 };
  if (!o.pepper) throw new Error('author-hash pepper required');
  for (const ev of events) await withScope(pool, scope, c => ingestOne(c, scope, ev, o, st));
  return st;
}

async function ingestOne(c: Client, scope: BrandScope, ev: RawCommunityEvent, o: { pepper: string; now?: () => Date }, st: IngestStats) {
  const text = normalizeText(ev.text); const th = contentHash(text);
  const acct = (await c.query(`SELECT id FROM oge.account_registry WHERE brand_id=$1 AND platform=$2 AND provider_subject_id=$3 AND status = ANY($4)`, [scope.brandId, ev.platform, ev.accountRef, USABLE_ACCOUNT])).rows[0];
  const own = ev.fromSelf === true || (ev.authorId !== null && ev.authorId === ev.accountRef);
  const ah = own ? null : authorHash(o.pepper, scope.brandId, ev.platform, ev.authorId);
  const thread = ev.threadRef ?? ev.parentRef ?? ev.providerEventId;
  const key = [scope.tenantId, scope.brandId, ev.platform, ev.accountRef, ev.providerEventId];
  const existing = (await c.query(`SELECT id, state, text_sha256, revision FROM oge.community_events WHERE tenant_id=$1 AND brand_id=$2 AND platform=$3 AND account_ref=$4 AND provider_event_id=$5 FOR UPDATE`, key)).rows[0];

  if (ev.removed) {                                         // removal: tombstone (also for never-seen ids so a late "add" cannot resurrect it)
    if (existing) { if (existing.state !== 'REMOVED') { await c.query(`UPDATE oge.community_events SET state='REMOVED' WHERE id=$1 AND state <> 'QUARANTINED'`, [existing.id]); st.removed++; } else st.duplicates++; return; }
    if (acct) { await c.query(`INSERT INTO oge.community_events(tenant_id, brand_id, account_id, platform, account_ref, provider_event_id, post_ref, parent_ref, thread_ref, text, text_sha256, source, event_at, state) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'',$10,$11,$12,'REMOVED') ON CONFLICT DO NOTHING`,
      [scope.tenantId, scope.brandId, acct.id, ev.platform, ev.accountRef, ev.providerEventId, ev.postRef, ev.parentRef, thread, sha256(''), ev.source, ev.eventAt]); st.removed++; }
    return;
  }
  if (existing) {
    if (existing.state === 'REMOVED') { st.duplicates++; return; }
    if (existing.text_sha256 !== th && ['NEW', 'CLASSIFIED'].includes(existing.state)) {   // edit before anything was done: re-classify; after a decision the edit is ignored
      await c.query(`UPDATE oge.community_events SET text=$2, text_sha256=$3, revision=revision+1, state='NEW', labels='{}', primary_class=NULL, confidence_bp=NULL, classified_at=NULL WHERE id=$1`, [existing.id, text, th]); st.edited++; return;
    }
    st.duplicates++; return;
  }
  if (!acct) {                                              // misrouted: the account is not one of this brand's usable accounts
    await c.query(`INSERT INTO oge.community_events(tenant_id, brand_id, account_id, platform, account_ref, provider_event_id, post_ref, parent_ref, thread_ref, author_hash, text, text_sha256, source, event_at, state, quarantine_reason)
      VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'QUARANTINED','account_not_in_brand') ON CONFLICT DO NOTHING`,
      [scope.tenantId, scope.brandId, ev.platform, ev.accountRef, ev.providerEventId, ev.postRef, ev.parentRef, thread, ah, text, th, ev.source, ev.eventAt]);
    st.quarantined++; return;
  }
  // acceptance G8: a comment on ANOTHER account's post (e.g. another brand's publication) delivered under this account id must never
  // be answered. Ownership lookup is tenant-wide via a narrow definer function (brand sessions cannot see other brands' rows).
  // Unknown posts (organic posts made outside OGE) stay answerable under the normal policy.
  if (ev.postRef) {
    // 0035 (M2): the lookup answers only mine / other / unknown for OUR account; no other account's id ever leaves the database.
    const owner = (await c.query(`SELECT oge.post_ownership($1, $2, $3) AS o`, [ev.platform, ev.postRef, acct.id])).rows[0]?.o as 'mine' | 'other' | 'unknown' | undefined;
    if (owner === 'other') {
      await c.query(`INSERT INTO oge.community_events(tenant_id, brand_id, account_id, platform, account_ref, provider_event_id, post_ref, parent_ref, thread_ref, author_hash, text, text_sha256, source, event_at, state, quarantine_reason)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'QUARANTINED','post_of_another_account') ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.brandId, acct.id, ev.platform, ev.accountRef, ev.providerEventId, ev.postRef, ev.parentRef, thread, ah, text, th, ev.source, ev.eventAt]);
      st.quarantined++; return;
    }
  }
  let state = 'NEW';
  if (own) state = 'IGNORED';
  else if (ah && text) {                                    // identical text by the same author on the same post within 24h under another id => no second answer
    const dup = (await c.query(`SELECT 1 FROM oge.community_events WHERE tenant_id=$1 AND brand_id=$2 AND platform=$3 AND author_hash=$4 AND post_ref IS NOT DISTINCT FROM $5 AND text_sha256=$6 AND provider_event_id <> $7 AND received_at > now() - interval '24 hours' LIMIT 1`, [scope.tenantId, scope.brandId, ev.platform, ah, ev.postRef, th, ev.providerEventId])).rowCount;
    if (dup) { state = 'IGNORED'; st.ignoredDuplicateContent++; }
  }
  const r = await c.query(`INSERT INTO oge.community_events(tenant_id, brand_id, account_id, platform, account_ref, provider_event_id, post_ref, parent_ref, thread_ref, author_hash, is_own, text, text_sha256, source, event_at, state, signals)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT DO NOTHING RETURNING id`,
    [scope.tenantId, scope.brandId, acct.id, ev.platform, ev.accountRef, ev.providerEventId, ev.postRef, ev.parentRef, thread, ah, own, text, th, ev.source, ev.eventAt, state, JSON.stringify(ev.surface === 'live' ? { surface: 'live' } : {})]);
  if (!r.rowCount) { st.duplicates++; return; }
  st.inserted++;
  if (own) {
    st.own++;
    // our reply echoed back: confirms an ambiguous send (matched by target comment + normalised text hash) — evidence the effect happened exactly once
    if (ev.parentRef || ev.threadRef) {
      const cands = (await c.query(`SELECT d.id, d.reply_text, d.outbox_key FROM oge.community_decisions d JOIN oge.community_events e ON e.tenant_id=d.tenant_id AND e.brand_id=d.brand_id AND e.id=d.event_id
        WHERE d.brand_id=$1 AND d.account_id=$2 AND d.state='UNKNOWN_REMOTE' AND e.platform=$3 AND e.provider_event_id = ANY($4)`, [scope.brandId, acct.id, ev.platform, [ev.parentRef, ev.threadRef].filter(Boolean)])).rows;
      for (const d of cands) if (contentHash(d.reply_text ?? '') === th) {
        await c.query(`UPDATE oge.community_decisions SET state='SENT', remote_id=$2 WHERE id=$1 AND state='UNKNOWN_REMOTE'`, [d.id, ev.providerEventId]);
        await c.query(`UPDATE oge.outbox SET state='VERIFIED', remote_id=$3 WHERE tenant_id=$1 AND logical_effect_key=$2 AND state='UNKNOWN_REMOTE'`, [scope.tenantId, d.outbox_key, ev.providerEventId]);
      }
    }
  }
}
