/** Respond stage: compose + verify a reply for each PLANNED decision, then send it through the outbox (send.ts). Escalates instead of guessing. */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { emptyFacts } from './verifier.js';
import { classificationOf, loadPolicy } from './triage.js';
import { composeReply, type ComposeDeps, type ReplyPolicy } from './reply.js';
import { composeObjectionReply } from './objection-reply.js';
import { sendDecision, type SendDeps, type SendResult } from './send.js';
import { contentHash, sha256 } from './text.js';
import { T, isTplLang } from './templates.js';
import { verifyReply } from './verifier.js';
import type { LlmGateway } from '../creative-intelligence/llm-gateway.js';
import type { UnverifiedOptions } from './platform-rules.js';
import type { RouteOptions } from '../conversion/router.js';
import { effectiveProfileLinkSet, parseOwnerOverrides } from '../planning/owner-overrides.js';

export interface RespondDeps extends SendDeps { llm?: LlmGateway | null; opts?: UnverifiedOptions; routeOpts?: RouteOptions }
export interface RespondStats { processed: number; sent: number; held: number; escalated: number; blocked: number; retry: number; unknown: number; stale: number; failed: number; results: Array<{ decisionId: string; status: string; reason?: string }> }

const LANE_CAP: Record<string, string> = { hourly_reply_cap: 'reply', daily_reply_cap: 'reply', hourly_private_reply_cap: 'private_reply', daily_private_reply_cap: 'private_reply' };

export async function respondBrand(pool: Pool, scope: { tenantId: string; brandId: string }, deps: RespondDeps, o: { limit?: number } = {}): Promise<RespondStats> {
  const st: RespondStats = { processed: 0, sent: 0, held: 0, escalated: 0, blocked: 0, retry: 0, unknown: 0, stale: 0, failed: 0, results: [] };
  // oldest COMMENT first within a lane (the 7-day private-reply window runs from the comment), DM lane first. A lane that hit its cap in this run
  // is skipped for the rest of the run, so blocked rows of one lane never fill the batch ahead of the other.
  const limit = o.limit ?? 50;
  // DM lane candidates are selected separately (composed private replies + not-yet-composed purchase intent) so a stuck public backlog can never
  // keep keyword comments out of the batch window
  const pick = (dmLane: boolean) => withScope(pool, scope, c => c.query(`SELECT d.id, d.action, d.reply_text IS NOT NULL AS composed FROM oge.community_decisions d JOIN oge.community_events e ON e.id=d.event_id AND e.brand_id=d.brand_id
    WHERE d.brand_id=$1 AND d.state IN ('PLANNED','QUEUED','UNKNOWN_REMOTE') AND d.action IN ('reply','private_reply','hide')
      AND ((d.action='private_reply' OR (d.action='reply' AND d.reply_text IS NULL AND 'purchase_intent' = ANY(e.labels))) = $3)
    ORDER BY coalesce(e.event_at, e.received_at), d.created_at, d.id LIMIT $2`, [scope.brandId, limit * 2, dmLane])).then(r => (r.rows as Array<{ id: string; action: string; composed: boolean }>).map(x => ({ ...x, lane: x.action === 'hide' ? 'hide' : dmLane ? 'private_reply' : 'reply' })));
  const rows = [...await pick(true), ...await pick(false)];
  const blockedLanes = new Set<string>();
  for (const row of rows) {
    if (st.processed >= limit) break;
    if (blockedLanes.has(row.lane)) continue;
    const id = row.id; const r = await respondOne(pool, scope, id, deps); st.processed++; st.results.push({ decisionId: id, status: r.status, ...(r.reason && { reason: r.reason }) });
    if (r.status === 'BLOCKED' && r.reason && (LANE_CAP[r.reason] || r.reason === 'router_refused:rate_limited')) blockedLanes.add(LANE_CAP[r.reason] ?? row.lane);
    ({ SENT: () => st.sent++, ALREADY_SENT: () => st.sent++, HELD: () => st.held++, BLOCKED: () => st.blocked++, RETRY: () => st.retry++, UNKNOWN_REMOTE: () => st.unknown++, STALE: () => st.stale++, FAILED: () => st.failed++ } as Record<string, () => number>)[r.status]?.(); if (r.status === 'HELD') st.escalated++; }
  return st;
}

