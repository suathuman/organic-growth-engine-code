/**
 * Comment→DM funnel (research 2026-12-02 §3.2 #5, §9.2): private replies have their OWN caps (0043), clamped to Meta's 750/h; a capped lane
 * defers (no human escalation, no lost comment); the 7-day window is re-checked at send; the queue drains oldest comment first; the backlog
 * projection alerts before comments are lost. Real-HTTP fake Graph API, oge_test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asOperator, operatorPool } from '../helpers/db.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { triageBrand } from '../../engines/community/triage.js';
import { respondBrand } from '../../engines/community/respond.js';
import { privateReplyBacklog, projectBacklog } from '../../engines/community/backlog.js';
import { graphCommunityAdapter, parseMetaCommentWebhook } from '../../integrations/meta/community-graph.js';
import { requestStop } from '../../guardian/emergency-stop/stop.js';
import { COMMUNITY_TOKEN, startFakeCommunityGraph, type FakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { approveKnowledge, makeWorld, type World } from '../fixtures/fake-community-world.js';
import { DM_DISCLOSURE, DM_DISCLOSURE_BASIC } from '../../engines/community/templates.js';
import { recordOwnerOverrides } from '../../apps/operator/owner-overrides.js';
import { validateDelegation } from '../../apps/operator/community-delegation.js';

const PEPPER = 'pepper-caps'; const MEDIA = '17800000000043001'; const MEDIA2 = '17800000000043002';
let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers) await c(); await app.end(); await op.end(); });
interface Env { w: World; g: FakeCommunityGraph; ig: string; adapter: ReturnType<typeof graphCommunityAdapter>; seq: number }
async function env(o: Parameters<typeof makeWorld>[2] = {}, community: object = {}): Promise<Env> {
  const w = await makeWorld(app, op, { label: 'caps', platforms: ['instagram'], privateReply: true, profileLink: false, ...o }); const ig = w.accounts.instagram!.subject;
  const g = await startFakeCommunityGraph({ [ig]: 'instagram' }); g.addMedia(ig, MEDIA); g.addMedia(ig, MEDIA2); closers.push(() => g.close());
  const slug = (await withScope(app, { tenantId: w.tenantId }, c => c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [w.brandId]))).rows[0].slug as string;
  await recordOwnerOverrides(op, w.tenantId, { schema: 'oge.owner_overrides.v1', brandSlug: slug, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', community: { linkKeywords: ['HAIR'], ...community } }, { dryRun: false, actor: 'operator:test' });
  return { w, g, ig, adapter: graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN }), seq: 0 };
}
async function comment(e: Env, text: string, at = new Date(), o: { media?: string; author?: string } = {}) {
  const media = o.media ?? MEDIA; const c = e.g.seedComment({ media, text, authorId: o.author ?? `viewer${++e.seq}`, at });
  await ingestEvents(app, e.w.scope, [{ platform: 'instagram', accountRef: e.ig, providerEventId: c.id, postRef: media, parentRef: null, authorId: c.authorId, text, eventAt: at, source: 'poll' }], { pepper: PEPPER });
}
const deps = (e: Env, now?: Date) => ({ adapterFor: () => e.adapter, absentGraceMs: 0, ...(now && { now: () => now }) });
const run = async (e: Env, now?: Date) => { await triageBrand(app, e.w.scope, now ? { now: () => now } : {}); return respondBrand(app, e.w.scope, deps(e, now)); };
const escalations = (w: World) => withScope(app, w.scope, c => c.query(`SELECT category, summary FROM oge.community_escalations`)).then(r => r.rows);

describe('private-reply lane caps (0043)', () => {
  it('an exhausted public-reply cap does not block keyword DMs', async () => {
    const e = await env(); await withScope(app, e.w.scope, c => c.query(`UPDATE oge.community_policies SET daily_reply_cap=0`));   // narrowing: worker may
    await comment(e, 'how much is the sweater?'); for (let i = 0; i < 5; i++) await comment(e, i % 2 ? 'HAIR' : 'hair!!');
    const st = await run(e);
    expect(e.g.privateReplies).toHaveLength(5); expect(e.g.publicReplies).toHaveLength(0); expect(st.sent).toBe(5);
    expect(st.results.find(r => r.status === 'BLOCKED')?.reason).toBe('daily_reply_cap');
  });
  it('the private hourly cap defers the rest (no escalation, still PLANNED) and they go out in the next hour', async () => {
    const e = await env(); await withScope(app, e.w.scope, c => c.query(`UPDATE oge.community_policies SET private_reply_hourly_cap=2`));
    const t0 = new Date(); for (let i = 0; i < 5; i++) await comment(e, 'HAIR', new Date(t0.getTime() - (5 - i) * 60_000));
    const st = await run(e, t0);
    expect(e.g.privateReplies).toHaveLength(2); expect(st.blocked).toBeGreaterThanOrEqual(1); expect(st.held).toBe(0);
    expect(await escalations(e.w)).toHaveLength(0);
    const states = (await withScope(app, e.w.scope, c => c.query(`SELECT state FROM oge.community_decisions`))).rows.map(r => r.state);
    expect(states.filter(s => s === 'PLANNED')).toHaveLength(3);
    // oldest comment first: the two DMs answered the two oldest comments
    const sentTo = new Set(e.g.privateReplies.map(p => p.commentId)); const oldest = [...e.g.comments.values()].sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, 2).map(c => c.id);
    expect(oldest.every(id => sentTo.has(id))).toBe(true);
    await run(e, new Date(t0.getTime() + 61 * 60_000)); expect(e.g.privateReplies).toHaveLength(4);
  });
  it('raising a private cap is operator-only; the 750/h provider ceiling is a hard CHECK', async () => {
    const e = await env();
    await expect(withScope(app, e.w.scope, c => c.query(`UPDATE oge.community_policies SET private_reply_hourly_cap=500`))).rejects.toThrow(/oge_operator/);
    await asOperator({ tenantId: e.w.tenantId }, c => c.query(`UPDATE oge.community_policies SET private_reply_hourly_cap=750, private_reply_daily_cap=5000 WHERE brand_id=$1`, [e.w.brandId]));
    await expect(asOperator({ tenantId: e.w.tenantId }, c => c.query(`UPDATE oge.community_policies SET private_reply_hourly_cap=751 WHERE brand_id=$1`, [e.w.brandId]))).rejects.toThrow(/check/i);
    const d = { accountId: e.w.accounts.instagram!.id, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', autoClasses: ['purchase_intent'], privateReply: true, profileLinkSet: false, validDays: 14 };
    expect(validateDelegation({ ...d, privateHourlyCap: 800 })).toContain('privateHourlyCap(0..750)'); expect(validateDelegation({ ...d, privateHourlyCap: 750, privateDailyCap: 5000 })).toEqual([]);
  });
  it('the 7-day window is re-checked at send: a composed DM that would go out late fails visibly and is never sent', async () => {
    const e = await env(); const t0 = new Date(); await comment(e, 'HAIR', new Date(t0.getTime() - (7 * 24 - 2) * 3_600_000));
    const stop = await requestStop(app, { tenantId: e.w.tenantId }, 'brand', e.w.brandId, 'hold', 'test');
    await run(e, t0); expect(e.g.privateReplies).toHaveLength(0);
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT action, reply_text FROM oge.community_decisions`))).rows[0]).toMatchObject({ action: 'private_reply' });
    await asOperator({ tenantId: e.w.tenantId }, c => c.query(`UPDATE oge.stops SET active=false, cleared_at=now() WHERE id=$1`, [stop]));
    const st = await run(e, new Date(t0.getTime() + 3 * 3_600_000));
    expect(e.g.privateReplies).toHaveLength(0); expect(st.results[0]).toMatchObject({ status: 'FAILED', reason: 'private_reply_window_expired' });
  });
  it('backlog projection: alerts (one escalation) when the queue cannot drain inside the window at the current caps', async () => {
    const e = await env(); await withScope(app, e.w.scope, c => c.query(`UPDATE oge.community_policies SET private_reply_hourly_cap=1, private_reply_daily_cap=1`));
    const t0 = new Date(); for (let i = 0; i < 4; i++) await comment(e, 'HAIR', new Date(t0.getTime() - (6 * 24) * 3_600_000 + i * 60_000));
    await triageBrand(app, e.w.scope, { now: () => t0 });
    const [b] = await privateReplyBacklog(app, e.w.scope, { now: () => t0, alert: true });
    expect(b).toMatchObject({ pending: 4, hourlyCeiling: 1, dailyCap: 1 }); expect(b!.atRisk).toBe(2);
    const esc = await escalations(e.w); expect(esc).toHaveLength(1); expect(esc[0].summary).toMatch(/after the 7-day window/);
  });
});

describe('looser keyword matcher end to end', () => {
  it('keyword variants in other languages get a DM in an allowed language (policy en only); a sentence with the keyword does not', async () => {
    const e = await env(); await withScope(app, e.w.scope, c => c.query(`UPDATE oge.community_policies SET reply_languages='{en}'`));   // narrowing
    for (const t of ['hair bitte', 'HAIR per favore 🙏', 'link svp', 'my hair is falling out']) await comment(e, t);
    const st = await run(e); expect(st.held).toBe(0);
    expect(e.g.privateReplies).toHaveLength(3); for (const p of e.g.privateReplies) expect(p.text).toContain(e.w.host);
    const nm = (await withScope(app, e.w.scope, c => c.query(`SELECT signals FROM oge.community_events WHERE text='my hair is falling out'`))).rows[0].signals;
    expect(nm.keywordNearMiss).toMatchObject({ token: 'hair' });
  });
});

describe('lane-first selection', () => {
  it('a stuck public backlog (cap 0, many older questions) never keeps keyword comments out of the batch', async () => {
    const e = await env(); await withScope(app, e.w.scope, c => c.query(`UPDATE oge.community_policies SET daily_reply_cap=0`));
    const t0 = Date.now(); for (let i = 0; i < 9; i++) await comment(e, 'how much is the sweater?', new Date(t0 - 3_600_000 + i * 1000));
    await comment(e, 'HAIR', new Date(t0 - 60_000)); await comment(e, 'hair pls', new Date(t0 - 30_000));
    await triageBrand(app, e.w.scope, {}); const st = await respondBrand(app, e.w.scope, { ...deps(e), }, { limit: 2 });
    expect(e.g.privateReplies).toHaveLength(2); expect(st.processed).toBeLessThanOrEqual(2);
  });
});

describe('7-day per-user link cool-down', () => {
  it("default scope 'user': the same person gets ONE link per 7 days across posts; the repeat is a quiet NOOP (no escalation)", async () => {
    const e = await env(); await comment(e, 'HAIR', new Date(), { author: 'same' }); await run(e);
    await comment(e, 'hair please', new Date(), { author: 'same', media: MEDIA2 }); const st = await run(e);
    expect(e.g.privateReplies).toHaveLength(1); expect(st.held).toBe(0); expect(await escalations(e.w)).toHaveLength(0);
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT state, reason FROM oge.community_decisions ORDER BY created_at DESC LIMIT 1`))).rows[0]).toEqual({ state: 'NOOP', reason: 'link_cooldown' });
    await comment(e, 'HAIR', new Date(), { author: 'other' }); await run(e); expect(e.g.privateReplies).toHaveLength(2);
  });
  it("owner scope 'user_post': a keyword answer on a NEW post gets its link; the same post again does not", async () => {
    const e = await env({}, { linkCooldownScope: 'user_post' });
    await comment(e, 'HAIR', new Date(), { author: 'same' }); await run(e);
    await comment(e, 'HAIR', new Date(), { author: 'same', media: MEDIA2 }); await run(e); expect(e.g.privateReplies).toHaveLength(2);
    await comment(e, 'hair pls', new Date(), { author: 'same', media: MEDIA2 }); await run(e); expect(e.g.privateReplies).toHaveLength(2);
  });
  it('a link that never went out (window expired at send) does not start a cool-down', async () => {
    const e = await env(); const t0 = new Date();
    await comment(e, 'HAIR', new Date(t0.getTime() - (7 * 24 - 1) * 3_600_000), { author: 'late' });
    const stop = await requestStop(app, { tenantId: e.w.tenantId }, 'brand', e.w.brandId, 'hold', 'test'); await run(e, t0);
    await asOperator({ tenantId: e.w.tenantId }, c => c.query(`UPDATE oge.stops SET active=false, cleared_at=now() WHERE id=$1`, [stop]));
    const t1 = new Date(t0.getTime() + 2 * 3_600_000); await run(e, t1); expect(e.g.privateReplies).toHaveLength(0);
    await comment(e, 'HAIR', t1, { author: 'late', media: MEDIA2 }); await run(e, t1); expect(e.g.privateReplies).toHaveLength(1);
  });
});

describe('first DM: disclosure + human path, owner-approved copy', () => {
  it('every automated first DM ends with the disclosure in its language; while inbound handling is off it promises no reply keywords', async () => {
    const e = await env(); await comment(e, 'HAIR'); await comment(e, 'hair bitte'); await run(e);
    const texts = e.g.privateReplies.map(p => p.text); expect(texts).toHaveLength(2);
    expect(texts.some(t => t.endsWith(DM_DISCLOSURE_BASIC.en))).toBe(true); expect(texts.some(t => t.endsWith(DM_DISCLOSURE_BASIC.de))).toBe(true);
    for (const t of texts) expect(t).not.toMatch(/STOP|HUMAN|MENSCH/);
    // with the operator-enabled messaging flag the HUMAN / STOP keywords are offered (they are handled by dm.ts)
    const m = await env(); await asOperator({ tenantId: m.w.tenantId }, c => c.query(`UPDATE oge.community_policies SET messaging_enabled=true WHERE brand_id=$1`, [m.w.brandId]));
    await comment(m, 'HAIR'); await run(m); expect(m.g.privateReplies[0]!.text.endsWith(DM_DISCLOSURE.en)).toBe(true);
  });
  it("the owner's approved sequence-A copy replaces the generic line verbatim (its claims are approved text), placeholders from facts", async () => {
    const e = await env();
    await approveKnowledge(op, e.w, { kind: 'brand_fact', key: 'dm_template:A', lang: 'en', answer: "Here's the 2-min nightly scalp routine from the video 👇 {{link}} Scalp care, not a cure. Questions? Just reply." });
    await comment(e, 'HAIR'); const st = await run(e); expect(st.sent).toBe(1);
    const t = e.g.privateReplies[0]!.text;
    expect(t).toMatch(/^Here's the 2-min nightly scalp routine from the video 👇 https:\/\//); expect(t).toContain('Scalp care, not a cure.'); expect(t.endsWith(DM_DISCLOSURE_BASIC.en)).toBe(true);
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT generation FROM oge.community_decisions`))).rows[0].generation.mode).toBe('owner_template');
  });
});

describe('IG Live and duplicate webhooks', () => {
  const hook = (ig: string, field: string, id: string, extra: object = {}) => ({ object: 'instagram', entry: [{ id: ig, time: Math.floor(Date.now() / 1000), changes: [{ field, value: { id, text: 'HAIR', from: { id: `fan-${id}` }, media: { id: MEDIA, ...extra } } }] }] });
  it('a Live comment never gets a private reply while the broadcast state is unknown (fail closed); a feed comment does', async () => {
    const e = await env();
    const live = parseMetaCommentWebhook(hook(e.ig, 'live_comments', '17999000000000001'), 'instagram'); expect(live[0]!.surface).toBe('live');
    const feed = parseMetaCommentWebhook(hook(e.ig, 'comments', '17999000000000002'), 'instagram');
    for (const ev of [...live, ...feed]) { e.g.seedComment({ id: ev.providerEventId, media: MEDIA, text: ev.text, authorId: ev.authorId! }); }
    await ingestEvents(app, e.w.scope, [...live, ...feed], { pepper: PEPPER }); await run(e);
    expect(e.g.privateReplies.map(p => p.commentId)).toEqual(['17999000000000002']);
    const d = (await withScope(app, e.w.scope, c => c.query(`SELECT d.state, d.reason, e.signals->>'surface' AS surface FROM oge.community_decisions d JOIN oge.community_events e ON e.id=d.event_id WHERE e.provider_event_id='17999000000000001'`))).rows[0];
    expect(d).toMatchObject({ surface: 'live', state: 'HELD' }); expect(d.reason).toMatch(/no_link_channel/);
  });
  it('boosted/ad posts: a duplicate comment webhook (with ad_id) is deduplicated by the provider comment id — one DM', async () => {
    const e = await env(); const a = parseMetaCommentWebhook(hook(e.ig, 'comments', '17999000000000003'), 'instagram'); const b = parseMetaCommentWebhook(hook(e.ig, 'comments', '17999000000000003', { ad_id: '120200000000001' }), 'instagram');
    e.g.seedComment({ id: '17999000000000003', media: MEDIA, text: 'HAIR', authorId: 'fan-x' });
    const s1 = await ingestEvents(app, e.w.scope, a, { pepper: PEPPER }); const s2 = await ingestEvents(app, e.w.scope, b, { pepper: PEPPER });
    expect(s1.inserted).toBe(1); expect(s2.duplicates).toBe(1); await run(e); expect(e.g.privateReplies).toHaveLength(1);
  });
});

describe('projectBacklog (pure)', () => {
  const now = new Date('2026-12-02T00:00:00Z'); const W = 7 * 86_400_000; const h = (x: number) => new Date(now.getTime() - x * 3_600_000);
  it('counts expired and at-risk comments at a sustained rate (min of hourly and daily/24)', () => {
    expect(projectBacklog([h(1), h(2)], now, W, 750, 5000).atRisk).toBe(0);
    expect(projectBacklog([h(24 * 8)], now, W, 750, 5000)).toMatchObject({ expired: 1, atRisk: 0 });
    // 500 comments from 6.5 days ago, 30/day (the old shared default): ~16.7 days to drain -> almost all lost
    const many = Array.from({ length: 500 }, () => h(24 * 6.5));
    expect(projectBacklog(many, now, W, 10, 30).atRisk).toBe(485);   // 12 h left at 1.25/h => 15 answered
    expect(projectBacklog(many, now, W, 750, 5000).atRisk).toBe(0);
  });
});
