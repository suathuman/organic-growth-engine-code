/**
 * O8 (owner chat 2026-12-02): no Instagram profile link for the first days → commenters with purchase intent (classifier) or who answer a
 * "comment LINK" prompt get the link by PRIVATE reply (comment → DM, official IG API), exactly once; the profile-link route is narrowed by the
 * owner override, never widened. Hands-off DM sending = an operator-recorded owner delegation of the community policy row (no new send path).
 * Real-HTTP fake Graph API, oge_test database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { triageBrand } from '../../engines/community/triage.js';
import { respondBrand } from '../../engines/community/respond.js';
import { graphCommunityAdapter } from '../../integrations/meta/community-graph.js';
import { COMMUNITY_TOKEN, startFakeCommunityGraph, type FakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { makeWorld, type World } from '../fixtures/fake-community-world.js';
import { recordOwnerOverrides } from '../../apps/operator/owner-overrides.js';
import { grantCommunityDelegation, validateDelegation } from '../../apps/operator/community-delegation.js';

const PEPPER = 'pepper-o8'; const MEDIA = '17800000000008001';
let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers) await c(); await app.end(); await op.end(); });
interface Env { w: World; g: FakeCommunityGraph; ig: string; adapter: ReturnType<typeof graphCommunityAdapter>; seq: number }
async function env(o: Parameters<typeof makeWorld>[2]): Promise<Env> {
  const w = await makeWorld(app, op, { label: 'o8', platforms: ['instagram'], ...o }); const ig = w.accounts.instagram!.subject;
  const g = await startFakeCommunityGraph({ [ig]: 'instagram' }); g.addMedia(ig, MEDIA); closers.push(() => g.close());
  return { w, g, ig, adapter: graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN }), seq: 0 };
}
async function comment(e: Env, text: string) {
  const at = new Date(); const c = e.g.seedComment({ media: MEDIA, text, authorId: `viewer${++e.seq}`, at });
  await ingestEvents(app, e.w.scope, [{ platform: 'instagram', accountRef: e.ig, providerEventId: c.id, postRef: MEDIA, parentRef: null, authorId: c.authorId, text, eventAt: at, source: 'poll' }], { pepper: PEPPER });
}
const run = async (e: Env) => { await triageBrand(app, e.w.scope, {}); return respondBrand(app, e.w.scope, { adapterFor: () => e.adapter, absentGraceMs: 0 }); };
const override = async (w: World, community: object) => {
  const slug = (await withScope(app, { tenantId: w.tenantId }, c => c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [w.brandId]))).rows[0].slug as string;
  await recordOwnerOverrides(op, w.tenantId, { schema: 'oge.owner_overrides.v1', brandSlug: slug, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', community }, { dryRun: false, actor: 'operator:test' });
};

describe('O8 Instagram: link by private reply while the profile link is off', () => {
  it('purchase intent and the LINK keyword each get ONE private reply with the routed link; no public reply, no profile-link reply', async () => {
    const e = await env({ privateReply: true, profileLink: true }); await override(e.w, { instagramProfileLinkFromDay: 8, linkKeywords: ['LINK'] });
    await comment(e, 'where can I buy this?'); await comment(e, 'LINK 🔥');
    const st = await run(e); await run(e);                                   // a second run sends nothing more
    expect(st.sent).toBe(2); expect(e.g.privateReplies).toHaveLength(2); expect(e.g.publicReplies).toHaveLength(0);
    for (const p of e.g.privateReplies) expect(p.text).toContain(e.w.host);
    const ev = (await withScope(app, e.w.scope, c => c.query(`SELECT text, labels FROM oge.community_events ORDER BY received_at`))).rows;
    expect(ev.find(x => x.text === 'LINK 🔥')!.labels).toContain('purchase_intent');
  });
  it('day < 8 and private reply not enabled: the profile-link route is closed (human), never a "link in bio" reply; without the override it is used', async () => {
    const e = await env({ privateReply: false, profileLink: true }); await override(e.w, { instagramProfileLinkFromDay: 8 });
    await comment(e, 'where can I buy this?'); const st = await run(e);
    expect(st.sent).toBe(0); expect(e.g.publicReplies).toHaveLength(0);
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT reason FROM oge.community_decisions`))).rows[0].reason).toMatch(/no_link_channel/);
    const legacy = await env({ privateReply: false, profileLink: true }); await comment(legacy, 'where can I buy this?');
    expect((await run(legacy)).sent).toBe(1); expect(legacy.g.publicReplies).toHaveLength(1);
  });
});

describe('owner-delegated hands-off mode (operator-recorded policy grant)', () => {
  it('validates (no criticism/complaint delegation, ≤ 30 days); dry run writes nothing; the grant enables DMs with source + date; the app role cannot self-grant', async () => {
    const e = await env({ policy: false }); const acct = e.w.accounts.instagram!.id;
    const d = { accountId: acct, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', autoClasses: ['purchase_intent', 'price_question'], privateReply: true, profileLinkSet: false, validDays: 14 };
    expect(validateDelegation({ ...d, autoClasses: ['complaint'] })).toContain('autoClasses'); expect(validateDelegation({ ...d, validDays: 60 })).toContain('validDays(1..30)');
    await expect(grantCommunityDelegation(app, e.w.scope, d, { dryRun: false })).rejects.toThrow(/oge_operator/);
    expect((await grantCommunityDelegation(op, e.w.scope, d, { dryRun: true })).written).toBe(false);
    expect((await withScope(app, e.w.scope, c => c.query(`SELECT 1 FROM oge.community_policies WHERE account_id=$1`, [acct]))).rowCount).toBe(0);
    await grantCommunityDelegation(op, e.w.scope, d, { dryRun: false });
    const row = (await withScope(app, e.w.scope, c => c.query(`SELECT enabled, private_reply_enabled, profile_link_set, approved_by FROM oge.community_policies WHERE account_id=$1`, [acct]))).rows[0];
    expect(row).toMatchObject({ enabled: true, private_reply_enabled: true, profile_link_set: false }); expect(row.approved_by).toContain('owner chat 2026-12-02');
    await comment(e, 'where can I buy this?'); expect((await run(e)).sent).toBe(1); expect(e.g.privateReplies).toHaveLength(1);
  });
});
