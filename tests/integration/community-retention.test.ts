/** GDPR: retention redaction (comment text, sensitive text, DM raw ids, outbound DM text) and a bare "STOP" comment honoured as an opt-out. oge_test. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asOperator, operatorPool } from '../helpers/db.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { triageBrand } from '../../engines/community/triage.js';
import { respondBrand } from '../../engines/community/respond.js';
import { purgeCommunityPersonalData } from '../../engines/community/retention.js';
import { classifyRules } from '../../engines/community/classifier.js';
import { graphCommunityAdapter } from '../../integrations/meta/community-graph.js';
import { COMMUNITY_TOKEN, startFakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { makeWorld } from '../fixtures/fake-community-world.js';

const PEPPER = 'pepper-ret'; const MEDIA = '17800000000045001';
let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });

async function world() {
  const w = await makeWorld(app, op, { label: 'ret', platforms: ['instagram'], privateReply: true }); const ig = w.accounts.instagram!.subject;
  const g = await startFakeCommunityGraph({ [ig]: 'instagram' }); g.addMedia(ig, MEDIA);
  const adapter = graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN });
  let n = 0; const say = async (text: string, at = new Date(), author = `v${++n}`) => { const c = g.seedComment({ media: MEDIA, text, authorId: author, at });
    await ingestEvents(app, w.scope, [{ platform: 'instagram', accountRef: ig, providerEventId: c.id, postRef: MEDIA, parentRef: null, authorId: author, text, eventAt: at, source: 'poll' }], { pepper: PEPPER }); return c; };
  const run = async () => { await triageBrand(app, w.scope, {}); return respondBrand(app, w.scope, { adapterFor: () => adapter, absentGraceMs: 0, pepper: PEPPER }); };
  return { w, g, say, run };
}
const texts = (w: { scope: { tenantId: string; brandId: string } }) => withScope(app, w.scope, c => c.query(`SELECT text, labels FROM oge.community_events ORDER BY received_at`)).then(r => r.rows);

describe('retention (redaction by UPDATE)', () => {
  it('blanks comment text past the retention period, sensitive text once its escalation is closed; open work is never blanked', async () => {
    const { w, say, run } = await world();
    await say('how much is the sweater?'); await say('my dermatologist says I have eczema, is this safe for me?'); await run();
    const now = new Date();
    expect(await purgeCommunityPersonalData(app, w.scope, { now: () => now })).toMatchObject({ commentText: 0, sensitiveText: 0 });   // fresh + escalation open
    await asOperator({ tenantId: w.tenantId }, c => c.query(`UPDATE oge.community_escalations SET state='RESOLVED', resolved_by='op', resolved_at=now() WHERE brand_id=$1`, [w.brandId]));
    expect((await purgeCommunityPersonalData(app, w.scope, { now: () => now })).sensitiveText).toBe(1);
    expect((await texts(w)).map(r => r.text)).toEqual(['how much is the sweater?', '']);
    await say('where can I buy the sweater?');                                                     // NEW: never blanked, even past the period
    const st = await purgeCommunityPersonalData(app, w.scope, { now: () => new Date(now.getTime() + 91 * 86_400_000) });
    expect(st.commentText).toBe(1); expect((await texts(w)).map(r => r.text)).toEqual(['', '', 'where can I buy the sweater?']);
    expect((await texts(w))[1].labels).toContain('medical_legal_sensitive');                     // classes and hashes stay
    expect((await purgeCommunityPersonalData(app, w.scope, { now: () => new Date(now.getTime() + 91 * 86_400_000) })).commentText).toBe(0);   // idempotent
  });
  it('DM threads: the raw platform id is erased after the window + grace; outbound DM text after its period (hash kept)', async () => {
    const { w, say, run } = await world(); await asOperator({ tenantId: w.tenantId }, c => c.query(`UPDATE oge.community_policies SET messaging_enabled=true WHERE brand_id=$1`, [w.brandId]));
    await say('where can I buy the sweater?', new Date(), 'r2'); await run();
    const now = new Date();
    await withScope(app, w.scope, c => c.query(`UPDATE oge.community_dm_threads SET recipient_ref='psid-r1', window_until=$1`, [now]));
    const th = (await withScope(app, w.scope, c => c.query(`SELECT id, account_id, event_id FROM oge.community_dm_threads LIMIT 1`))).rows[0];
    await withScope(app, w.scope, c => c.query(`INSERT INTO oge.community_dm_messages(tenant_id, brand_id, account_id, thread_id, event_id, direction, kind, text, text_sha256, state, at) VALUES ($1,$2,$3,$4,$6,'out','link','Here you go','${'a'.repeat(64)}','SENT',$5)`,
      [w.tenantId, w.brandId, th.account_id, th.id, now, th.event_id]));
    expect(await purgeCommunityPersonalData(app, w.scope, { now: () => new Date(now.getTime() + 47 * 3_600_000) })).toMatchObject({ dmRefs: 0, dmText: 0 });
    expect(await purgeCommunityPersonalData(app, w.scope, { now: () => new Date(now.getTime() + 49 * 3_600_000) })).toMatchObject({ dmRefs: 1 });
    expect((await purgeCommunityPersonalData(app, w.scope, { now: () => new Date(now.getTime() + 31 * 86_400_000) })).dmText).toBe(1);
    const m = (await withScope(app, w.scope, c => c.query(`SELECT text, text_sha256 FROM oge.community_dm_messages`))).rows[0]; expect(m).toEqual({ text: null, text_sha256: 'a'.repeat(64) });
    expect((await withScope(app, w.scope, c => c.query(`SELECT count(*)::int n FROM oge.community_dm_threads WHERE recipient_ref IS NOT NULL`))).rows[0].n).toBe(0);
  });
});

describe('STOP in a comment', () => {
  it('a bare "STOP" (any case / language variant) is an opt-out: no DM to that person afterwards', async () => {
    for (const t of ['STOP', 'stop.', 'Stopp!', 'arrête', 'стоп']) expect(classifyRules(t).signals.optOut).toBe(true);
    expect(classifyRules('stop motion videos are cool').signals.optOut).toBe(false);
    const { w, g, say, run } = await world(); await say('STOP', new Date(), 'quit'); await run();
    await say('where can I buy the sweater?', new Date(), 'quit'); await run(); expect(g.privateReplies).toHaveLength(0);
    expect((await withScope(app, w.scope, c => c.query(`SELECT count(*)::int n FROM oge.community_user_state WHERE opted_out`))).rows[0].n).toBe(1);
  });
});
