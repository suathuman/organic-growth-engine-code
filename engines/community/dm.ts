/**
 * Comment→DM follow-ups (research 2026-12-02 §7 sequences B/C, §9.7). BEHIND A FLAG: nothing here records or sends unless the operator granted
 * `community_policies.messaging_enabled` (0044, operator-only widening). Meta rules encoded:
 *  - a private reply opens nothing; only the PERSON'S reply opens a 24h window, and every follow-up must go out inside it;
 *  - sequence B: first DM asks for a YES (no link) → the link goes out right after the YES; one nudge at most (~20h later, still inside the
 *    window, only if the link was not clicked, and only with owner-approved copy). A/C: the first DM already had the link; replies go to a human.
 *  - every automated DM carries the disclosure + human path (templates.DM_DISCLOSURE); HUMAN / questions / medical / complaints => a human in the
 *    platform inbox (escalation), automation stops for that thread; STOP (any language) => opt-out of the person (comment author too).
 * Data minimisation (GDPR): inbound text is never stored (kind + hash only); the raw platform id lives on the thread only while a window is open
 * (nulled on STOP and by the retention job). Exactly-once: oge.outbox effect key per planned message; an ambiguous send is held, never resent.
 */
import crypto from 'node:crypto';
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { activeStops } from '../../guardian/emergency-stop/stop.js';
import { routeProduct } from '../conversion/router.js';
import { classifyRules } from './classifier.js';
import { allowApprovedTemplate, allowedHosts, postIdentityOf } from './facts.js';
import { USABLE_ACCOUNT } from './ingest.js';
import type { CommunityAdapter, SendOutcome } from './platform.js';
import { privateReplyHourlyCeiling } from './platform-rules.js';
import { isTplLang, render, T, withDisclosure, type TplLang } from './templates.js';
import { authorHash, contentHash, normalizeText, sha256 } from './text.js';
import type { Platform } from './types.js';
import { emptyFacts, verifyReply } from './verifier.js';
import { OPT_OUT, compile } from './lexicon.js';
import { parseOwnerOverrides } from '../planning/owner-overrides.js';

export type DmKind = 'yes' | 'stop' | 'human' | 'question' | 'medical' | 'other';
const W = '(?:^|[^\\p{L}\\p{N}])', E = '(?:$|[^\\p{L}\\p{N}])';
const STOP_RX = new RegExp(`^\\s*(?:stop+|stopp|arr[eê]te[rz]?|alto|basta|halt|dur|стоп|unsubscribe|abmelden|d[ée]sabonner|darme de baja|no thanks|nein danke|no gracias|non merci|hayır teşekkürler)${E}`, 'iu');
const OPT = compile(OPT_OUT);
const HUMAN_RX = new RegExp(`${W}(?:human|humano|humain|mensch|insan|i̇nsan|человек|real person|echte person|una persona|a person|agent|operator|someone real)${E}`, 'iu');
const YES_SET = new Set(['yes', 'yess', 'yes please', 'yeah', 'yep', 'yup', 'y', 'ja', 'ja bitte', 'jo', 'si', 'sí', 'si por favor', 'sí por favor', 'oui', 'oui svp', 'oui merci', 'evet', 'да', 'ok', 'okay', 'sure', 'please', 'send it', 'go']);

/** Coarse, deterministic class of an inbound DM. The text is only matched, never stored. Safety/medical/complaint win over everything but STOP. */
export function classifyDm(text: string, postback: string | null): { kind: DmKind; escalation: { category: 'medical_legal' | 'safety' | 'complaint' | 'other'; severity: 'low' | 'normal' | 'high' | 'critical'; summary: string } | null } {
  const t = normalizeText(text);
  if (postback === 'STOP' || STOP_RX.test(t) || OPT.test(t)) return { kind: 'stop', escalation: null };
  const cls = classifyRules(t);
  if (cls.labels.includes('safety_concern')) return { kind: 'medical', escalation: { category: 'safety', severity: 'critical', summary: 'DM follow-up: possible safety incident — reply in the platform inbox (text not stored)' } };
  if (cls.labels.includes('medical_legal_sensitive')) return { kind: 'medical', escalation: { category: 'medical_legal', severity: 'high', summary: 'DM follow-up: medical / legal topic — human reply in the platform inbox (text not stored; GP/dermatologist triage)' } };
  if (cls.labels.includes('complaint')) return { kind: 'question', escalation: { category: 'complaint', severity: 'normal', summary: 'DM follow-up: complaint — human reply in the platform inbox (text not stored)' } };
  if (postback === 'HUMAN' || HUMAN_RX.test(t)) return { kind: 'human', escalation: { category: 'other', severity: 'normal', summary: 'DM follow-up: the person asked for a human — reply in the platform inbox' } };
  const core = t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (postback === 'YES' || YES_SET.has(core) || (!core && /👍|✅|🙌|👊/u.test(t))) return { kind: 'yes', escalation: null };
  if (cls.signals.question || cls.labels.some(l => ['purchase_intent', 'price_question', 'shipping_question', 'availability', 'product_question'].includes(l)))
    return { kind: 'question', escalation: { category: 'other', severity: 'low', summary: 'DM follow-up: a question — human reply in the platform inbox (text not stored)' } };
  return { kind: 'other', escalation: null };
}

