/**
 * Outbound community actions through the transactional outbox (oge.outbox) with exactly-once semantics:
 *  - the logical effect key is sha256(platform | account | target comment | action): ONE reply / ONE private reply / ONE hide per comment,
 *    independent of text, retries, workers or re-composition;
 *  - authorization (operator-granted policy, expiry, Guardian stops, per-account hourly/daily caps) and the outbox claim happen in the SAME
 *    transaction, under a row lock on the account's policy row (caps cannot be raced);
 *  - the facts of the reply are re-verified against the database right before sending (stale => recompose, never send);
 *  - the network call happens outside any transaction; an ambiguous outcome (timeout, 5xx, lost response) becomes UNKNOWN_REMOTE and is
 *    NEVER resent blindly: it is reconciled by reading back our own replies under the comment (or our echoed reply arriving via
 *    webhook/poll), and held for a human where no readback exists (private messages).
 */
import crypto from 'node:crypto';
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { activeStops } from '../../guardian/emergency-stop/stop.js';
import type { CommunityAdapter, SendOutcome } from './platform.js';
import { USABLE_ACCOUNT } from './ingest.js';
import { ROUTINE_CLASSES } from './policy.js';
import { contentHash } from './text.js';
import { verifyReply, type FactSet } from './verifier.js';
import { openDmThread } from './dm.js';
import type { Platform } from './types.js';
import { privateReplyEligible, privateReplyHourlyCeiling, type UnverifiedOptions } from './platform-rules.js';

export interface SendDeps { adapterFor(a: { platform: Platform; accountRef: string; accountId: string; tokenRef: string | null }): CommunityAdapter; now?: () => Date; staleInFlightMs?: number; absentGraceMs?: number; opts?: UnverifiedOptions;
  /** author-hash pepper: lets a sent private reply open the person's DM thread (only while community_policies.messaging_enabled) */ pepper?: string }
export type SendStatus = 'SENT' | 'ALREADY_SENT' | 'HELD' | 'BLOCKED' | 'STALE' | 'FAILED' | 'UNKNOWN_REMOTE' | 'IN_FLIGHT' | 'RETRY' | 'NOOP';
export interface SendResult { status: SendStatus; reason?: string; retryAfterMs?: number; remoteId?: string }
const OPERATION = { reply: 'reply_comment', private_reply: 'private_reply', hide: 'hide_comment' } as const;
export const effectKeyFor = (platform: string, accountId: string, targetId: string, action: string) => crypto.createHash('sha256').update(`community|${platform}|${accountId}|${targetId}|${action}`).digest('hex');
type Sc = { tenantId: string; brandId: string };

async function loadAll(c: Client, scope: Sc, decisionId: string) {
  const d = (await c.query(`SELECT * FROM oge.community_decisions WHERE id=$1 AND brand_id=$2 FOR UPDATE`, [decisionId, scope.brandId])).rows[0];
  if (!d) return null;
  const e = (await c.query(`SELECT * FROM oge.community_events WHERE id=$1`, [d.event_id])).rows[0];
  const a = (await c.query(`SELECT id, platform, provider_subject_id, status, token_ref, legal_country FROM oge.account_registry WHERE id=$1`, [d.account_id])).rows[0];
  return { d, e, a };
}
const targetOf = (e: { platform: string; thread_ref: string | null; provider_event_id: string }) => (e.platform === 'youtube' || e.platform === 'instagram' ? (e.thread_ref ?? e.provider_event_id) : e.provider_event_id);

async function hold(c: Client, scope: Sc, d: { id: string; event_id: string; reply_text: string | null }, reason: string, category: 'held_send' | 'verifier_rejected' = 'held_send') {
  await c.query(`UPDATE oge.community_decisions SET state='HELD', reason=$2, updated_at=now() WHERE id=$1`, [d.id, reason]);
  await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary, draft_reply) VALUES ($1,$2,$3,$4,'low',$5,$6) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, d.event_id, category, `Draft not sent: ${reason}`.slice(0, 500), d.reply_text]);
}

