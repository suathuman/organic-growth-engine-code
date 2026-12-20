/** Worker integration: community_tick fans out per brand -> ingest (poll) -> triage -> respond (A2) -> learn, through the real Runner on real PG; exactly-once replies, brand isolation, scope rules. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { Runner } from '../../apps/worker/runner.js';
import { communityHandlers, communitySchedules } from '../../apps/worker/community-handlers.js';
import { graphCommunityAdapter } from '../../integrations/meta/community-graph.js';
import { COMMUNITY_TOKEN, startFakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { makeWorld } from '../fixtures/fake-community-world.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(12); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });
const until = async (cond: () => Promise<boolean>, ms = 60_000) => { const t = Date.now(); while (!(await cond())) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 150)); } };

describe('community worker handlers', () => {
  it('schedules are exported and tenant-level; handlers carry scope rules', () => {
    const s = communitySchedules(); expect(s.map(x => x.kind)).toEqual(['destination_health', 'community_tick', 'community_tick']); expect(s.filter(x => x.kind === 'community_tick').map(x => (x.payload as { stage: string }).stage)).toEqual(['ingest', 'learn']);
    const h = communityHandlers({ adapterFor: () => null, pepper: () => 'p' });
    expect(Object.keys(h).sort()).toEqual(['community_ingest', 'community_learn', 'community_respond', 'community_tick', 'community_triage', 'destination_health']);
    expect(h.community_tick!.tenantOnly).toBe(true); for (const k of ['community_ingest', 'community_triage', 'community_respond', 'community_learn']) expect(h[k]!.brandOnly).toBe(true);
  });
  it('runner: tick fans out to every brand; each brand answers its own comment exactly once; re-running the schedule period changes nothing', async () => {
    const a = await makeWorld(app, op, { label: 'ha', platforms: ['instagram'] }); const b = await makeWorld(app, op, { label: 'hb', platforms: ['instagram'], tenant: { tenantId: a.tenantId } });
    const ga = await startFakeCommunityGraph({ [a.accounts.instagram!.subject]: 'instagram' }), gb = await startFakeCommunityGraph({ [b.accounts.instagram!.subject]: 'instagram' });
    ga.addMedia(a.accounts.instagram!.subject, '17800000000005001'); gb.addMedia(b.accounts.instagram!.subject, '17800000000005002');
    ga.seedComment({ media: '17800000000005001', text: 'How much is the Alpine Merino Sweater?' }); ga.seedComment({ media: '17800000000005001', text: 'earn $500 a day on whatsapp +1 555 0100' });
    gb.seedComment({ media: '17800000000005002', text: 'is the Alpine Merino Sweater in stock?' });
    const adapters = new Map([[a.accounts.instagram!.subject, graphCommunityAdapter({ http: ga.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN })], [b.accounts.instagram!.subject, graphCommunityAdapter({ http: gb.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN })]]);
    const handlers = communityHandlers({ adapterFor: x => adapters.get(x.accountRef) ?? null, pepper: () => 'pepper-h' });
    const run = new Runner(app, { tenantId: a.tenantId, workerId: 'community-w1', handlers, schedules: communitySchedules({ ingestEveryMs: 3_600_000, learnEveryMs: 3_600_000 }), concurrency: 4, pollMs: 100 });
    const done = run.run();
    try {
      await until(async () => (await withScope(app, { tenantId: a.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind IN ('community_respond','community_learn') AND state='SUCCEEDED'`))).rows[0].n >= 4);
      expect(ga.publicReplies.map(r => r.text)).toEqual([expect.stringMatching(/\$189\.00/)]); expect(ga.hides).toHaveLength(1); expect(gb.publicReplies.map(r => r.text)).toEqual([expect.stringMatching(/available|in stock/i)]);
      const kinds = await withScope(app, { tenantId: a.tenantId }, c => c.query(`SELECT kind, brand_id, autonomy_class, count(*)::int n FROM oge.jobs WHERE kind LIKE 'community_%' GROUP BY 1,2,3 ORDER BY 1,2`).then(r => r.rows));
      expect(kinds.filter(k => k.kind === 'community_respond').every(k => k.autonomy_class === 'A2' && k.brand_id)).toBe(true); expect(kinds.filter(k => k.kind === 'community_tick').every(k => k.brand_id === null)).toBe(true);
      // brand isolation: nothing of brand A is visible in B and vice versa
      expect((await withScope(app, b.scope, c => c.query(`SELECT count(*)::int n FROM oge.community_events`))).rows[0].n).toBe(1);
      // a second pass over the same comments (new tick payload) must not produce further replies
      await enqueue(app, { tenantId: a.tenantId }, { kind: 'community_tick', operation: 'community.tick', logicalId: 'manual-2', revision: 1, payload: { stage: 'ingest', period: 'manual-2' }, autonomyClass: 'A1' });
      await until(async () => (await withScope(app, { tenantId: a.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='community_respond' AND state='SUCCEEDED'`))).rows[0].n >= 4);
      expect(ga.publicReplies).toHaveLength(1); expect(gb.publicReplies).toHaveLength(1);
    } finally { run.stop(); await done; await ga.close(); await gb.close(); }
  }, 90_000);
  it('a brand-scoped job cannot run the tenant-level tick, and a tenant-level job cannot run a brand stage', async () => {
    const w = await makeWorld(app, op, { label: 'hs' });
    const h = communityHandlers({ adapterFor: () => null, pepper: () => 'p' });
    await enqueue(app, { tenantId: w.tenantId, brandId: w.brandId }, { kind: 'community_tick', operation: 'community.tick', logicalId: 'bad', revision: 1, payload: {}, autonomyClass: 'A1' });
    await enqueue(app, { tenantId: w.tenantId }, { kind: 'community_respond', operation: 'community.respond', logicalId: 'bad2', revision: 1, payload: {}, autonomyClass: 'A2' });
    const run = new Runner(app, { tenantId: w.tenantId, handlers: h, concurrency: 2, pollMs: 100, maxCycles: 15 }); await run.run();
    const st = await withScope(app, { tenantId: w.tenantId }, c => c.query(`SELECT kind, state FROM oge.jobs WHERE kind IN ('community_tick','community_respond')`).then(r => r.rows));
    expect(st.every(x => x.state === 'FAILED_TERMINAL')).toBe(true);
  }, 30_000);
});