type Sc = { tenantId: string; brandId: string };
const messagingOn = async (c: Client, brandId: string, accountId: string, now: Date) => {
  const p = (await c.query(`SELECT enabled, authorized_until, messaging_enabled FROM oge.community_policies WHERE brand_id=$1 AND account_id=$2`, [brandId, accountId])).rows[0];
  return !!p && p.enabled && p.messaging_enabled && !!p.authorized_until && new Date(p.authorized_until) > now;
};

/** Called by send.ts when a private reply went out: opens the person's thread (only while messaging is on). */
export async function openDmThread(c: Client, scope: Sc, a: { accountId: string; platform: string; recipientRef: string; pepper: string; eventId: string; authorHash: string | null; postRef: string | null;
  productId: string | null; lang: string | null; linkId: string | null; sequence: 'A' | 'B' | 'C'; now: Date }): Promise<boolean> {
  if (a.platform !== 'instagram' && a.platform !== 'facebook') return false;
  if (!(await messagingOn(c, scope.brandId, a.accountId, a.now))) return false;
  const rh = authorHash(a.pepper, scope.brandId, a.platform, a.recipientRef)!;
  const r = await c.query(`INSERT INTO oge.community_dm_threads(tenant_id, brand_id, account_id, platform, recipient_hash, author_hash, event_id, post_ref, product_id, lang, sequence, step, link_id, last_outbound_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (tenant_id, brand_id, account_id, recipient_hash) DO UPDATE SET event_id=EXCLUDED.event_id, post_ref=EXCLUDED.post_ref, product_id=EXCLUDED.product_id, lang=EXCLUDED.lang, sequence=EXCLUDED.sequence,
      step=EXCLUDED.step, link_id=EXCLUDED.link_id, last_outbound_at=EXCLUDED.last_outbound_at, nudges_sent=0, updated_at=now()
      WHERE oge.community_dm_threads.step NOT IN ('OPTED_OUT','HUMAN')`,
    [scope.tenantId, scope.brandId, a.accountId, a.platform, rh, a.authorHash, a.eventId, a.postRef, a.productId, a.lang, a.sequence, a.sequence === 'B' ? 'FIRST_SENT' : 'LINK_SENT', a.linkId, a.now]);
  return (r.rowCount ?? 0) > 0;
}

