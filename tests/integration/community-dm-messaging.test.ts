/**
 * Comment→DM follow-ups behind the flag (0044 messaging_enabled + runtime inboundMessaging): sequence B (opt-in → link → one nudge), STOP,
 * HUMAN / medical hand-off, 24h window, data minimisation (no inbound text stored). Signed webhook bodies + real-HTTP fake Graph API, oge_test.
 */
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asOperator, operatorPool } from '../helpers/db.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { triageBrand } from '../../engines/community/triage.js';
import { respondBrand } from '../../engines/community/respond.js';
import { classifyDm, planNudges, sendPlannedDms } from '../../engines/community/dm.js';
import { DM_DISCLOSURE } from '../../engines/community/templates.js';
import { graphCommunityAdapter, parseMetaMessagingWebhook } from '../../integrations/meta/community-graph.js';
import { receiveMessagingWebhook } from '../../integrations/meta/community-webhook.js';
import { COMMUNITY_TOKEN, sign, startFakeCommunityGraph, type FakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { approveKnowledge, makeWorld, type World } from '../fixtures/fake-community-world.js';
import { recordOwnerOverrides } from '../../apps/operator/owner-overrides.js';

const PEPPER = 'pepper-dm'; const SECRET = 'app-secret-dm'; const MEDIA = '17800000000044001';
let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers) await c(); await app.end(); await op.end(); });
interface Env { w: World; g: FakeCommunityGraph; ig: string; adapter: ReturnType<typeof graphCommunityAdapter>; mid: number }
const B = { first: 'Hey! Want the 2-min routine + link? Reply YES 👊', link: 'Here you go: {{link}} 2 minutes a night, no pills, no prescription.', nudge: 'Quick one: not sure which pack? Most start with the full programme: {{link}}' };
async function env(o: { messaging?: boolean; sequence?: 'A' | 'B'; nudge?: boolean; scope?: 'user' | 'user_post' } = {}): Promise<Env> {
  const w = await makeWorld(app, op, { label: 'dm', platforms: ['instagram'], privateReply: true, profileLink: false }); const ig = w.accounts.instagram!.subject;
  const g = await startFakeCommunityGraph({ [ig]: 'instagram' }); g.addMedia(ig, MEDIA); closers.push(() => g.close());
  const slug = (await withScope(app, { tenantId: w.tenantId }, c => c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [w.brandId]))).rows[0].slug as string;
  await recordOwnerOverrides(op, w.tenantId, { schema: 'oge.owner_overrides.v1', brandSlug: slug, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', community: { linkKeywords: ['HAIR'], dmSequence: o.sequence ?? 'B', ...(o.scope && { linkCooldownScope: o.scope }) } }, { dryRun: false, actor: 'operator:test' });
  if (o.messaging !== false) await asOperator({ tenantId: w.tenantId }, c => c.query(`UPDATE oge.community_policies SET messaging_enabled=true WHERE brand_id=$1`, [w.brandId]));
  await approveKnowledge(op, w, { kind: 'brand_fact', key: 'dm_template:B', lang: 'en', answer: B.first });
  await approveKnowledge(op, w, { kind: 'brand_fact', key: 'dm_template:B_link', lang: 'en', answer: B.link });
  if (o.nudge !== false) await approveKnowledge(op, w, { kind: 'brand_fact', key: 'dm_template:B_nudge', lang: 'en', answer: B.nudge });
  return { w, g, ig, adapter: graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN }), mid: 0 };
}
async function comment(e: Env, author: string, text = 'HAIR', media = MEDIA) {
  const at = new Date(); const c = e.g.seedComment({ media, text, authorId: author, at });
  await ingestEvents(app, e.w.scope, [{ platform: 'instagram', accountRef: e.ig, providerEventId: c.id, postRef: media, parentRef: null, authorId: author, text, eventAt: at, source: 'poll' }], { pepper: PEPPER });
}
const run = async (e: Env) => { await triageBrand(app, e.w.scope, {}); return respondBrand(app, e.w.scope, { adapterFor: () => e.adapter, absentGraceMs: 0, pepper: PEPPER }); };
const dmBody = (e: Env, sender: string, text: string, mid = `mid.${++e.mid}.${crypto.randomUUID().slice(0, 6)}`) => Buffer.from(JSON.stringify({ object: 'instagram', entry: [{ id: e.ig, time: Math.floor(Date.now() / 1000),
  messaging: [{ sender: { id: sender }, recipient: { id: e.ig }, timestamp: Date.now(), message: { mid, text } }] }] }));