/** Re-checks that every fact a stored reply relies on is still true. */
async function factsStillTrue(c: Client, brandId: string, facts: FactSet): Promise<string | null> {
  for (const s of facts.sources) {
    if (s.kind === 'product' && s.id) { const r = (await c.query(`SELECT sku, stock_state, price_minor, currency FROM oge.products WHERE id=$1 AND brand_id=$2`, [s.id, brandId])).rows[0];
      if (!r || `${r.sku}|${r.stock_state}|${r.price_minor ?? ''}${r.currency ?? ''}` !== s.value) return 'product_changed'; }
    else if (s.kind === 'link' && s.id) { const r = (await c.query(`SELECT 1 FROM oge.conversion_links l JOIN oge.conversion_routes o ON o.id=l.route_id JOIN oge.conversion_destinations d ON d.id=o.destination_id WHERE l.id=$1 AND l.brand_id=$2 AND l.url=$3 AND o.status='active' AND d.status='active' AND d.health_state <> 'FAIL' AND d.host=l.host`, [s.id, brandId, s.value])).rowCount; if (!r) return 'link_invalid'; }
    else if ((s.kind === 'faq' || s.kind === 'shipping_policy') && s.id) { const r = (await c.query(`SELECT answer FROM oge.community_knowledge WHERE id=$1 AND brand_id=$2 AND status='APPROVED' AND (valid_until IS NULL OR valid_until > now())`, [s.id, brandId])).rows[0]; if (!r || contentHash(r.answer) !== s.value) return 'knowledge_changed'; }
    else if (s.kind === 'shipping') { const [m, ships] = s.value.split(':'); const r = (await c.query(`SELECT ships_to, status FROM oge.brand_markets WHERE brand_id=$1 AND market_id=$2`, [brandId, m])).rows[0]; if (!r || String(r.ships_to) !== ships || r.status === 'PAUSED') return 'shipping_changed'; }
  }
  return null;
}