export interface InboundResult { status: 'disabled' | 'no_account' | 'no_thread' | 'duplicate' | 'recorded'; kind?: DmKind; action?: 'opted_out' | 'human' | 'link_planned' | 'none' }
/** One inbound message (webhook, authenticated upstream). Records kind + hash only. */
export async function handleInbound(pool: Pool, scope: Sc, dm: { platform: 'instagram' | 'facebook'; accountRef: string; senderId: string; mid: string; text: string; postbackPayload: string | null; at: Date | null },
  o: { pepper: string; now?: () => Date }): Promise<InboundResult> {
  if (!o.pepper) throw new Error('author-hash pepper required');
  const now = (o.now ?? (() => new Date()))(); const at = dm.at && Math.abs(dm.at.getTime() - now.getTime()) < 36 * 3_600_000 ? dm.at : now;
  return withScope(pool, scope, async c => {
    const acct = (await c.query(`SELECT id FROM oge.account_registry WHERE brand_id=$1 AND platform=$2 AND provider_subject_id=$3 AND status = ANY($4)`, [scope.brandId, dm.platform, dm.accountRef, USABLE_ACCOUNT])).rows[0];
    if (!acct) return { status: 'no_account' };
    if (!(await messagingOn(c, scope.brandId, acct.id, now))) return { status: 'disabled' };
    const rh = authorHash(o.pepper, scope.brandId, dm.platform, dm.senderId)!;
    const { kind, escalation } = classifyDm(dm.text, dm.postbackPayload);
    const optOut = async (hashes: Array<string | null>) => { for (const h of new Set(hashes.filter(Boolean) as string[])) await c.query(`INSERT INTO oge.community_user_state(tenant_id, brand_id, platform, author_hash, opted_out, opted_out_at) VALUES ($1,$2,$3,$4,true,$5)
      ON CONFLICT (tenant_id, brand_id, platform, author_hash) DO UPDATE SET opted_out=true, opted_out_at=coalesce(oge.community_user_state.opted_out_at, $5)`, [scope.tenantId, scope.brandId, dm.platform, h, now]); };
    const th = (await c.query(`SELECT * FROM oge.community_dm_threads WHERE brand_id=$1 AND account_id=$2 AND recipient_hash=$3 FOR UPDATE`, [scope.brandId, acct.id, rh])).rows[0];
    if (!th) { if (kind === 'stop') { await optOut([rh]); return { status: 'no_thread', kind, action: 'opted_out' }; } return { status: 'no_thread', kind }; }
    const ins = await c.query(`INSERT INTO oge.community_dm_messages(tenant_id, brand_id, account_id, thread_id, event_id, direction, provider_message_id, kind, text_sha256, state, at) VALUES ($1,$2,$3,$4,$5,'in',$6,$7,$8,'RECEIVED',$9)
      ON CONFLICT (tenant_id, account_id, provider_message_id) DO NOTHING RETURNING id`, [scope.tenantId, scope.brandId, acct.id, th.id, th.event_id, dm.mid.slice(0, 256), kind, sha256(normalizeText(dm.text)), at]);
    if (!ins.rowCount) return { status: 'duplicate', kind };
    const cancelPlanned = () => c.query(`UPDATE oge.community_dm_messages SET state='CANCELLED', reason=$2, updated_at=now() WHERE thread_id=$1 AND direction='out' AND state='PLANNED'`, [th.id, `inbound:${kind}`]);
    if (kind === 'stop') {
      await c.query(`UPDATE oge.community_dm_threads SET step='OPTED_OUT', recipient_ref=NULL, last_inbound_at=$2, window_until=NULL, updated_at=now() WHERE id=$1`, [th.id, at]);
      await cancelPlanned(); await optOut([th.author_hash, rh]); return { status: 'recorded', kind, action: 'opted_out' };
    }
    const open = !['OPTED_OUT', 'HUMAN', 'CLOSED'].includes(th.step);
    await c.query(`UPDATE oge.community_dm_threads SET last_inbound_at=$2, window_until=$3, recipient_ref=CASE WHEN $4 THEN $5 ELSE recipient_ref END, updated_at=now() WHERE id=$1`,
      [th.id, at, new Date(at.getTime() + 24 * 3_600_000), open, dm.senderId]);
    if (escalation) {
      await c.query(`UPDATE oge.community_dm_threads SET step='HUMAN', updated_at=now() WHERE id=$1`, [th.id]); await cancelPlanned();
      await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, th.event_id, escalation.category, escalation.severity, escalation.summary]);
      return { status: 'recorded', kind, action: 'human' };
    }
    if (kind === 'yes' && th.sequence === 'B' && th.step === 'FIRST_SENT') {
      await c.query(`UPDATE oge.community_dm_threads SET step='LINK_PLANNED', updated_at=now() WHERE id=$1`, [th.id]);
      await c.query(`INSERT INTO oge.community_dm_messages(tenant_id, brand_id, account_id, thread_id, event_id, direction, kind, state) VALUES ($1,$2,$3,$4,$5,'out','link','PLANNED') ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, acct.id, th.id, th.event_id]);
      return { status: 'recorded', kind, action: 'link_planned' };
    }
    return { status: 'recorded', kind, action: 'none' };
  });
}

/** Plans the single sequence-B nudge: ~20h after the person's last message, still inside the window, only if the link was not clicked. */
export async function planNudges(pool: Pool, scope: Sc, o: { now?: () => Date; afterMs?: number } = {}): Promise<number> {
  const now = (o.now ?? (() => new Date()))(); const after = o.afterMs ?? 20 * 3_600_000;
  return withScope(pool, scope, async c => {
    const r = await c.query(`INSERT INTO oge.community_dm_messages(tenant_id, brand_id, account_id, thread_id, event_id, direction, kind, state)
      SELECT t.tenant_id, t.brand_id, t.account_id, t.id, t.event_id, 'out', 'nudge', 'PLANNED' FROM oge.community_dm_threads t
      WHERE t.brand_id=$1 AND t.sequence='B' AND t.step='LINK_SENT' AND t.nudges_sent=0 AND t.recipient_ref IS NOT NULL
        AND t.last_inbound_at <= $2::timestamptz - ($3 || ' milliseconds')::interval AND t.window_until > $2::timestamptz + interval '30 minutes'
        AND NOT EXISTS (SELECT 1 FROM oge.conversion_signals s WHERE s.link_id=t.link_id AND s.kind IN ('click','order'))
      ON CONFLICT DO NOTHING`, [scope.brandId, now, String(after)]);
    return r.rowCount ?? 0;
  });
}

export interface DmSendDeps { adapterFor(a: { platform: Platform; accountRef: string; accountId: string; tokenRef: string | null }): CommunityAdapter; now?: () => Date; considerPath?: string }
export interface DmSendResult { id: string; status: 'SENT' | 'HELD' | 'BLOCKED' | 'CANCELLED' | 'FAILED' | 'RETRY' | 'UNKNOWN_REMOTE'; reason?: string }

/** Compose (owner-approved copy, verified) + send every PLANNED outbound DM of this brand. */
export async function sendPlannedDms(pool: Pool, scope: Sc, deps: DmSendDeps, o: { limit?: number; staleQueuedMs?: number } = {}): Promise<DmSendResult[]> {
  const now = (deps.now ?? (() => new Date()))();
  // a worker that died between the outbox claim and the outcome leaves a QUEUED message: the effect may have happened => held for a human, never resent
  await withScope(pool, scope, async c => {
    const stuck = (await c.query(`UPDATE oge.community_dm_messages m SET state='HELD', reason='stale_queued_unknown_outcome', updated_at=now() WHERE m.brand_id=$1 AND m.direction='out' AND m.state='QUEUED' AND m.updated_at < $2::timestamptz - ($3 || ' milliseconds')::interval RETURNING m.event_id, m.text`,
      [scope.brandId, now, String(o.staleQueuedMs ?? 10 * 60_000)])).rows;
    for (const s of stuck) await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary, draft_reply) VALUES ($1,$2,$3,'held_send','low',$4,$5) ON CONFLICT DO NOTHING`,
      [scope.tenantId, scope.brandId, s.event_id, 'DM follow-up: send outcome unknown (worker stopped mid-send) — check the platform inbox before resending', s.text]);
  });
  const ids = (await withScope(pool, scope, c => c.query(`SELECT id FROM oge.community_dm_messages WHERE brand_id=$1 AND direction='out' AND state='PLANNED' ORDER BY at, id LIMIT $2`, [scope.brandId, o.limit ?? 50]))).rows.map(r => r.id as string);
  const out: DmSendResult[] = [];
  for (const id of ids) out.push(await sendOne(pool, scope, id, deps));
  return out;
}