const inbound = (e: Env, body: Buffer, flag = true) => receiveMessagingWebhook(app, { rawBody: body, headers: { 'x-hub-signature-256': sign(body, SECRET) }, appSecret: SECRET, pepper: PEPPER, inboundMessaging: flag });
const say = async (e: Env, sender: string, text: string) => { e.g.userMessaged(sender); return inbound(e, dmBody(e, sender, text)); };
const send = (e: Env, now?: Date) => sendPlannedDms(app, e.w.scope, { adapterFor: () => e.adapter, ...(now && { now: () => now }) });
const thread = (e: Env) => withScope(app, e.w.scope, c => c.query(`SELECT * FROM oge.community_dm_threads ORDER BY created_at`)).then(r => r.rows);

describe('sequence B behind the messaging flag', () => {
  it('first DM = approved opt-in question (no link) + disclosure; YES opens the window → link with per-post UTM; a webhook retry is a duplicate', async () => {
    const e = await env(); await comment(e, 'viewer1'); expect((await run(e)).sent).toBe(1);
    const first = e.g.privateReplies[0]!.text; expect(first.startsWith(B.first)).toBe(true); expect(first).not.toMatch(/https?:/); expect(first.endsWith(DM_DISCLOSURE.en)).toBe(true);
    const [t] = await thread(e); expect(t).toMatchObject({ sequence: 'B', step: 'FIRST_SENT', recipient_ref: null }); expect(t.recipient_hash).toMatch(/^[0-9a-f]{64}$/);
    const body = dmBody(e, 'psid-viewer1', 'Yes please!'); e.g.userMessaged('psid-viewer1');
    const r = await inbound(e, body); expect(r).toMatchObject({ status: 'accepted', recorded: 1 }); expect((r as { results: Array<{ action: string }> }).results[0]!.action).toBe('link_planned');
    expect(await inbound(e, body)).toMatchObject({ status: 'accepted', duplicate: true });
    const sent = await send(e); expect(sent).toEqual([expect.objectContaining({ status: 'SENT' })]);
    const m = e.g.dmMessages[0]!; expect(m.recipient).toBe('psid-viewer1'); expect(m.text).toMatch(/^Here you go: https:\/\//); expect(m.text.endsWith(DM_DISCLOSURE.en)).toBe(true);
    const u = new URL(m.text.match(/https:\/\/\S+/)![0]); expect(u.searchParams.get('utm_term')).toBe('dm'); expect(u.searchParams.get('utm_content')).toBe(`m-${MEDIA}`);
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT method FROM oge.conversion_links WHERE url=$1`, [u.toString()]))).rows[0].method).toBe('messaging');
    expect(await send(e)).toEqual([]); expect(e.g.dmMessages).toHaveLength(1);                         // nothing planned twice
    // inbound text is never stored
    const ins = (await withScope(app, e.w.scope, c => c.query(`SELECT text, kind, text_sha256 FROM oge.community_dm_messages WHERE direction='in'`))).rows;
    expect(ins).toEqual([expect.objectContaining({ text: null, kind: 'yes' })]);
  });
  it('one nudge ~20h later inside the window, only with approved copy and only if the link was not clicked; never after 24h', async () => {
    const e = await env(); await comment(e, 'viewer1'); await run(e); await say(e, 'psid-viewer1', 'YES'); await send(e);
    const t0 = Date.now();
    expect(await planNudges(app, e.w.scope, { now: () => new Date(t0 + 10 * 3_600_000) })).toBe(0);
    expect(await planNudges(app, e.w.scope, { now: () => new Date(t0 + 21 * 3_600_000) })).toBe(1);
    expect(await planNudges(app, e.w.scope, { now: () => new Date(t0 + 21 * 3_600_000) })).toBe(0);  // at most one
    expect(await send(e, new Date(t0 + 21 * 3_600_000))).toEqual([expect.objectContaining({ status: 'SENT' })]); expect(e.g.dmMessages[1]!.text.startsWith('Quick one:')).toBe(true);
    // no approved nudge copy => no nudge; a click => no nudge; past the window => cancelled
    const n = await env({ nudge: false }); await comment(n, 'v2'); await run(n); await say(n, 'psid-v2', 'yes'); await send(n);
    expect(await planNudges(app, n.w.scope, { now: () => new Date(t0 + 21 * 3_600_000) })).toBe(1);
    expect(await send(n, new Date(t0 + 21 * 3_600_000))).toEqual([expect.objectContaining({ status: 'CANCELLED', reason: 'no_approved_nudge_copy' })]);
    const k = await env(); await comment(k, 'v3'); await run(k); await say(k, 'psid-v3', 'yes'); await send(k);
    const link = (await thread(k))[0].link_id; await withScope(app, k.w.scope, c => c.query(`INSERT INTO oge.conversion_signals(tenant_id, brand_id, link_id, kind, source) VALUES ($1,$2,$3,'click','test')`, [k.w.tenantId, k.w.brandId, link]));
    expect(await planNudges(app, k.w.scope, { now: () => new Date(t0 + 21 * 3_600_000) })).toBe(0);
    const late = await env(); await comment(late, 'v4'); await run(late); await say(late, 'psid-v4', 'yes');
    expect(await send(late, new Date(Date.now() + 25 * 3_600_000))).toEqual([expect.objectContaining({ status: 'CANCELLED', reason: 'outside_24h_window' })]); expect(late.g.dmMessages).toHaveLength(0);
  });
});

describe('STOP, HUMAN, medical, flags', () => {
  it('STOP (any language) opts the person out: thread closed, raw id erased, no further DM — even on a new keyword comment', async () => {
    const e = await env(); await comment(e, 'viewer9'); await run(e);
    const r = await say(e, 'psid-viewer9', 'STOPP'); expect((r as { results: Array<{ action: string }> }).results[0]!.action).toBe('opted_out');
    const [t] = await thread(e); expect(t).toMatchObject({ step: 'OPTED_OUT', recipient_ref: null });
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT opted_out FROM oge.community_user_state WHERE author_hash=$1`, [t.author_hash]))).rows[0].opted_out).toBe(true);
    await say(e, 'psid-viewer9', 'yes'); expect(await send(e)).toEqual([]);
    await comment(e, 'viewer9', 'hair please'); await run(e); expect(e.g.privateReplies).toHaveLength(1);
  });
  it('HUMAN and medical questions go to a human (escalation, automation stops); the medical text is not stored anywhere', async () => {
    const e = await env(); await comment(e, 'h1'); await comment(e, 'h2'); await run(e);
    await say(e, 'psid-h1', 'can I talk to a real person?');
    const secret = 'I take finasteride and my doctor said my scalp has psoriasis, is it safe?';
    await say(e, 'psid-h2', secret); await say(e, 'psid-h2', 'yes');
    expect(await send(e)).toEqual([]);
    const esc = (await withScope(app, e.w.scope, c => c.query(`SELECT category, severity, summary FROM oge.community_escalations ORDER BY created_at`))).rows;
    expect(esc.map(x => x.category).sort()).toEqual(['medical_legal', 'other']); expect(JSON.stringify(esc)).not.toContain('finasteride');
    expect((await thread(e)).map(t => t.step)).toEqual(['HUMAN', 'HUMAN']);
    const dump = JSON.stringify((await withScope(app, e.w.scope, c => c.query(`SELECT * FROM oge.community_dm_messages`))).rows); expect(dump).not.toContain('finasteride');
    // the durable webhook inbox keeps only a redacted copy: no message text, no raw sender id
    const inbox = (await withScope(app, { tenantId: e.w.tenantId }, c => c.query(`SELECT convert_from(body, 'UTF8') AS b FROM oge.inbox WHERE provider_account_ref=$1 AND topic='messages'`, [e.ig]))).rows.map(r => r.b as string);
    expect(inbox.length).toBeGreaterThanOrEqual(3); for (const b of inbox) { expect(b).not.toContain('finasteride'); expect(b).not.toContain('psid-h2'); expect(b).toContain('text_sha256'); }
  });
  it('flags: runtime flag off => authenticated but nothing stored; policy flag off => no thread, no record; enabling is operator-only', async () => {
    const e = await env(); await comment(e, 'f1'); await run(e);
    expect(await inbound(e, dmBody(e, 'psid-f1', 'yes'), false)).toEqual({ status: 'ignored', reason: 'FLAG_OFF' });
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT count(*)::int n FROM oge.community_dm_messages`))).rows[0].n).toBe(0);
    const off = await env({ messaging: false }); await comment(off, 'f2'); await run(off);
    expect(off.g.privateReplies[0]!.text).toMatch(/https:\/\//);                     // B needs messaging: falls back to the link-first DM
    expect(await thread(off)).toEqual([]);
    expect((await say(off, 'psid-f2', 'yes') as { results: Array<{ status: string }> }).results[0]!.status).toBe('disabled');
    await expect(withScope(app, off.w.scope, c => c.query(`UPDATE oge.community_policies SET messaging_enabled=true`))).rejects.toThrow(/oge_operator/);
    const bad = dmBody(e, 'psid-f1', 'yes'); expect(await receiveMessagingWebhook(app, { rawBody: bad, headers: { 'x-hub-signature-256': sign(bad, 'wrong') }, appSecret: SECRET, pepper: PEPPER, inboundMessaging: true })).toEqual({ status: 'rejected', reason: 'BAD_SIGNATURE' });
  });
  it('sequence A: the first DM has the link; a later YES does nothing automated', async () => {
    const e = await env({ sequence: 'A' }); await comment(e, 'a1'); await run(e); expect(e.g.privateReplies[0]!.text).toMatch(/https:\/\//);
    expect((await thread(e))[0]).toMatchObject({ sequence: 'A', step: 'LINK_SENT' });
    await say(e, 'psid-a1', 'yes'); expect(await send(e)).toEqual([]);
  });
});

describe('repeat commenters and stuck sends', () => {
  it("owner scope 'user_post': the same person on a NEW post is asked again and gets that post's link (one link per thread AND comment)", async () => {
    const e = await env({ scope: 'user_post' }); const M2 = '17800000000044002'; e.g.addMedia(e.ig, M2);
    await comment(e, 'rep'); await run(e); await say(e, 'psid-rep', 'yes'); await send(e);
    await comment(e, 'rep', 'hair please', M2); await run(e); expect(e.g.privateReplies).toHaveLength(2);
    await say(e, 'psid-rep', 'yes'); expect(await send(e)).toEqual([expect.objectContaining({ status: 'SENT' })]);
    expect(e.g.dmMessages).toHaveLength(2); expect(new URL(e.g.dmMessages[1]!.text.match(/https:\/\/\S+/)![0]).searchParams.get('ref')).toBe(`m-${M2}`);
    // default scope: within 7 days the opt-in question is not asked again at all
    const d = await env(); d.g.addMedia(d.ig, M2); await comment(d, 'rep'); await run(d); await say(d, 'psid-rep', 'yes'); await send(d);
    await comment(d, 'rep', 'HAIR', M2); await run(d); expect(d.g.privateReplies).toHaveLength(1);
  });
  it('a person whose thread is with a human gets the plain link-first DM on a new comment, not the opt-in question', async () => {
    const e = await env({ scope: 'user_post' }); const M2 = '17800000000044003'; e.g.addMedia(e.ig, M2);
    await comment(e, 'hh'); await run(e); await say(e, 'psid-hh', 'HUMAN please');
    await comment(e, 'hh', 'HAIR', M2); await run(e); expect(e.g.privateReplies[1]!.text).toMatch(/https:\/\//);
  });
  it('a YES whose link cannot go out (window passed) escalates to a human; a send stuck in QUEUED is held, never resent', async () => {
    const e = await env(); await comment(e, 'w1'); await run(e); await say(e, 'psid-w1', 'yes');
    expect(await send(e, new Date(Date.now() + 25 * 3_600_000))).toEqual([expect.objectContaining({ status: 'CANCELLED', reason: 'outside_24h_window' })]);
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT summary FROM oge.community_escalations`))).rows[0].summary).toMatch(/replied YES/);
    const s = await env(); await comment(s, 'w2'); await run(s); await say(s, 'psid-w2', 'yes');
    await withScope(app, s.w.scope, c => c.query(`UPDATE oge.community_dm_messages SET state='QUEUED', text='x', updated_at=now() - interval '1 hour' WHERE direction='out'`));
    expect(await send(s)).toEqual([]); expect(s.g.dmMessages).toHaveLength(0);
    expect((await withScope(app, s.w.scope, c => c.query(`SELECT state, reason FROM oge.community_dm_messages WHERE direction='out'`))).rows[0]).toEqual({ state: 'HELD', reason: 'stale_queued_unknown_outcome' });
  });
});