export async function sendDecision(pool: Pool, scope: Sc, decisionId: string, deps: SendDeps): Promise<SendResult> {
  const now = (deps.now ?? (() => new Date()))();
  const pre = await withScope(pool, scope, async c => {
    // fixed lock order (deadlock seen with 3 parallel workers): decision row FIRST → outbox → policy. All workers on the same
    // decision serialize here; workers on different decisions never wait on each other in reverse order.
    await c.query(`SELECT id FROM oge.community_decisions WHERE id=$1 FOR UPDATE`, [decisionId]);
    const all = await loadAll(c, scope, decisionId); if (!all) return { res: { status: 'FAILED', reason: 'decision_not_found' } as SendResult };
    const { d, e, a } = all;
    if (d.state === 'SENT') return { res: { status: 'ALREADY_SENT', ...(d.remote_id && { remoteId: d.remote_id }) } as SendResult };
    if (['NOOP', 'FAILED', 'REJECTED', 'HELD'].includes(d.state)) return { res: { status: d.state === 'NOOP' ? 'NOOP' : 'FAILED', reason: `decision_${d.state}` } as SendResult };
    if (!['reply', 'private_reply', 'hide'].includes(d.action)) return { res: { status: 'NOOP', reason: 'no_outbound_action' } as SendResult };
    const target = targetOf(e); const key = effectKeyFor(e.platform, a.id, target, d.action);
    // ---- recover an in-flight/ambiguous effect first: never create a second one ----
    const ob = (await c.query(`SELECT id, state, updated_at, payload, remote_id FROM oge.outbox WHERE tenant_id=$1 AND logical_effect_key=$2 FOR UPDATE`, [scope.tenantId, key])).rows[0];
    if (ob) {
      if (['ACKNOWLEDGED', 'VERIFIED'].includes(ob.state)) { await c.query(`UPDATE oge.community_decisions SET state='SENT', remote_id=coalesce(remote_id,$2), outbox_key=$3, updated_at=now() WHERE id=$1`, [d.id, ob.remote_id, key]); return { res: { status: 'ALREADY_SENT', remoteId: ob.remote_id } as SendResult } };
      if (ob.state === 'REJECTED') { await c.query(`UPDATE oge.community_decisions SET state='FAILED', updated_at=now() WHERE id=$1`, [d.id]); return { res: { status: 'FAILED', reason: 'previously_rejected' } as SendResult } };
      if (ob.state === 'IN_FLIGHT' && now.getTime() - new Date(ob.updated_at).getTime() < (deps.staleInFlightMs ?? 10 * 60_000)) return { res: { status: 'IN_FLIGHT' } as SendResult };
      if (ob.state === 'IN_FLIGHT' || ob.state === 'UNKNOWN_REMOTE') { await c.query(`UPDATE oge.outbox SET state='UNKNOWN_REMOTE' WHERE id=$1`, [ob.id]); await c.query(`UPDATE oge.community_decisions SET state='UNKNOWN_REMOTE', outbox_key=$2, updated_at=now() WHERE id=$1`, [d.id, key]); return { reconcile: { d, e, a, key, ob } }; }
    }
    // ---- authorization (same transaction as the claim) ----
    const pol = (await c.query(`SELECT * FROM oge.community_policies WHERE brand_id=$1 AND account_id=$2 FOR UPDATE`, [scope.brandId, a.id])).rows[0];
    if (!pol || !pol.enabled || !pol.authorized_until || new Date(pol.authorized_until) <= now) { await hold(c, scope, d, 'no_active_authorization_for_autonomous_replies'); return { res: { status: 'HELD', reason: 'not_authorized' } as SendResult }; }
    if (!USABLE_ACCOUNT.includes(a.status)) return { res: { status: 'BLOCKED', reason: 'account_not_active', retryAfterMs: 3_600_000 } as SendResult };
    const stops = await activeStops(c, { tenantId: scope.tenantId, brandId: scope.brandId, accountId: a.id }); if (stops.length) return { res: { status: 'BLOCKED', reason: `emergency_stop:${stops[0]!.level}`, retryAfterMs: 300_000 } as SendResult };
    const labels: string[] = e.labels ?? []; const auto: string[] = pol.auto_classes;
    if (d.action === 'hide') { const m = ['scam_phishing', 'harassment', 'spam'].find(x => labels.includes(x)); if (!m || !auto.includes(m)) { await hold(c, scope, d, 'class_not_authorized_for_moderation'); return { res: { status: 'HELD', reason: 'class_not_authorized' } as SendResult }; } }
    else {
      const need = labels.filter(l => ROUTINE_CLASSES.includes(l as never)).slice(0, 2); if (!need.length && labels.includes('legitimate_criticism')) need.push('legitimate_criticism');
      if (!need.length || !need.every(l => auto.includes(l))) { await hold(c, scope, d, 'class_not_authorized_for_auto_reply'); return { res: { status: 'HELD', reason: 'class_not_authorized' } as SendResult }; }
      if (d.action === 'private_reply' && !pol.private_reply_enabled) { await hold(c, scope, d, 'private_reply_not_enabled'); return { res: { status: 'HELD', reason: 'private_reply_not_enabled' } as SendResult }; }
      if (d.action === 'private_reply') {   // the 7-day window (Live: broadcast only) is re-checked AT SEND: a backlog that drained too late fails visibly, never sends late
        const el = privateReplyEligible(e.platform, { commentAt: e.event_at ? new Date(e.event_at) : null, now, isTopLevel: !e.parent_ref, accountCountry: a.legal_country ?? null, alreadyPrivateReplied: false,
          ...(e.signals?.surface === 'live' && { surface: 'live' as const, liveBroadcastActive: e.signals?.liveBroadcastActive === true }) }, deps.opts);
        if (!el.ok) { await c.query(`UPDATE oge.community_decisions SET state='FAILED', reason=$2, updated_at=now() WHERE id=$1`, [d.id, el.reason]); return { res: { status: 'FAILED', reason: el.reason } as SendResult }; }
      }
      if (!d.reply_text) return { res: { status: 'STALE', reason: 'no_reply_text' } as SendResult };
      // facts + verifier again, against the database as it is NOW
      const facts = d.facts as FactSet; const stale = await factsStillTrue(c, scope.brandId, facts);
      if (stale) { await c.query(`UPDATE oge.community_decisions SET reply_text=NULL, link_id=NULL, state='PLANNED', reason=$2, updated_at=now() WHERE id=$1`, [d.id, `stale:${stale}`]); return { res: { status: 'STALE', reason: stale } as SendResult }; }
      const hosts = (await c.query(`SELECT host FROM oge.conversion_destinations WHERE brand_id=$1 AND status='active'`, [scope.brandId])).rows.map(r => r.host as string);
      const v = verifyReply({ text: d.reply_text, lang: d.reply_lang ?? 'en', platform: e.platform, facts: { ...facts, allowedHosts: hosts }, allowUrl: (facts.urls?.length ?? 0) > 0, dm: d.action === 'private_reply', ...(pol.brand_voice?.forbidden && { brandForbidden: pol.brand_voice.forbidden }) });
      if (!v.ok) { await hold(c, scope, d, `verifier:${v.violations.slice(0, 3).join(',')}`, 'verifier_rejected'); return { res: { status: 'HELD', reason: 'verifier_rejected' } as SendResult }; }
      // caps are per LANE (2026-12-02 funnel research §9.2): public replies and private replies (comment→DM) are counted and capped separately, so a
      // busy keyword post never starves behind the small public-reply cap and misses the 7-day window. Private: the operator's cap, clamped to the
      // provider ceiling (Meta 750 calls/h per account).
      const lane = d.action === 'private_reply' ? 'private_reply' : 'reply';
      const cap = (await c.query(`SELECT count(*) FILTER (WHERE updated_at > $2::timestamptz - interval '24 hours')::int d, count(*) FILTER (WHERE updated_at > $2::timestamptz - interval '1 hour')::int h
        FROM oge.community_decisions WHERE account_id=$1 AND action=$4 AND state IN ('QUEUED','SENT','UNKNOWN_REMOTE') AND id <> $3`, [a.id, now, d.id, lane])).rows[0];
      if (lane === 'private_reply') {
        if (cap.d >= pol.private_reply_daily_cap) return { res: { status: 'BLOCKED', reason: 'daily_private_reply_cap', retryAfterMs: 3_600_000 } as SendResult };
        if (cap.h >= privateReplyHourlyCeiling(e.platform, pol.private_reply_hourly_cap)) return { res: { status: 'BLOCKED', reason: 'hourly_private_reply_cap', retryAfterMs: 300_000 } as SendResult };
      } else {
        if (cap.d >= pol.daily_reply_cap) return { res: { status: 'BLOCKED', reason: 'daily_reply_cap', retryAfterMs: 3_600_000 } as SendResult };
        if (cap.h >= pol.hourly_reply_cap) return { res: { status: 'BLOCKED', reason: 'hourly_reply_cap', retryAfterMs: 600_000 } as SendResult };
      }
    }
    // ---- claim the logical effect ----
    const payload = JSON.stringify({ decisionId: d.id, action: d.action, targetId: target, textSha: d.reply_text ? contentHash(d.reply_text) : null });
    const ins = await c.query(`INSERT INTO oge.outbox(tenant_id, brand_id, logical_effect_key, provider, operation, payload, payload_sha256, state) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,'IN_FLIGHT')
      ON CONFLICT (tenant_id, logical_effect_key) DO UPDATE SET state='IN_FLIGHT', payload=EXCLUDED.payload, payload_sha256=EXCLUDED.payload_sha256 WHERE oge.outbox.state='PENDING' RETURNING id`,
      [scope.tenantId, scope.brandId, key, `community-${e.platform}`, OPERATION[d.action as keyof typeof OPERATION], payload, crypto.createHash('sha256').update(payload).digest('hex')]);
    if (!ins.rowCount) return { res: { status: 'IN_FLIGHT', reason: 'outbox_claimed' } as SendResult };
    await c.query(`UPDATE oge.community_decisions SET state='QUEUED', outbox_key=$2, updated_at=$3 WHERE id=$1`, [d.id, key, now]);
    return { go: { d, e, a, key, target } };
  });
  if ('res' in pre && pre.res) return pre.res;
  if ('reconcile' in pre && pre.reconcile) return reconcile(pool, scope, pre.reconcile, deps, now);
  const { d, e, a, key, target } = (pre as { go: { d: Record<string, any>; e: Record<string, any>; a: Record<string, any>; key: string; target: string } }).go;

  // ---- network, outside any transaction ----
  const adapter = deps.adapterFor({ platform: e.platform, accountRef: a.provider_subject_id, accountId: a.id, tokenRef: a.token_ref });
  let out: SendOutcome;
  try {
    out = d.action === 'hide' ? await adapter.hide({ accountRef: a.provider_subject_id, commentId: e.provider_event_id })
      : d.action === 'private_reply' ? await adapter.privateReply({ accountRef: a.provider_subject_id, commentId: e.provider_event_id, text: d.reply_text, idempotencyKey: key })
      : await adapter.reply({ accountRef: a.provider_subject_id, targetId: target, text: d.reply_text, idempotencyKey: key });
  } catch (err) { out = { kind: 'ambiguous', note: String((err as Error).message).slice(0, 160) }; }

  return withScope(pool, scope, async c => {
    await c.query(`SELECT id FROM oge.community_decisions WHERE id=$1 FOR UPDATE`, [d.id]);   // same lock order as the claim
    const setOb = (state: string, remote: string | null, status: string | null) => c.query(`UPDATE oge.outbox SET state=$3, remote_id=$4, remote_status=$5 WHERE tenant_id=$1 AND logical_effect_key=$2`, [scope.tenantId, key, state, remote, status]);
    if (out.kind === 'ok') {
      await setOb('ACKNOWLEDGED', out.remoteId, 'ok');
      await c.query(`UPDATE oge.community_decisions SET state='SENT', remote_id=$2, updated_at=$3 WHERE id=$1`, [d.id, out.remoteId, now]);
      await c.query(`UPDATE oge.community_events SET state='HANDLED' WHERE id=$1`, [e.id]);
      if (d.action !== 'hide' && e.author_hash) await c.query(`INSERT INTO oge.community_user_state(tenant_id, brand_id, platform, author_hash, replies_sent, last_reply_at, links_sent, last_link_at) VALUES ($1,$2,$3,$4,1,$5,$6,$7)
        ON CONFLICT (tenant_id, brand_id, platform, author_hash) DO UPDATE SET replies_sent = oge.community_user_state.replies_sent + 1, last_reply_at=$5, links_sent = oge.community_user_state.links_sent + $6, last_link_at = coalesce($7, oge.community_user_state.last_link_at)`,
        [scope.tenantId, scope.brandId, e.platform, e.author_hash, now, d.link_id ? 1 : 0, d.link_id ? now : null]);
      if (d.action === 'private_reply' && out.recipientRef && deps.pepper) {
        const seq = d.generation?.dmSequence === 'B' || d.generation?.dmSequence === 'C' ? d.generation.dmSequence : 'A';
        const productId = (d.facts?.sources ?? []).find((x: { kind: string; id: string | null }) => x.kind === 'product')?.id ?? null;
        await openDmThread(c, scope, { accountId: a.id, platform: e.platform, recipientRef: out.recipientRef, pepper: deps.pepper, eventId: e.id, authorHash: e.author_hash, postRef: e.post_ref, productId, lang: d.reply_lang, linkId: d.link_id, sequence: seq, now });
      }
      return { status: 'SENT', remoteId: out.remoteId } as SendResult;
    }
    if (out.kind === 'not_sent') {   // provably nothing was published: release the effect for a later attempt (same key => still exactly once)
      await setOb('PENDING', null, `not_sent:${out.code}`);
      await c.query(`UPDATE oge.community_decisions SET state='PLANNED', updated_at=now() WHERE id=$1`, [d.id]);
      return { status: 'RETRY', reason: out.code, ...(out.retryAfterMs !== undefined && { retryAfterMs: out.retryAfterMs }), ...(out.authFailed && { retryAfterMs: 3_600_000 }) } as SendResult;
    }
    if (out.kind === 'rejected') { await setOb('REJECTED', null, out.code); await c.query(`UPDATE oge.community_decisions SET state='FAILED', reason=$2, updated_at=now() WHERE id=$1`, [d.id, `rejected:${out.code}`]); return { status: 'FAILED', reason: out.code } as SendResult; }
    await setOb('UNKNOWN_REMOTE', null, out.note); await c.query(`UPDATE oge.community_decisions SET state='UNKNOWN_REMOTE', updated_at=$2 WHERE id=$1`, [d.id, now]);
    return { status: 'UNKNOWN_REMOTE', reason: out.note } as SendResult;
  });
}