const cancel = async (c: Client, id: string, reason: string) => {
  const r = (await c.query(`UPDATE oge.community_dm_messages SET state='CANCELLED', reason=$2, updated_at=now() WHERE id=$1 RETURNING tenant_id, brand_id, event_id, kind`, [id, reason])).rows[0];
  // the person said YES and is waiting: if the link cannot go out automatically, a human answers in the inbox (never silence) — not after STOP / HUMAN
  if (r?.kind === 'link' && !/^(?:thread_opted_out|thread_human|user_opted_out|inbound:)/.test(reason)) await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary) VALUES ($1,$2,$3,'other','normal',$4) ON CONFLICT DO NOTHING`,
    [r.tenant_id, r.brand_id, r.event_id, `DM follow-up: the person replied YES but no link could be sent automatically (${reason}) — answer in the platform inbox`.slice(0, 500)]);
};
async function compose(pool: Pool, scope: Sc, m: Record<string, any>, th: Record<string, any>, deps: DmSendDeps, now: Date): Promise<{ text: string; linkId: string | null } | { cancel: string } | { defer: string }> {
  const lang: TplLang = isTplLang(th.lang ?? '') ? th.lang : 'en';
  const key = m.kind === 'link' ? `dm_template:${th.sequence}_link` : `dm_template:${th.sequence}_nudge`;
  const tpl = (await withScope(pool, scope, c => c.query(`SELECT id, answer FROM oge.community_knowledge WHERE brand_id=$1 AND kind='brand_fact' AND key=$2 AND status='APPROVED' AND (valid_until IS NULL OR valid_until > $3) AND (lang=$4 OR (lang IS NULL AND $4='en')) ORDER BY lang NULLS LAST LIMIT 1`, [scope.brandId, key, now, lang]))).rows[0];
  if (m.kind === 'nudge' && !tpl) return { cancel: 'no_approved_nudge_copy' };            // a nudge is marketing copy: owner-approved only
  const facts = emptyFacts(); facts.allowedHosts.push(...await withScope(pool, scope, c => allowedHosts(c, scope.brandId)));
  const values: Record<string, string> = {}; let linkId: string | null = th.link_id ?? null;
  const needsLink = m.kind === 'link' || /\{\{\s*link\s*\}\}/.test(tpl?.answer ?? '');
  if (needsLink) {
    if (!th.product_id) return { cancel: 'no_product' };
    const post = await withScope(pool, scope, c => postIdentityOf(c, scope.brandId, th.platform, th.post_ref));
    // the owner's community overrides (same audit row respond.ts reads): cool-down scope + consider path
    const ov = parseOwnerOverrides((await withScope(pool, scope, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.owner_overrides' ORDER BY at DESC, id DESC LIMIT 1`))).rows[0]?.detail ?? null)?.community;
    const considerPath = deps.considerPath ?? ov?.considerPath;
    const pol = (await withScope(pool, scope, c => c.query(`SELECT link_cooldown_days FROM oge.community_policies WHERE brand_id=$1 AND account_id=$2`, [scope.brandId, th.account_id]))).rows[0];
    const r = await routeProduct(pool, { tenantId: scope.tenantId, brandId: scope.brandId, platform: th.platform, productId: th.product_id, market: null, lang, method: 'messaging', eventId: th.event_id, authorHash: th.author_hash, postRef: th.post_ref, post },
      { now: () => now, cooldownDays: pol?.link_cooldown_days ?? 7, ...(ov?.linkCooldownScope && { cooldownScope: ov.linkCooldownScope }), ...(considerPath && { considerPath }) });
    if (!r.ok) return r.reason === 'rate_limited' ? { defer: 'router_rate_limited' } : { cancel: `router_refused:${r.reason}` };
    values.link = r.link.url; values.product = r.link.title; facts.urls.push(r.link.url); (facts.verifiedNames ??= []).push(r.link.title); linkId = r.link.linkId;
  }
  const body = tpl ? render(tpl.answer, values) : render(T[lang].private_link[0]!, values);
  if (body.missing.length) return { cancel: `template_missing:${body.missing.join(',')}` };
  if (tpl) allowApprovedTemplate(facts, tpl.answer);
  const text = withDisclosure(body.text, lang);
  const v = verifyReply({ text, lang, platform: th.platform, facts, allowUrl: needsLink, dm: true });
  if (!v.ok) return { cancel: `verifier:${v.violations.slice(0, 3).join(',')}` };
  return { text, linkId };
}