describe('pure parts', () => {
  it('classifyDm', () => {
    for (const t of ['STOP', 'stop', 'Stopp', 'arrête', 'basta', 'unsubscribe', 'please stop messaging me', 'nein danke']) expect(classifyDm(t, null).kind).toBe('stop');
    for (const t of ['yes', 'YES!', 'Yes please', 'ja', 'oui', 'sí', 'evet', 'да', '👍']) expect(classifyDm(t, null).kind).toBe('yes');
    for (const t of ['HUMAN', 'Mensch bitte', 'can I speak to a real person']) expect(classifyDm(t, null).kind).toBe('human');
    expect(classifyDm('my dermatologist prescribed minoxidil, can I combine?', null)).toMatchObject({ kind: 'medical', escalation: { category: 'medical_legal' } });
    expect(classifyDm('my order never arrived', null).escalation?.category).toBe('complaint');
    expect(classifyDm('how long does shipping take?', null).kind).toBe('question');
    expect(classifyDm('cool', null).kind).toBe('other'); expect(classifyDm('', 'YES').kind).toBe('yes');
  });
  it('parseMetaMessagingWebhook skips echoes and our own sends', () => {
    const b = { object: 'instagram', entry: [{ id: '1784', messaging: [
      { sender: { id: '999' }, recipient: { id: '1784' }, timestamp: 1, message: { mid: 'a', text: 'yes' } },
      { sender: { id: '1784' }, recipient: { id: '999' }, timestamp: 1, message: { mid: 'b', text: 'ours', is_echo: true } },
      { sender: { id: '998' }, recipient: { id: '1784' }, timestamp: 1, postback: { mid: 'c', title: 'Yes', payload: 'YES' } }] }] };
    expect(parseMetaMessagingWebhook(b, 'instagram').map(m => [m.senderId, m.mid, m.postbackPayload])).toEqual([['999', 'a', null], ['998', 'c', 'YES']]);
  });
});