export async function respondOne(pool: Pool, scope: { tenantId: string; brandId: string }, decisionId: string, deps: RespondDeps): Promise<SendResult> {
  const now = (deps.now ?? (() => new Date()))();
  const ctx = await withScope(pool, scope, async c => {
    const d = (await c.query(`SELECT * FROM oge.community_decisions WHERE id=$1`, [decisionId])).rows[0]; if (!d) return null;
    const e = (await c.query(`SELECT * FROM oge.community_events WHERE id=$1`, [d.event_id])).rows[0];
    const a = (await c.query(`SELECT id, status, legal_country, floor(extract(epoch FROM ($2::timestamptz - created_at)) / 86400)::int AS age_days FROM oge.account_registry WHERE id=$1`, [d.account_id, now])).rows[0];
    // O8: owner overrides (brand data) may NARROW link routing (e.g. no Instagram profile link before day N → private reply instead)
    const overrides = parseOwnerOverrides((await c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.owner_overrides' ORDER BY at DESC, id DESC LIMIT 1`)).rows[0]?.detail ?? null);
    const pol = (await c.query(`SELECT * FROM oge.community_policies WHERE brand_id=$1 AND account_id=$2`, [scope.brandId, d.account_id])).rows[0] ?? null;
    const recent = (await c.query(`SELECT reply_text FROM oge.community_decisions WHERE account_id=$1 AND reply_text IS NOT NULL AND state IN ('QUEUED','SENT','UNKNOWN_REMOTE') AND updated_at > $2::timestamptz - interval '24 hours' AND id <> $3`, [d.account_id, now, d.id])).rows.map(r => contentHash(r.reply_text));
    const us = e.author_hash ? (await c.query(`SELECT opted_out FROM oge.community_user_state WHERE brand_id=$1 AND platform=$2 AND author_hash=$3`, [scope.brandId, e.platform, e.author_hash])).rows[0] : null;
    // a person whose DM thread is with a human (or opted out) is never asked the sequence-B opt-in question again
    const dmStep = e.author_hash && pol?.messaging_enabled ? (await c.query(`SELECT step FROM oge.community_dm_threads WHERE brand_id=$1 AND platform=$2 AND author_hash=$3 ORDER BY updated_at DESC LIMIT 1`, [scope.brandId, e.platform, e.author_hash])).rows[0]?.step as string | undefined : undefined;
    return { d, e, a, pol, recent, optedOut: !!us?.opted_out, overrides, dmStep };
  });
  if (!ctx) return { status: 'FAILED', reason: 'decision_not_found' };
  const { d, e, a, pol } = ctx;
  if (d.action !== 'hide' && !d.reply_text && d.state === 'PLANNED') {
    const cls = classificationOf(e);
    if (e.signals?.injection) cls.signals.injection = true; if (e.signals?.impersonation) cls.signals.impersonation = true;
    const policy: ReplyPolicy | null = pol ? { privateReplyEnabled: pol.private_reply_enabled, profileLinkSet: effectiveProfileLinkSet(pol.profile_link_set, e.platform, a.age_days, ctx.overrides), allowDiscountCodes: pol.allow_discount_codes, linkCooldownDays: pol.link_cooldown_days, replyLanguages: pol.reply_languages,
      brandVoice: pol.brand_voice ?? {}, criticismAck: pol.criticism_ack_enabled, hourlyCap: pol.hourly_reply_cap, dailyCap: pol.daily_reply_cap, privateHourlyCap: pol.private_reply_hourly_cap, privateDailyCap: pol.private_reply_daily_cap } : null;
    // Even without an authorization the draft is composed (for a human), with safe defaults — it will not be SENT (send.ts checks the policy).
    const eff: ReplyPolicy = policy ?? { privateReplyEnabled: false, profileLinkSet: false, allowDiscountCodes: false, linkCooldownDays: 7, replyLanguages: ['en', 'de', 'es', 'fr', 'tr', 'ru'], brandVoice: {}, criticismAck: false, hourlyCap: 1000, dailyCap: 1000 };
    const cdeps: ComposeDeps = { llm: deps.llm ?? null, now: () => now, accountCountry: a.legal_country ?? null, accountMarket: a.legal_country ?? null, userOptedOut: ctx.optedOut, alreadyPrivateReplied: false, recentReplyHashes: ctx.recent, ...(ctx.overrides?.community?.linkCooldownScope && { cooldownScope: ctx.overrides.community.linkCooldownScope }), ...(ctx.overrides?.community?.considerPath && { considerPath: ctx.overrides.community.considerPath }),
      ...(ctx.overrides?.community?.dmSequence && { dmSequence: ctx.dmStep === 'HUMAN' || ctx.dmStep === 'OPTED_OUT' ? 'A' as const : ctx.overrides.community.dmSequence }), messagingEnabled: pol?.messaging_enabled === true, ...(deps.opts && { opts: deps.opts }), ...(deps.routeOpts && { routeOpts: deps.routeOpts }) };
    let out;
    // owner follow-up: objections get an LLM-written, bank-grounded reply (metered; never for protective classes): criticism first, a product question
    // only when no approved FAQ answers it. Anything the objection composer declines keeps the old path (criticism acknowledgement / human).
    const rev = { id: e.id, platform: e.platform, postRef: e.post_ref, text: e.text, eventAt: e.event_at, parentRef: e.parent_ref, authorHash: e.author_hash, threadRef: e.thread_ref, ...(e.signals?.surface === 'live' && { surface: 'live' as const }) };
    const objectionsOn = ctx.overrides?.community?.objectionReplies === true;
    const objection = objectionsOn && cls.labels.includes('legitimate_criticism') ? await composeObjectionReply(pool, scope, rev, cls, eff, { llm: deps.llm ?? null, recentReplyHashes: ctx.recent }) : null;
    if (objection?.kind === 'reply') out = objection;
    else if (cls.labels.includes('legitimate_criticism') && !cls.labels.some(l => ['purchase_intent', 'price_question', 'availability', 'shipping_question', 'product_question'].includes(l))) {
      const lang = isTplLang(cls.lang) ? cls.lang : 'en'; const text = T[lang].criticism_ack[0]!; const facts = emptyFacts();
      const v = verifyReply({ text, lang, platform: e.platform, facts, allowUrl: false });
      out = v.ok ? { kind: 'reply' as const, via: 'public_reply' as const, text, lang, facts, linkId: null, templateKinds: ['criticism_ack' as const], generation: { mode: 'template' } } : { kind: 'escalate' as const, category: 'verifier_rejected' as const, reason: v.violations.join(','), severity: 'low' as const };
    } else {
      out = await composeReply(pool, scope, rev, cls, d.account_id, eff, cdeps);
      if (objectionsOn && out.kind === 'escalate' && out.reason === 'no_approved_answer_for_product_question') { const o = await composeObjectionReply(pool, scope, rev, cls, eff, { llm: deps.llm ?? null, recentReplyHashes: ctx.recent }); if (o?.kind === 'reply') out = o; }
    }
    // community_respond runs per event, so several respondBrand runs can pick the same PLANNED decision. Only the run that still finds it PLANNED and
    // uncomposed may hold / leave it: a stale compose must never overwrite a decision another run already composed or SENT (its own sent text would read as a duplicate).
    const applied = await withScope(pool, scope, async c => {
      if (out.kind === 'reply') await c.query(`UPDATE oge.community_decisions SET action=$2, reply_text=$3, reply_lang=$4, facts=$5, link_id=$6, verifier='{"ok":true}', generation=$7, updated_at=$8 WHERE id=$1 AND state='PLANNED'`,
        [d.id, out.via === 'private_reply' ? 'private_reply' : 'reply', out.text, out.lang, JSON.stringify(out.facts), out.linkId, JSON.stringify(out.generation), now]);
      else if (out.kind === 'escalate') {
        if (!(await c.query(`UPDATE oge.community_decisions SET state='HELD', reason=$2, updated_at=$3 WHERE id=$1 AND state='PLANNED' AND reply_text IS NULL`, [d.id, out.reason.slice(0, 300), now])).rowCount) return false;
        await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary, draft_reply) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, e.id, out.category === 'other' ? 'other' : out.category, out.severity, `No automatic reply: ${out.reason}`.slice(0, 500), out.draft ?? null]);
      } else if (out.kind === 'defer') await c.query(`UPDATE oge.community_decisions SET reason=$2, updated_at=$3 WHERE id=$1 AND state='PLANNED'`, [d.id, out.reason, now]);
      else if (!(await c.query(`UPDATE oge.community_decisions SET state='NOOP', reason=$2, updated_at=$3 WHERE id=$1 AND state='PLANNED' AND reply_text IS NULL`, [d.id, out.reason, now])).rowCount) return false;
      return true;
    });
    if (!applied) return sendDecision(pool, scope, decisionId, deps);   // another run got there first: report its outcome (ALREADY_SENT / its state), never re-decide
    if (out.kind === 'defer') return { status: 'BLOCKED', reason: out.reason, retryAfterMs: out.retryAfterMs };
    if (out.kind === 'escalate') return { status: 'HELD', reason: out.reason };
    if (out.kind === 'leave') return { status: 'NOOP', reason: out.reason };
  }
  void sha256; void loadPolicy;
  return sendDecision(pool, scope, decisionId, deps);
}