async function sendOne(pool: Pool, scope: Sc, id: string, deps: DmSendDeps): Promise<DmSendResult> {
  const now = (deps.now ?? (() => new Date()))();
  const ctx = await withScope(pool, scope, async c => {
    const m = (await c.query(`SELECT * FROM oge.community_dm_messages WHERE id=$1 AND state='PLANNED'`, [id])).rows[0]; if (!m) return null;
    const th = (await c.query(`SELECT * FROM oge.community_dm_threads WHERE id=$1`, [m.thread_id])).rows[0]; return { m, th };
  });
  if (!ctx) return { id, status: 'CANCELLED', reason: 'not_planned' };
  let { m } = ctx; const { th } = ctx;
  if (!m.text) {
    const comp = await compose(pool, scope, m, th, deps, now);
    if ('defer' in comp) return { id, status: 'BLOCKED', reason: comp.defer };
    if ('cancel' in comp) { await withScope(pool, scope, c => cancel(c, id, comp.cancel)); return { id, status: 'CANCELLED', reason: comp.cancel }; }
    await withScope(pool, scope, c => c.query(`UPDATE oge.community_dm_messages SET text=$2, text_sha256=$3, link_id=$4, updated_at=now() WHERE id=$1 AND state='PLANNED' AND text IS NULL`, [id, comp.text, contentHash(comp.text), comp.linkId]));
    m = { ...m, text: comp.text, link_id: comp.linkId };
  }
  const key = crypto.createHash('sha256').update(`community|${th.platform}|${th.account_id}|dm:${id}|message`).digest('hex');
  const pre = await withScope(pool, scope, async c => {
    const lock = (await c.query(`SELECT state FROM oge.community_dm_messages WHERE id=$1 FOR UPDATE`, [id])).rows[0]; if (lock?.state !== 'PLANNED') return { res: { id, status: 'CANCELLED', reason: 'not_planned' } as DmSendResult };
    const t = (await c.query(`SELECT * FROM oge.community_dm_threads WHERE id=$1 FOR UPDATE`, [th.id])).rows[0];
    const a = (await c.query(`SELECT id, platform, provider_subject_id, status, token_ref FROM oge.account_registry WHERE id=$1`, [t.account_id])).rows[0];
    const pol = (await c.query(`SELECT * FROM oge.community_policies WHERE brand_id=$1 AND account_id=$2 FOR UPDATE`, [scope.brandId, a.id])).rows[0];
    if (!pol || !pol.enabled || !pol.messaging_enabled || !pol.authorized_until || new Date(pol.authorized_until) <= now) { await cancel(c, id, 'messaging_not_authorized'); return { res: { id, status: 'CANCELLED', reason: 'messaging_not_authorized' } as DmSendResult }; }
    if (!USABLE_ACCOUNT.includes(a.status)) return { res: { id, status: 'BLOCKED', reason: 'account_not_active' } as DmSendResult };
    const stops = await activeStops(c, { tenantId: scope.tenantId, brandId: scope.brandId, accountId: a.id }); if (stops.length) return { res: { id, status: 'BLOCKED', reason: `emergency_stop:${stops[0]!.level}` } as DmSendResult };
    if (['OPTED_OUT', 'HUMAN', 'CLOSED'].includes(t.step)) { await cancel(c, id, `thread_${t.step.toLowerCase()}`); return { res: { id, status: 'CANCELLED', reason: `thread_${t.step.toLowerCase()}` } as DmSendResult }; }
    const us = t.author_hash ? (await c.query(`SELECT opted_out FROM oge.community_user_state WHERE brand_id=$1 AND platform=$2 AND author_hash=$3`, [scope.brandId, t.platform, t.author_hash])).rows[0] : null;
    if (us?.opted_out) { await cancel(c, id, 'user_opted_out'); return { res: { id, status: 'CANCELLED', reason: 'user_opted_out' } as DmSendResult }; }
    // Meta: a follow-up only inside the 24h window opened by the PERSON'S last message (a margin so it never lands after the window)
    if (!t.recipient_ref || !t.window_until || new Date(t.window_until).getTime() - now.getTime() < 60_000) { await cancel(c, id, 'outside_24h_window'); return { res: { id, status: 'CANCELLED', reason: 'outside_24h_window' } as DmSendResult }; }
    // one provider budget for private replies + follow-ups (Meta 750 calls/h per account), clamped by the operator's private-reply cap
    const n = (await c.query(`SELECT (SELECT count(*) FROM oge.community_decisions WHERE account_id=$1 AND action='private_reply' AND state IN ('QUEUED','SENT','UNKNOWN_REMOTE') AND updated_at > $2::timestamptz - interval '1 hour')
        + (SELECT count(*) FROM oge.community_dm_messages WHERE account_id=$1 AND direction='out' AND state IN ('QUEUED','SENT','UNKNOWN_REMOTE') AND updated_at > $2::timestamptz - interval '1 hour') AS n`, [a.id, now])).rows[0].n;
    if (Number(n) >= privateReplyHourlyCeiling(t.platform, pol.private_reply_hourly_cap)) return { res: { id, status: 'BLOCKED', reason: 'hourly_private_reply_cap' } as DmSendResult };
    const payload = JSON.stringify({ dmMessageId: id, threadId: t.id, kind: m.kind, textSha: contentHash(m.text) });
    const ins = await c.query(`INSERT INTO oge.outbox(tenant_id, brand_id, logical_effect_key, provider, operation, payload, payload_sha256, state) VALUES ($1,$2,$3,$4,'send_message',$5::jsonb,$6,'IN_FLIGHT')
      ON CONFLICT (tenant_id, logical_effect_key) DO UPDATE SET state='IN_FLIGHT' WHERE oge.outbox.state='PENDING' RETURNING id`, [scope.tenantId, scope.brandId, key, `community-${t.platform}`, payload, sha256(payload)]);
    if (!ins.rowCount) return { res: { id, status: 'HELD', reason: 'outbox_already_claimed' } as DmSendResult };
    await c.query(`UPDATE oge.community_dm_messages SET state='QUEUED', outbox_key=$2, updated_at=$3 WHERE id=$1`, [id, key, now]);
    return { go: { t, a } };
  });
  if ('res' in pre) return pre.res!;
  const { t, a } = pre.go!;
  const adapter = deps.adapterFor({ platform: t.platform, accountRef: a.provider_subject_id, accountId: a.id, tokenRef: a.token_ref });
  let res: SendOutcome;
  try { res = adapter.sendMessage ? await adapter.sendMessage({ accountRef: a.provider_subject_id, recipientId: t.recipient_ref, text: m.text, idempotencyKey: key }) : { kind: 'rejected', code: 'adapter_has_no_send_message' }; }
  catch (e) { res = { kind: 'ambiguous', note: String((e as Error).message).slice(0, 160) }; }
  return withScope(pool, scope, async c => {
    const setOb = (state: string, remote: string | null, status: string | null) => c.query(`UPDATE oge.outbox SET state=$3, remote_id=$4, remote_status=$5 WHERE tenant_id=$1 AND logical_effect_key=$2`, [scope.tenantId, key, state, remote, status]);
    if (res.kind === 'ok') {
      await setOb('ACKNOWLEDGED', res.remoteId, 'ok');
      await c.query(`UPDATE oge.community_dm_messages SET state='SENT', provider_message_id=$2, updated_at=$3 WHERE id=$1`, [id, res.remoteId, now]);
      await c.query(`UPDATE oge.community_dm_threads SET last_outbound_at=$2, step=CASE WHEN $3='link' THEN 'LINK_SENT' ELSE 'NUDGED' END, nudges_sent=nudges_sent + CASE WHEN $3='nudge' THEN 1 ELSE 0 END,
        link_id=coalesce($4, link_id), updated_at=now() WHERE id=$1`, [t.id, now, m.kind, m.link_id]);
      return { id, status: 'SENT' };
    }
    if (res.kind === 'not_sent') { await setOb('PENDING', null, `not_sent:${res.code}`); await c.query(`UPDATE oge.community_dm_messages SET state='PLANNED', reason=$2, updated_at=now() WHERE id=$1`, [id, res.code]); return { id, status: 'RETRY', reason: res.code }; }
    if (res.kind === 'rejected') { await setOb('REJECTED', null, res.code); await c.query(`UPDATE oge.community_dm_messages SET state='FAILED', reason=$2, updated_at=now() WHERE id=$1`, [id, `rejected:${res.code}`]); return { id, status: 'FAILED', reason: res.code }; }
    // ambiguous: a DM has no readback => a human decides; never resent blindly
    await setOb('UNKNOWN_REMOTE', null, res.note);
    await c.query(`UPDATE oge.community_dm_messages SET state='HELD', reason='ambiguous_send_without_readback', updated_at=now() WHERE id=$1`, [id]);
    await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary, draft_reply) VALUES ($1,$2,$3,'held_send','low',$4,$5) ON CONFLICT DO NOTHING`,
      [scope.tenantId, scope.brandId, m.event_id, 'DM follow-up: send outcome unknown (no readback) — check the platform inbox before resending', m.text]);
    return { id, status: 'HELD', reason: 'ambiguous_send_without_readback' };
  });
}