interface Rec { d: Record<string, any>; e: Record<string, any>; a: Record<string, any>; key: string; ob: Record<string, any> }
/** Resolve an ambiguous send by reading back what is really on the platform. Never resends unless absence is proven after a grace period. */
export async function reconcile(pool: Pool, scope: Sc, r: Rec, deps: SendDeps, now: Date): Promise<SendResult> {
  const adapter = deps.adapterFor({ platform: r.e.platform, accountRef: r.a.provider_subject_id, accountId: r.a.id, tokenRef: r.a.token_ref });
  if (!adapter.capabilities.readback || r.d.action !== 'reply') {   // private messages / moderation: no readback => a human decides
    await withScope(pool, scope, c => hold(c, scope, r.d as never, 'ambiguous_send_without_readback'));
    return { status: 'HELD', reason: 'ambiguous_send_without_readback' };
  }
  let found: { id: string } | null = null;
  try {
    const mine = await adapter.readbackOwnReplies({ accountRef: r.a.provider_subject_id, targetId: targetOf(r.e as never) });
    const h = contentHash(r.d.reply_text ?? ''); found = mine.find(m => contentHash(m.text) === h) ?? null;
  } catch { return { status: 'UNKNOWN_REMOTE', reason: 'readback_failed' }; }
  return withScope(pool, scope, async c => {
    await c.query(`SELECT id FROM oge.community_decisions WHERE id=$1 FOR UPDATE`, [r.d.id]);   // same lock order (decision → outbox)
    if (found) {
      await c.query(`UPDATE oge.outbox SET state='VERIFIED', remote_id=$3, remote_status='readback' WHERE tenant_id=$1 AND logical_effect_key=$2`, [scope.tenantId, r.key, found!.id]);
      await c.query(`UPDATE oge.community_decisions SET state='SENT', remote_id=$2, updated_at=$3 WHERE id=$1`, [r.d.id, found!.id, now]);
      return { status: 'SENT', remoteId: found!.id, reason: 'verified_by_readback' } as SendResult;
    }
    const age = now.getTime() - new Date(r.ob.updated_at).getTime();
    if (age < (deps.absentGraceMs ?? 5 * 60_000)) return { status: 'UNKNOWN_REMOTE', reason: 'absent_but_within_grace', retryAfterMs: deps.absentGraceMs ?? 5 * 60_000 } as SendResult;
    await c.query(`UPDATE oge.outbox SET state='PENDING', remote_status='verified_absent' WHERE tenant_id=$1 AND logical_effect_key=$2 AND state='UNKNOWN_REMOTE'`, [scope.tenantId, r.key]);
    await c.query(`UPDATE oge.community_decisions SET state='PLANNED', updated_at=now() WHERE id=$1`, [r.d.id]);
    return { status: 'RETRY', reason: 'effect_proven_absent' } as SendResult;
  });
}
