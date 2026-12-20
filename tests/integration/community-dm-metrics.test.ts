/** Comment→DM funnel metrics per post (§8.2) and Facebook Page parity (same private-reply path, disclosure, per-post UTM). oge_test + real-HTTP fake Graph. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asOperator, operatorPool } from '../helpers/db.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { triageBrand } from '../../engines/community/triage.js';
import { respondBrand } from '../../engines/community/respond.js';
import { handleInbound } from '../../engines/community/dm.js';
import { dmFunnelMetrics } from '../../engines/community/learn.js';
import { DM_DISCLOSURE_BASIC } from '../../engines/community/templates.js';
import { graphCommunityAdapter } from '../../integrations/meta/community-graph.js';
import { COMMUNITY_TOKEN, startFakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { makeWorld } from '../fixtures/fake-community-world.js';
import { recordOwnerOverrides } from '../../apps/operator/owner-overrides.js';

const PEPPER = 'pepper-met'; const MEDIA = '17800000000046001';
let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });

async function world(platform: 'instagram' | 'facebook') {
  const w = await makeWorld(app, op, { label: 'met', platforms: [platform], privateReply: true, profileLink: false }); const subj = w.accounts[platform]!.subject; const post = platform === 'instagram' ? MEDIA : `${subj}_46002`;
  const g = await startFakeCommunityGraph({ [subj]: platform }); g.addMedia(subj, post);
  const slug = (await withScope(app, { tenantId: w.tenantId }, c => c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [w.brandId]))).rows[0].slug as string;
  await recordOwnerOverrides(op, w.tenantId, { schema: 'oge.owner_overrides.v1', brandSlug: slug, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', community: { linkKeywords: ['HAIR'], keywordPromptPlatforms: ['instagram', 'facebook'] } }, { dryRun: false, actor: 'operator:test' });
  const adapter = graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform, tokenFor: async () => COMMUNITY_TOKEN });
  const say = async (text: string, author: string) => { const c = g.seedComment({ media: post, text, authorId: author });
    await ingestEvents(app, w.scope, [{ platform, accountRef: subj, providerEventId: c.id, postRef: post, parentRef: null, authorId: author, text, eventAt: c.at, source: 'poll' }], { pepper: PEPPER }); };
  const run = async () => { await triageBrand(app, w.scope, {}); return respondBrand(app, w.scope, { adapterFor: () => adapter, absentGraceMs: 0, pepper: PEPPER }); };
  return { w, g, subj, post, say, run, close: () => g.close() };
}

describe('dmFunnelMetrics', () => {
  it('per post: keyword comments, near-misses, coverage, cool-down repeat, DM reply rate, opt-outs', async () => {
    const x = await world('instagram'); await asOperator({ tenantId: x.w.tenantId }, c => c.query(`UPDATE oge.community_policies SET messaging_enabled=true WHERE brand_id=$1`, [x.w.brandId]));
    await x.say('HAIR', 'a'); await x.say('hair please', 'b'); await x.say('my hair is falling out', 'c'); await x.say('how much is it?', 'd'); await x.run();
    await x.say('hair!!', 'a'); await x.run();                                                      // same person: cool-down, no 2nd DM
    await handleInbound(app, x.w.scope, { platform: 'instagram', accountRef: x.subj, senderId: 'psid-a', mid: 'mid-1', text: 'thanks!', postbackPayload: null, at: new Date() }, { pepper: PEPPER });
    await handleInbound(app, x.w.scope, { platform: 'instagram', accountRef: x.subj, senderId: 'psid-b', mid: 'mid-2', text: 'STOP', postbackPayload: null, at: new Date() }, { pepper: PEPPER });
    const [m] = await dmFunnelMetrics(app, x.w.scope);
    expect(m).toMatchObject({ postRef: MEDIA, platform: 'instagram', keywordComments: 3, nearMisses: 1, dmEligible: 3, dmSent: 2, dmExpired: 0, dmPending: 0, dmThreads: 2, dmReplied: 2, optOuts: 1 });
    expect(m!.coverage).toBeCloseTo(2 / 3); expect(m!.replyRate).toBe(1);
    await x.close();
  });
});

describe('Facebook Page parity', () => {
  it('a keyword comment on a Page post gets ONE Messenger private reply with disclosure and facebook per-post UTM', async () => {
    const x = await world('facebook'); await x.say('HAIR please', 'fb1'); const st = await x.run();
    expect(st.sent).toBe(1); expect(x.g.privateReplies).toHaveLength(1); expect(x.g.publicReplies).toHaveLength(0);
    const t = x.g.privateReplies[0]!.text; expect(t.endsWith(DM_DISCLOSURE_BASIC.en)).toBe(true);
    const u = new URL(t.match(/https:\/\/\S+/)![0]); expect(u.searchParams.get('utm_source')).toBe('facebook'); expect(u.searchParams.get('utm_term')).toBe('dm');
    expect(u.searchParams.get('ref')).toBe(`m-${x.post.replace(/[^0-9A-Za-z_]/g, '')}`);
    await x.close();
  });
});
