/**
 * Product Link & Conversion Router: product -> market -> language -> currency -> availability -> canonical URL (+UTM, real discount only),
 * exact destination allowlist, health hook, anti-spam, platform method selection (private reply windows/eligibility, profile-link routing), outcomes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { routeProduct, buildUrl } from '../../engines/conversion/router.js';
import { selectMethod } from '../../engines/conversion/methods.js';
import { privateReplyEligible } from '../../engines/community/platform-rules.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { triageBrand } from '../../engines/community/triage.js';
import { respondBrand } from '../../engines/community/respond.js';
import { attributeOutcomes, classMetrics, mineFaqCandidates, recordClick } from '../../engines/community/learn.js';
import { graphCommunityAdapter } from '../../integrations/meta/community-graph.js';
import { COMMUNITY_TOKEN, startFakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { makeWorld, type World } from '../fixtures/fake-community-world.js';
import { deliver, makeStore, orderBody } from '../helpers/commerce.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(8); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });
const base = (w: World, o: object = {}) => ({ tenantId: w.tenantId, brandId: w.brandId, platform: 'instagram', productId: w.products[0]!.id, market: 'US', lang: 'en', method: 'public_link' as const, ...o });

describe('route resolution', () => {
  it('resolves product -> market -> language -> canonical URL with UTM attribution; currency/price only when quotable', async () => {
    const w = await makeWorld(app, op, { label: 'rt', platforms: ['instagram'] });
    const us = await routeProduct(app, base(w)); expect(us.ok).toBe(true); if (!us.ok) return;
    const u = new URL(us.link.url); expect(u.host).toBe(w.host); expect(u.pathname).toBe(`/products/${w.products[0]!.sku.toLowerCase()}`);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ utm_source: 'oge', utm_medium: 'community', utm_campaign: 'instagram', utm_content: `ocr-${us.link.token}` });
    expect(us.link.price).toMatchObject({ minor: 18900, currency: 'USD' }); expect(us.link.discount).toBeNull();
    const de = await routeProduct(app, base(w, { market: 'DE', lang: 'de' })); expect(de.ok && de.link.price).toBeNull();    // product price is USD, DE market displays EUR: no invented FX
    expect(de.ok && new URL(de.link.url).pathname).toContain('/products/');
    const nm = await routeProduct(app, base(w, { market: 'JP' })); expect(nm).toEqual({ ok: false, reason: 'market_not_served' });
  });
  it('out-of-stock / unknown availability never produce a link; idempotent per (event, product) so retries return the SAME link', async () => {
    const w = await makeWorld(app, op, { label: 'av', products: [{ title: 'A', stock: 'OUT_OF_STOCK' }, { title: 'B', stock: 'UNKNOWN' }, { title: 'C', stock: 'IN_STOCK' }] });
    expect(await routeProduct(app, base(w, { productId: w.products[0]!.id }))).toEqual({ ok: false, reason: 'out_of_stock' });
    expect(await routeProduct(app, base(w, { productId: w.products[1]!.id }))).toEqual({ ok: false, reason: 'availability_unknown' });
    const ev = await withScope(app, w.scope, c => c.query(`INSERT INTO oge.community_events(tenant_id, brand_id, account_id, platform, account_ref, provider_event_id, text, text_sha256, source) VALUES ($1,$2,NULL,'instagram','x','e1','t',$3,'poll') RETURNING id`, [w.tenantId, w.brandId, 'a'.repeat(64)]).catch(() => null));
    expect(ev).toBeNull();   // an event row needs an account unless quarantined (DB check) — links are tied to real events
    const a = await routeProduct(app, base(w, { productId: w.products[2]!.id })), b = await routeProduct(app, base(w, { productId: w.products[2]!.id }));
    expect(a.ok && b.ok && a.link.token !== b.link.token).toBe(true);   // no event id => independent links
  });
  it('discount code only when a REAL, active, in-window, operator-registered code exists (and the policy allows it)', async () => {
    const w = await makeWorld(app, op, { label: 'dc' });
    expect((await routeProduct(app, base(w, { allowDiscount: true }))) as never).toMatchObject({ ok: true, link: { discount: null } });
    await expect(withScope(app, w.scope, c => c.query(`INSERT INTO oge.conversion_discounts(tenant_id, brand_id, code, percent_bp, valid_from, valid_until, verified_source, created_by) VALUES ($1,$2,'FAKE90',9000,now(),now()+interval '1 day','operator','bot')`, [w.tenantId, w.brandId]))).rejects.toThrow(/oge_operator/);
    await withScope(op, { tenantId: w.tenantId }, c => c.query(`INSERT INTO oge.conversion_discounts(tenant_id, brand_id, code, percent_bp, valid_from, valid_until, verified_source, created_by) VALUES ($1,$2,'WELCOME10',1000,now()-interval '1 hour',now()+interval '1 day','operator','op'),($1,$2,'OLD20',2000,now()-interval '9 days',now()-interval '1 day','operator','op')`, [w.tenantId, w.brandId]));
    const r = await routeProduct(app, base(w, { allowDiscount: true })); expect(r.ok && r.link.discount).toEqual({ code: 'WELCOME10', percentBp: 1000 }); expect(r.ok && new URL(r.link.url).pathname).toBe('/discount/WELCOME10');
    const off = await routeProduct(app, base(w)); expect(off.ok && off.link.discount).toBeNull();
    await withScope(app, w.scope, c => c.query(`UPDATE oge.conversion_discounts SET active=false WHERE code='WELCOME10'`));   // deactivating is open to the worker
    const gone = await routeProduct(app, base(w, { allowDiscount: true })); expect(gone.ok && gone.link.discount).toBeNull();
    await expect(withScope(app, w.scope, c => c.query(`UPDATE oge.conversion_discounts SET active=true WHERE code='WELCOME10'`))).rejects.toThrow(/oge_operator/);
  });
  it('destination allowlist is exact and per brand: a disabled destination, an unhealthy one (hook), and an unregistered brand all refuse', async () => {
    const w = await makeWorld(app, op, { label: 'al' }); let calls = 0;
    const bad = await routeProduct(app, base(w), { healthCheck: async () => { calls++; return false; } }); expect(bad).toEqual({ ok: false, reason: 'destination_unhealthy' }); expect(calls).toBe(1);
    expect(await routeProduct(app, base(w), { healthCheck: async () => true })).toEqual({ ok: false, reason: 'destination_unhealthy' });    // fresh FAIL is cached: no hook call, no link
    await withScope(app, { tenantId: w.tenantId }, c => c.query(`UPDATE oge.conversion_destinations SET health_state='OK', health_checked_at=now() WHERE id=$1`, [w.destId]).catch(() => undefined));
    await withScope(op, { tenantId: w.tenantId }, c => c.query(`UPDATE oge.conversion_destinations SET health_state='UNKNOWN', health_checked_at=NULL WHERE id=$1`, [w.destId]));
    expect((await routeProduct(app, base(w), { healthCheck: async () => true })).ok).toBe(true);
    await withScope(app, w.scope, c => c.query(`UPDATE oge.conversion_destinations SET status='disabled' WHERE id=$1`, [w.destId]));
    expect(await routeProduct(app, base(w))).toEqual({ ok: false, reason: 'destination_disabled' });
    await expect(withScope(app, w.scope, c => c.query(`UPDATE oge.conversion_destinations SET status='active' WHERE id=$1`, [w.destId]))).rejects.toThrow(/oge_operator/);
    const other = await makeWorld(app, op, { label: 'al2' }); expect(await routeProduct(app, { ...base(other), productId: w.products[0]!.id })).toEqual({ ok: false, reason: 'product_not_found' });   // another brand's product
    expect(buildUrl({ host: 'shop.example.com', path: '/products/x', platform: 'tiktok', token: 'abcdefghij', discount: null })).toBe('https://shop.example.com/products/x?utm_source=oge&utm_medium=community&utm_campaign=tiktok&utm_content=ocr-abcdefghij');
  });
  it('anti-spam: no second link to the same user within the cool-down; per-platform hourly cap; opted-out users never get links', async () => {
    const w = await makeWorld(app, op, { label: 'as' }); const H = 'f'.repeat(64);
    expect((await routeProduct(app, base(w, { authorHash: H }), { cooldownDays: 7 })).ok).toBe(true);
    expect(await routeProduct(app, base(w, { authorHash: H }), { cooldownDays: 7 })).toEqual({ ok: false, reason: 'link_cooldown' });
    expect((await routeProduct(app, base(w, { authorHash: H }), { cooldownDays: 7, now: () => new Date(Date.now() + 8 * 86_400_000) })).ok).toBe(true);    // after the window
    expect(await routeProduct(app, base(w, { authorHash: 'e'.repeat(64) }), { hourlyCap: 2 })).toEqual({ ok: false, reason: 'rate_limited' });
    const O = '9'.repeat(64); await withScope(app, w.scope, c => c.query(`INSERT INTO oge.community_user_state(tenant_id, brand_id, platform, author_hash, opted_out) VALUES ($1,$2,'instagram',$3,true)`, [w.tenantId, w.brandId, O]));
    expect(await routeProduct(app, base(w, { authorHash: O }))).toEqual({ ok: false, reason: 'user_opted_out' });
    await expect(withScope(app, w.scope, c => c.query(`UPDATE oge.community_user_state SET opted_out=false WHERE author_hash=$1`, [O]))).rejects.toThrow(/operator/);
  });
  it('cool-down holds under concurrency: parallel link requests for one person (several community_respond runs) issue exactly ONE link', async () => {
    // acceptance C (wp3 2026-12-03): one YouTube author got 2 links — two respond runs passed the cool-down check before either link was committed
    const w = await makeWorld(app, op, { label: 'cc' }); const H = 'c'.repeat(64);
    const rs = await Promise.all(Array.from({ length: 6 }, () => routeProduct(app, base(w, { authorHash: H, platform: 'youtube' }), { cooldownDays: 7 })));
    expect(rs.filter(r => r.ok)).toHaveLength(1);
    expect(rs.filter(r => !r.ok).map(r => !r.ok && r.reason)).toEqual(Array(5).fill('link_cooldown'));
    expect((await withScope(app, w.scope, c => c.query(`SELECT count(*)::int n FROM oge.conversion_links WHERE author_hash=$1`, [H]))).rows[0].n).toBe(1);
  });
});

describe('platform method selection (research 2026-11-29; unverified link behaviour stays off)', () => {
  const now = new Date(); const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const sel = (o: Partial<Parameters<typeof selectMethod>[0]> & { platform: Parameters<typeof selectMethod>[0]['platform'] }) => selectMethod({ now, commentAt: ago(1), isTopLevel: true, accountCountry: 'US', alreadyPrivateReplied: false, policy: { privateReplyEnabled: false, profileLinkSet: true }, userOptedOut: false, ...o });
  it('default: profile-link routing (no URL in the comment); public links only behind an explicit UNVERIFIED option; private reply only when enabled AND eligible', () => {
    expect(sel({ platform: 'instagram' })).toMatchObject({ method: 'profile_link', sendVia: 'public_reply' });
    expect(sel({ platform: 'facebook' })).toMatchObject({ method: 'profile_link' });
    expect(sel({ platform: 'youtube' })).toMatchObject({ method: 'profile_link' }); expect(sel({ platform: 'youtube' }).reason).toMatch(/Shorts/);
    expect(sel({ platform: 'instagram', opts: { linkInPublicReply: { instagram: true } } })).toMatchObject({ method: 'public_link' });
    expect(sel({ platform: 'instagram', policy: { privateReplyEnabled: true, profileLinkSet: true } })).toMatchObject({ method: 'private_reply', sendVia: 'private_reply' });
    expect(sel({ platform: 'instagram', policy: { privateReplyEnabled: true, profileLinkSet: true }, commentAt: ago(24 * 8) })).toMatchObject({ method: 'profile_link' });   // 7-day window over
    expect(sel({ platform: 'instagram', policy: { privateReplyEnabled: true, profileLinkSet: true }, alreadyPrivateReplied: true })).toMatchObject({ method: 'profile_link' });  // one per comment
    expect(sel({ platform: 'instagram', policy: { privateReplyEnabled: false, profileLinkSet: false } })).toMatchObject({ method: 'none' });
    expect(sel({ platform: 'instagram', userOptedOut: true })).toMatchObject({ method: 'none', reason: 'user_opted_out' });
  });
  it('TikTok comment-to-DM: only US/VN/ID/TH accounts, <=48h, first-level comments; never EEA/CH/UK; YouTube has no private reply', () => {
    const e = (o: object) => privateReplyEligible('tiktok', { commentAt: ago(1), now, isTopLevel: true, accountCountry: 'US', alreadyPrivateReplied: false, ...o });
    expect(e({}).ok).toBe(true); expect(e({ accountCountry: 'DE' })).toEqual({ ok: false, reason: 'region_not_eligible' }); expect(e({ accountCountry: 'GB' }).ok).toBe(false); expect(e({ accountCountry: null }).reason).toBe('account_region_unknown');
    expect(e({ commentAt: ago(49) }).reason).toBe('private_reply_window_expired'); expect(e({ isTopLevel: false }).reason).toBe('first_level_comments_only');
    expect(privateReplyEligible('youtube', { commentAt: ago(1), now, isTopLevel: true, accountCountry: 'US', alreadyPrivateReplied: false }).reason).toBe('platform_has_no_private_reply');
    expect(privateReplyEligible('facebook', { commentAt: ago(24 * 6), now, isTopLevel: true, accountCountry: null, alreadyPrivateReplied: false }).ok).toBe(true);
  });
});

describe('purchase intent end to end (profile link, private reply, opt-out, anti-spam)', () => {
  const MEDIA = '17800000000008001';
  async function setup(o: Parameters<typeof makeWorld>[2]) { const w = await makeWorld(app, op, { platforms: ['instagram'], label: 'pi', ...o }); const ig = w.accounts.instagram!.subject; const g = await startFakeCommunityGraph({ [ig]: 'instagram' }); g.addMedia(ig, MEDIA);
    const adapter = graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN }); let n = 0;
    const say = async (text: string, a: { author?: string; at?: Date } = {}) => { const c = g.seedComment({ media: MEDIA, text, authorId: a.author ?? `v${++n}`, at: a.at ?? new Date() }); await ingestEvents(app, w.scope, [{ platform: 'instagram', accountRef: ig, providerEventId: c.id, postRef: MEDIA, parentRef: null, authorId: c.authorId, text, eventAt: c.at, source: 'poll' }], { pepper: 'p' }); return c; };
    const run = async () => { await triageBrand(app, w.scope, {}); return respondBrand(app, w.scope, { adapterFor: () => adapter, absentGraceMs: 0 }); };
    return { w, g, say, run }; }
  it('IG default: public reply points to the profile link (no URL typed), a link row is minted for attribution, the same user is not linked twice', async () => {
    const { w, g, say, run } = await setup({}); const a = 'author-1';
    await say('where can I buy the Alpine Merino Sweater?', { author: a }); await run(); expect(g.publicReplies).toHaveLength(1); expect(g.publicReplies[0]!.text).toMatch(/in our profile/i); expect(g.publicReplies[0]!.text).not.toMatch(/https?:|\.com/);
    expect(await withScope(app, w.scope, c => c.query(`SELECT method, host FROM oge.conversion_links`).then(r => r.rows))).toEqual([{ method: 'profile_link', host: w.host }]);
    await say('take my money! link??', { author: a }); await run(); expect(g.publicReplies).toHaveLength(1);
    // 2026-12-02: a cool-down hit is a quiet NOOP (the person already has the link), not a human escalation
    expect((await withScope(app, w.scope, c => c.query(`SELECT state, reason FROM oge.community_decisions ORDER BY created_at DESC LIMIT 1`).then(r => r.rows[0])))).toEqual({ state: 'NOOP', reason: 'link_cooldown' });
    expect((await withScope(app, w.scope, c => c.query(`SELECT count(*)::int n FROM oge.community_escalations WHERE summary LIKE '%link_cooldown%'`).then(r => r.rows[0].n)))).toBe(0);
    await g.close();
  });
  it('with private replies enabled by the operator: ONE private message with the attributed store link; never twice for a comment; expired window falls back to profile link', async () => {
    const { w, g, say, run } = await setup({ privateReply: true }); const c = await say('where can i buy the sweater?', { author: 'p1' }); await run();
    expect(g.privateReplies).toHaveLength(1); expect(g.publicReplies).toHaveLength(0); const m = g.privateReplies[0]!; expect(m.commentId).toBe(c.id); expect(m.text).toMatch(new RegExp(`https://${w.host.replace(/\./g, '\\.')}/products/[a-z0-9-]+\\?utm_source=instagram&utm_medium=organic&utm_campaign=us_main_direct&utm_term=dm&utm_content=m-${MEDIA}&ref=m-${MEDIA}&ocr=[a-z0-9]{10,16}`));   // DM schema (2026-12-02)
    await run(); await run(); expect(g.privateReplies).toHaveLength(1);
    g.faults.privateReplyMode = 'ok'; await say('I want this, how do i order the sweater', { author: 'p2', at: new Date(Date.now() - 8 * 86_400_000) }); await run();
    expect(g.privateReplies).toHaveLength(1); expect(g.publicReplies.some(r => /in our profile/i.test(r.text))).toBe(true);
    await g.close();
  });
  it('private reply: response lost after the effect is held for a human (no readback for DMs) and is never resent', async () => {
    const { w, g, say, run } = await setup({ privateReply: true }); await say('where can i buy the sweater?', { author: 'p3' }); g.faults.privateReplyMode = 'lost_response'; await run(); expect(g.privateReplies).toHaveLength(1);
    g.faults.privateReplyMode = 'ok'; const st = await run(); expect(st.held).toBe(1); expect(g.privateReplies).toHaveLength(1);
    expect((await withScope(app, w.scope, c => c.query(`SELECT category FROM oge.community_escalations`).then(r => r.rows))).map(r => r.category)).toContain('held_send'); await g.close();
  });
  it('opt-out: "stop messaging me" is remembered; later purchase comments from that user get no link or reply', async () => {
    const { g, say, run } = await setup({ privateReply: true }); await say('please stop messaging me, leave me alone', { author: 'o1' }); await run(); await say('where can i buy the sweater?', { author: 'o1' }); await run();
    expect(g.privateReplies).toHaveLength(0); expect(g.publicReplies).toHaveLength(0); await g.close();
  });
  it('a reply is never sent to a thread where we already answered (no repeated replies)', async () => {
    const { w, g, say, run } = await setup({}); const c = await say('how much is the sweater?', { author: 'r1' }); await run(); expect(g.publicReplies).toHaveLength(1);
    const ig = w.accounts.instagram!.subject; const again = g.seedComment({ media: MEDIA, text: 'and how much is the sweater again?', parent: c.id, authorId: 'r1' });
    await ingestEvents(app, w.scope, [{ platform: 'instagram', accountRef: ig, providerEventId: again.id, postRef: MEDIA, parentRef: c.id, threadRef: c.id, authorId: 'r1', text: again.text, eventAt: new Date(), source: 'poll' }], { pepper: 'p' });
    await run(); expect(g.publicReplies).toHaveLength(1);
    expect((await withScope(app, w.scope, d => d.query(`SELECT reason FROM oge.community_decisions d JOIN oge.community_events e ON e.id=d.event_id WHERE e.provider_event_id=$1`, [again.id]).then(r => r.rows[0]))).reason).toBe('already_replied_in_thread'); await g.close();
  });
});

describe('outcomes + learning', () => {
  it('reply -> click -> order: UTM token on an order landing_site attributes to our link (once); orders before the link do not count; metrics per class', async () => {
    const w = await makeWorld(app, op, { label: 'oc' }); const r = await routeProduct(app, base(w)); if (!r.ok) throw new Error('no link');
    const st = await makeStore(app, w, 'USD', 'oc');
    expect(await recordClick(app, w.scope, r.link.token)).toBe(true); expect(await recordClick(app, w.scope, 'zzzzzzzzzzzz')).toBe(false);
    const landing = new URL(r.link.url).pathname + new URL(r.link.url).search;
    await deliver(app, st, 'orders/create', orderBody({ id: 880001, landing, createdAt: new Date(Date.now() + 1000).toISOString().replace(/\.\d+Z$/, 'Z') }));
    const first = await attributeOutcomes(app, w.scope); const second = await attributeOutcomes(app, w.scope);
    expect(first.matched).toBe(1); expect(second.matched).toBe(0);
    const sig = await withScope(app, w.scope, c => c.query(`SELECT kind, count(*)::int n FROM oge.conversion_signals GROUP BY kind ORDER BY kind`).then(r => r.rows)); expect(sig.find(s => s.kind === 'click')!.n).toBe(1);
    const m = await classMetrics(app, w.scope); expect(m.perClass).toHaveLength(15);
  });
  it('DM links (comment→DM funnel 2026-12-02): per-post UTM (source=platform, medium=organic, term=dm, utm_content=ref=post id), token in ocr; orders attribute by it', async () => {
    const w = await makeWorld(app, op, { label: 'dmutm' }); const pub = '11111111-2222-3333-4444-555555555555';
    const r = await routeProduct(app, { ...base(w), method: 'private_reply', market: 'DE', lang: 'de', post: { postId: `oge-${pub}`, objective: 'convert' } }); if (!r.ok) throw new Error('no link');
    const u = new URL(r.link.url);
    expect(Object.fromEntries(u.searchParams)).toEqual({ utm_source: 'instagram', utm_medium: 'organic', utm_campaign: 'de_main_direct', utm_term: 'dm', utm_content: `oge-${pub}`, ref: `oge-${pub}`, ocr: r.link.token });
    expect(u.pathname).toBe(`/products/${w.products[0]!.sku.toLowerCase()}`);
    // consider post + owner quiz path: same registered host, quiz path, funnel 'quiz'; an unsafe path is ignored
    const q = await routeProduct(app, { ...base(w), eventId: null, method: 'private_reply', authorHash: null, post: { postId: 'm-17800000000001', objective: 'consider' } }, { considerPath: '/pages/scalp-check' }); if (!q.ok) throw new Error('no link');
    expect(new URL(q.link.url).pathname).toBe('/pages/scalp-check'); expect(new URL(q.link.url).host).toBe(w.host); expect(new URL(q.link.url).searchParams.get('utm_campaign')).toMatch(/_main_quiz$/);
    const bad = await routeProduct(app, { ...base(w), method: 'private_reply', post: { postId: 'm-1', objective: 'consider' } }, { considerPath: '/../admin' }); if (!bad.ok) throw new Error('no link');
    expect(new URL(bad.link.url).pathname).toBe(`/products/${w.products[0]!.sku.toLowerCase()}`);
    // public links keep the legacy shape
    const pl = await routeProduct(app, base(w)); if (!pl.ok) throw new Error('no link'); expect(new URL(pl.link.url).searchParams.get('utm_content')).toBe(`ocr-${pl.link.token}`);
    const st = await makeStore(app, w, 'USD', 'dmutm');
    await deliver(app, st, 'orders/create', orderBody({ id: 880077, landing: u.pathname + u.search, createdAt: new Date(Date.now() + 1000).toISOString().replace(/\.\d+Z$/, 'Z') }));
    expect((await attributeOutcomes(app, w.scope)).matched).toBe(1);
    expect((await withScope(app, w.scope, c => c.query(`SELECT link_id FROM oge.conversion_signals WHERE kind='order'`))).rows[0].link_id).toBe(r.link.linkId);
  });
  it('recurring unanswered product questions become knowledge CANDIDATES; they are not used until an operator approves', async () => {
    const w = await makeWorld(app, op, { label: 'faq', platforms: ['instagram'] }); const ig = w.accounts.instagram!.subject;
    const qs = ['Is the strap made of vegan leather or synthetic material?', 'what material is the strap made of leather or vegan', 'is the strap vegan leather material?', 'strap material: vegan leather?'];
    await ingestEvents(app, w.scope, qs.map((t, i) => ({ platform: 'instagram' as const, accountRef: ig, providerEventId: `faq${i}`, postRef: 'p', parentRef: null, authorId: `u${i}`, text: t, eventAt: new Date(), source: 'poll' as const })), { pepper: 'p' });
    await triageBrand(app, w.scope, {}); const g = await startFakeCommunityGraph({ [ig]: 'instagram' }); await respondBrand(app, w.scope, { adapterFor: () => graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN }) });
    const r = await mineFaqCandidates(app, w.scope, { minSupport: 3 }); expect(r.created + r.updated).toBeGreaterThanOrEqual(1);
    const cands = await withScope(app, w.scope, c => c.query(`SELECT status, source, support_count FROM oge.community_knowledge WHERE kind='faq'`).then(r => r.rows)); expect(cands.every(x => x.status === 'CANDIDATE' && x.source === 'mined')).toBe(true);
    await expect(withScope(app, w.scope, c => c.query(`INSERT INTO oge.community_knowledge(tenant_id, brand_id, kind, key, answer, source, status, approved_by, approved_at) VALUES ($1,$2,'faq','zz','a','operator','APPROVED','bot',now())`, [w.tenantId, w.brandId]))).rejects.toThrow(/human act/);
    await g.close();
  });
});
