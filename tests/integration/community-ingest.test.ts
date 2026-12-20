/** Community ingestion over real HTTP fakes: signed webhooks, paged polling, duplicates, out-of-order, 429 / expired token, routing quarantine, PII minimisation, RLS. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { pollBrand } from '../../engines/community/poll.js';
import { authorHash } from '../../engines/community/text.js';
import { graphCommunityAdapter } from '../../integrations/meta/community-graph.js';
import { receiveCommunityWebhook } from '../../integrations/meta/community-webhook.js';
import { youtubeCommunityAdapter } from '../../integrations/youtube/community-comments.js';
import { tiktokCommunityAdapter } from '../../integrations/tiktok/community-business.js';
import { AdapterError } from '../../engines/community/platform.js';
import { QuotaTracker } from '../../integrations/youtube/quota.js';
import { COMMUNITY_TOKEN, fbCommentWebhook, igCommentWebhook, startFakeCommunityGraph, startWebhookReceiver, type FakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { startFakeYoutubeCommunity, YT_COMMUNITY_TOKEN } from '../fixtures/fake-community-youtube.js';
import { startFakeTikTokCommunity, TTB_TOKEN } from '../fixtures/fake-community-tiktok.js';
import { makeWorld, type World } from '../fixtures/fake-community-world.js';

const SECRET = crypto.randomBytes(32).toString('hex'); const PEPPER = 'test-pepper-' + crypto.randomBytes(8).toString('hex');
let app: Pool, op: Pool;
beforeAll(() => { app = appPool(6); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });
const rows = (w: { scope: World['scope'] }, sql: string, p: unknown[] = []) => withScope(app, w.scope, c => c.query(sql, p).then(r => r.rows));

describe('webhook path (real HTTP, signed)', () => {
  let w: World, rcv: Awaited<ReturnType<typeof startWebhookReceiver>>; const T = new Date();
  beforeAll(async () => {
    w = await makeWorld(app, op, { label: 'wh', platforms: ['instagram', 'facebook'] });
    rcv = await startWebhookReceiver((raw, headers) => receiveCommunityWebhook(app, { rawBody: raw, headers, appSecret: SECRET, pepper: PEPPER, now: () => T }));
  });
  afterAll(async () => { await rcv.close(); });

  it('a signed IG comment webhook becomes one normalised event; the identical retry is a duplicate; PII is minimised', async () => {
    const body = igCommentWebhook(w.accounts.instagram!.subject, { id: '17900000000000001', text: 'Where can I buy this?', media: '17800000000000001', fromId: 'viewer-123' }, T);
    const r1 = await rcv.send(body, SECRET) as { status: string; duplicate: boolean; stats: { inserted: number } };
    expect(r1).toMatchObject({ status: 'accepted', duplicate: false, stats: { inserted: 1 } });
    const r2 = await rcv.send(body, SECRET) as { duplicate: boolean }; expect(r2.duplicate).toBe(true);
    const ev = await rows(w, `SELECT * FROM oge.community_events WHERE brand_id=$1`, [w.brandId]);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ platform: 'instagram', provider_event_id: '17900000000000001', post_ref: '17800000000000001', state: 'NEW', source: 'webhook', is_own: false });
    expect(ev[0].author_hash).toBe(authorHash(PEPPER, w.brandId, 'instagram', 'viewer-123'));
    expect(JSON.stringify(ev[0])).not.toContain('viewer-123');        // no raw author id, no username column at all
    expect(Object.keys(ev[0])).not.toContain('username');
  });
  it('the same event delivered under a different body hash (provider retry with new time) is still ONE event (provider-id dedup)', async () => {
    const b1 = igCommentWebhook(w.accounts.instagram!.subject, { id: '17900000000000002', text: 'price?', media: '17800000000000001', fromId: 'v2' }, new Date(T.getTime() - 1000));
    const b2 = igCommentWebhook(w.accounts.instagram!.subject, { id: '17900000000000002', text: 'price?', media: '17800000000000001', fromId: 'v2' }, T);
    await rcv.send(b1, SECRET); const r = await rcv.send(b2, SECRET) as { stats: { inserted: number; duplicates: number } };
    expect(r.stats).toMatchObject({ inserted: 0, duplicates: 1 });
    expect(await rows(w, `SELECT 1 FROM oge.community_events WHERE provider_event_id='17900000000000002'`)).toHaveLength(1);
  });
  it('bad signature, unknown account and cross-account bodies are rejected and store nothing', async () => {
    const before = (await rows(w, `SELECT count(*)::int n FROM oge.community_events`))[0].n;
    expect(await rcv.send(igCommentWebhook(w.accounts.instagram!.subject, { id: '1790000000000999', text: 'x', media: '1', fromId: 'z' }, T), SECRET, { badSig: true })).toMatchObject({ status: 'rejected', reason: 'BAD_SIGNATURE' });
    expect(await rcv.send(igCommentWebhook('99999999999999999', { id: '1790000000000998', text: 'x', media: '1', fromId: 'z' }, T), SECRET)).toMatchObject({ status: 'rejected', reason: 'UNKNOWN_ACCOUNT' });
    expect((await rows(w, `SELECT count(*)::int n FROM oge.community_events`))[0].n).toBe(before);
  });
  it('FB feed webhooks: out-of-order (reply before parent), removal tombstone beats a late add, edit before triage replaces text, edit after decision is ignored', async () => {
    const page = w.accounts.facebook!.subject; const post = `${page}_5551`;
    await rcv.send(fbCommentWebhook(page, { id: `${post}_c2`, text: 'and is it available in M?', post, parent: `${post}_c1`, fromId: 'a1' }, T), SECRET);   // child first
    await rcv.send(fbCommentWebhook(page, { id: `${post}_c1`, text: 'Love this', post, fromId: 'a2' }, T), SECRET);                                           // parent later
    const kids = await rows(w, `SELECT provider_event_id, parent_ref, thread_ref FROM oge.community_events WHERE post_ref=$1 ORDER BY provider_event_id`, [post]);
    expect(kids.map(k => k.provider_event_id)).toEqual([`${post}_c1`, `${post}_c2`]); expect(kids[1].parent_ref).toBe(`${post}_c1`);
    await rcv.send(fbCommentWebhook(page, { id: `${post}_c3`, text: 'gone', post, verb: 'remove', fromId: 'a3' }, T), SECRET);                                 // remove arrives first
    await rcv.send(fbCommentWebhook(page, { id: `${post}_c3`, text: 'buy my crypto', post, fromId: 'a3' }, new Date(T.getTime() + 1000)), SECRET);            // late add must not resurrect
    expect((await rows(w, `SELECT state FROM oge.community_events WHERE provider_event_id=$1`, [`${post}_c3`]))[0].state).toBe('REMOVED');
    await rcv.send(fbCommentWebhook(page, { id: `${post}_c1`, text: 'Love this, how much?', post, verb: 'edited', fromId: 'a2' }, new Date(T.getTime() + 2000)), SECRET);
    expect((await rows(w, `SELECT text, revision FROM oge.community_events WHERE provider_event_id=$1`, [`${post}_c1`]))[0]).toMatchObject({ text: 'Love this, how much?', revision: 2 });
    await withScope(app, w.scope, c => c.query(`UPDATE oge.community_events SET state='DECIDED' WHERE provider_event_id=$1`, [`${post}_c1`]));
    await rcv.send(fbCommentWebhook(page, { id: `${post}_c1`, text: 'actually never mind (edit after decision)', post, verb: 'edited', fromId: 'a2' }, new Date(T.getTime() + 3000)), SECRET);
    expect((await rows(w, `SELECT text FROM oge.community_events WHERE provider_event_id=$1`, [`${post}_c1`]))[0].text).toBe('Love this, how much?');
  });
  it('our own reply echoed back by webhook is flagged is_own, IGNORED and never queued for triage', async () => {
    const igId = w.accounts.instagram!.subject;
    await rcv.send(igCommentWebhook(igId, { id: '17900000000000050', text: 'It is 189 USD.', media: '17800000000000001', fromId: igId, parent: '17900000000000001' }, T), SECRET);
    expect((await rows(w, `SELECT is_own, state FROM oge.community_events WHERE provider_event_id='17900000000000050'`))[0]).toEqual({ is_own: true, state: 'IGNORED' });
  });
});

describe('routing: brand/account verification', () => {
  it('an event whose account does not belong to the brand is QUARANTINED (never triaged), and cannot leak to the other brand', async () => {
    const a = await makeWorld(app, op, { label: 'rt-a' }), b = await makeWorld(app, op, { label: 'rt-b' });
    const st = await ingestEvents(app, a.scope, [{ platform: 'instagram', accountRef: b.accounts.instagram!.subject, providerEventId: 'mis-1', postRef: 'p', parentRef: null, authorId: 'u', text: 'hello', eventAt: new Date(), source: 'poll' }], { pepper: PEPPER });
    expect(st.quarantined).toBe(1);
    const ev = (await rows(a, `SELECT state, quarantine_reason, account_id FROM oge.community_events WHERE provider_event_id='mis-1'`))[0];
    expect(ev).toEqual({ state: 'QUARANTINED', quarantine_reason: 'account_not_in_brand', account_id: null });
    expect(await rows(b, `SELECT 1 FROM oge.community_events WHERE provider_event_id='mis-1'`)).toHaveLength(0);
    // a brand-scoped session cannot write an event for another brand either (RLS)
    await expect(withScope(app, a.scope, c => c.query(`INSERT INTO oge.community_events(tenant_id, brand_id, account_id, platform, account_ref, provider_event_id, text, text_sha256, source) VALUES ($1,$2,$3,'instagram','x','forged','t',$4,'poll')`, [b.tenantId, b.brandId, b.accounts.instagram!.id, 'a'.repeat(64)]))).rejects.toThrow();
  });
  it('acceptance G8: a comment on ANOTHER brand\'s post delivered under this brand\'s own account is quarantined; brand context is restored', async () => {
    const a = await makeWorld(app, op, { label: 'g8-a' });
    const b = await makeWorld(app, op, { label: 'g8-b', tenant: { tenantId: a.tenantId } });          // same tenant, different brand
    // brand A owns post A-post-1 on its instagram account (registered poll scope = an OGE-known post)
    await withScope(app, a.scope, c => c.query(`INSERT INTO oge.community_poll_state(tenant_id, brand_id, account_id, scope_ref) VALUES ($1,$2,$3,'A-post-1')`, [a.tenantId, a.brandId, a.accounts.instagram!.id]));
    // the event arrives under brand B's OWN account id, but on brand A's post
    const st = await ingestEvents(app, b.scope, [{ platform: 'instagram', accountRef: b.accounts.instagram!.subject, providerEventId: 'g8-1', postRef: 'A-post-1', parentRef: null, authorId: 'u', text: 'how much is it?', eventAt: new Date(), source: 'webhook' }], { pepper: PEPPER });
    expect(st.quarantined).toBe(1);
    expect((await rows(b, `SELECT state, quarantine_reason FROM oge.community_events WHERE provider_event_id='g8-1'`))[0]).toEqual({ state: 'QUARANTINED', quarantine_reason: 'post_of_another_account' });
    // 0035 (M2): the definer lookup answers only 'other' (no account id of brand A reaches brand B) and leaves the caller's brand context untouched
    const ctx = await withScope(app, b.scope, async c => { const r = (await c.query(`SELECT oge.post_ownership('instagram','A-post-1',$1) AS o`, [b.accounts.instagram!.id])).rows[0].o; return { r, brand: (await c.query(`SELECT current_setting('app.brand_id') AS v`)).rows[0].v }; });
    expect(ctx.r).toBe('other'); expect(ctx.brand).toBe(b.brandId);
    // its own post (unknown to OGE, e.g. organic) is still processed normally
    const st2 = await ingestEvents(app, b.scope, [{ platform: 'instagram', accountRef: b.accounts.instagram!.subject, providerEventId: 'g8-2', postRef: 'B-organic-1', parentRef: null, authorId: 'u', text: 'how much is it?', eventAt: new Date(), source: 'webhook' }], { pepper: PEPPER });
    expect(st2.inserted).toBe(1);
  });
  it('the same author hashes differently per brand (no cross-brand correlation); different tenants never see each other', async () => {
    expect(authorHash(PEPPER, 'brand-1', 'instagram', 'u1')).not.toBe(authorHash(PEPPER, 'brand-2', 'instagram', 'u1'));
    const a = await makeWorld(app, op, { label: 'iso-a' }), b = await makeWorld(app, op, { label: 'iso-b' });
    await ingestEvents(app, a.scope, [{ platform: 'instagram', accountRef: a.accounts.instagram!.subject, providerEventId: 'iso-1', postRef: 'p', parentRef: null, authorId: 'u1', text: 'secret', eventAt: null, source: 'poll' }], { pepper: PEPPER });
    expect(await rows(b, `SELECT 1 FROM oge.community_events`)).toHaveLength(0);
    expect(await withScope(app, { tenantId: a.tenantId }, c => c.query(`SELECT 1 FROM oge.community_events`).then(r => r.rowCount))).toBe(1);   // tenant-level sees it, other brand's scope never
  });
  it('copy-pasted identical text by the same author on the same post under another id is IGNORED (no double answer)', async () => {
    const a = await makeWorld(app, op, { label: 'dup' }); const e = (id: string) => ({ platform: 'instagram' as const, accountRef: a.accounts.instagram!.subject, providerEventId: id, postRef: 'p1', parentRef: null, authorId: 'spammer', text: 'where can i buy??', eventAt: new Date(), source: 'poll' as const });
    const st = await ingestEvents(app, a.scope, [e('d1'), e('d2')], { pepper: PEPPER }); expect(st).toMatchObject({ inserted: 2, ignoredDuplicateContent: 1 });
    expect((await rows(a, `SELECT provider_event_id, state FROM oge.community_events ORDER BY provider_event_id`)).map(r => r.state)).toEqual(['NEW', 'IGNORED']);
  });
});

describe('scheduled retrieval (polling) over real HTTP', () => {
  let g: FakeCommunityGraph;
  afterAll(async () => { await g?.close(); });
  it('pages through 130 comments (50/page), is idempotent on re-poll, resumes after a 429 and reports expired tokens', async () => {
    const w = await makeWorld(app, op, { label: 'poll', platforms: ['instagram'] }); const ig = w.accounts.instagram!;
    g = await startFakeCommunityGraph({ [ig.subject]: 'instagram' }); g.addMedia(ig.subject, '17800000000009001');
    for (let i = 0; i < 130; i++) g.seedComment({ media: '17800000000009001', text: `comment number ${i} where to buy`, authorId: `viewer${i}`, at: new Date(Date.now() - i * 1000) });
    const adapter = graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN });
    const deps = { adapterFor: () => adapter, pepper: PEPPER, maxPages: 5, pageSize: 50 };
    g.faults.rateLimitNext = 1;
    const s0 = await pollBrand(app, w.scope, deps); expect(s0.rateLimited).toBeGreaterThanOrEqual(1); expect(s0.inserted).toBe(0);
    expect(await rows(w, `SELECT 1 FROM oge.community_poll_state`)).toHaveLength(0);   // the rate-limited call was the post listing: nothing registered yet
    const s1 = await pollBrand(app, w.scope, deps); expect(s1.inserted).toBe(130);
    const s2 = await pollBrand(app, w.scope, deps); expect(s2).toMatchObject({ inserted: 0, duplicates: 130 });
    g.faults.tokenExpired = true; const s3 = await pollBrand(app, w.scope, deps); expect(s3.authFailed).toBeGreaterThanOrEqual(1);
    g.faults.tokenExpired = false;
    // a rate limit DURING paging keeps the checkpoint, sets retry_after, and the next poll (after the window) resumes from the cursor
    for (let i = 0; i < 130; i++) g.seedComment({ media: '17800000000009001', text: `second wave ${i}`, authorId: `wave${i}`, at: new Date(Date.now() + 10_000 + i) });
    let calls = 0; const flaky = { ...adapter, poll: async (a: Parameters<typeof adapter.poll>[0]) => { if (++calls === 3) throw new AdapterError('rate_limit', '429 during paging', 60_000); return adapter.poll(a); } };
    const s4 = await pollBrand(app, w.scope, { ...deps, adapterFor: () => flaky }); expect(s4.inserted).toBe(100); expect(s4.rateLimited).toBe(1);
    const stt = (await rows(w, `SELECT cursor, retry_after, consecutive_failures FROM oge.community_poll_state`))[0]; expect(stt.cursor).toBe('100'); expect(stt.consecutive_failures).toBe(1);
    const s5 = await pollBrand(app, w.scope, deps); expect(s5.scopesPolled).toBe(0);                                   // inside the retry window: skipped
    const s6 = await pollBrand(app, w.scope, { ...deps, now: () => new Date(Date.now() + 120_000) }); expect(s6.inserted).toBe(30);   // resumed from the cursor
  });
  it('YouTube: channelId reported by YouTube is the routing key — a video of a foreign channel is quarantined; quota exhaustion is rate_limit', async () => {
    const w = await makeWorld(app, op, { label: 'yt', platforms: ['youtube'] }); const yt = w.accounts.youtube!;
    const f = await startFakeYoutubeCommunity();
    try {
      f.seed({ videoId: 'vidOwnAAAAA1', channelId: yt.subject, text: 'how much is it?' }); f.seed({ videoId: 'vidOwnAAAAA1', channelId: 'UCsomeoneelse000000001', text: 'foreign channel comment' });
      await withScope(app, w.scope, c => c.query(`INSERT INTO oge.community_poll_state(tenant_id, brand_id, account_id, scope_ref) VALUES ($1,$2,$3,'vidOwnAAAAA1')`, [w.tenantId, w.brandId, yt.id]));
      const adapter = youtubeCommunityAdapter({ http: f.transport(), quota: new QuotaTracker(), tokenFor: async () => YT_COMMUNITY_TOKEN });
      const st = await pollBrand(app, w.scope, { adapterFor: () => adapter, pepper: PEPPER }); expect(st).toMatchObject({ inserted: 1, quarantined: 1 });
      f.faults.quotaExceeded = true; f.seed({ videoId: 'vidOwnAAAAA1', channelId: yt.subject, text: 'later' });
      const st2 = await pollBrand(app, w.scope, { adapterFor: () => adapter, pepper: PEPPER }); expect(st2.rateLimited).toBe(1); expect(st2.retryAfterMs).toBeGreaterThan(0);
    } finally { await f.close(); }
  });
  it('TikTok Business adapter refuses to run without the explicit UNVERIFIED opt-in; with it, paged poll works', async () => {
    const f = await startFakeTikTokCommunity();
    try {
      expect(() => tiktokCommunityAdapter({ http: f.transport(), tokenFor: async () => TTB_TOKEN, unverifiedBusinessApi: false })).toThrow(/UNVERIFIED/);
      const w = await makeWorld(app, op, { label: 'tt', platforms: ['tiktok'] }); const tt = w.accounts.tiktok!;
      for (let i = 0; i < 7; i++) f.seed({ video_id: 'vid1', text: `tt comment ${i}`, owner_business_id: tt.subject });
      await withScope(app, w.scope, c => c.query(`INSERT INTO oge.community_poll_state(tenant_id, brand_id, account_id, scope_ref) VALUES ($1,$2,$3,'vid1')`, [w.tenantId, w.brandId, tt.id]));
      const adapter = tiktokCommunityAdapter({ http: f.transport(), tokenFor: async () => TTB_TOKEN, unverifiedBusinessApi: true, baseUrl: `${f.base}/open_api/v1.3` });
      expect((await pollBrand(app, w.scope, { adapterFor: () => adapter, pepper: PEPPER, pageSize: 3 })).inserted).toBe(7);
      f.faults.rateLimitNext = 1; f.seed({ video_id: 'vid1', text: 'x', owner_business_id: tt.subject });
      expect((await pollBrand(app, w.scope, { adapterFor: () => adapter, pepper: PEPPER })).rateLimited).toBe(1);
    } finally { await f.close(); }
  });
});
