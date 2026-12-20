/** O9 daily summary from the database (oge_test): what the system did in 24 h + the owner's tap list. Read-only. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { makeWorld } from '../fixtures/fake-community-world.js';
import { dailySummary } from '../../engines/account-lifecycle/warmup-daily.js';
import { ingestEvents } from '../../engines/community/ingest.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });

describe('dailySummary', () => {
  it('counts sent / held community decisions per platform and puts held comments on the tap list', async () => {
    const w = await makeWorld(app, op, { label: 'wd', platforms: ['instagram', 'youtube'] }); const ig = w.accounts.instagram!.id;
    const subj = w.accounts.instagram!.subject;
    await ingestEvents(app, w.scope, [1, 2, 3].map(k => ({ platform: 'instagram' as const, accountRef: subj, providerEventId: `wd${k}${Date.now()}`, postRef: '17800000000009001', parentRef: null, authorId: `v${k}`, text: 'where can I buy this', eventAt: new Date(), source: 'poll' as const })), { pepper: 'p' });
    await withScope(app, w.scope, async c => {
      const ev = (await c.query(`SELECT id FROM oge.community_events ORDER BY received_at, id`)).rows.map(r => r.id as string);
      for (const [k, state] of [[0, 'SENT'], [1, 'HELD'], [2, 'HELD']] as const)
        await c.query(`INSERT INTO oge.community_decisions(tenant_id, brand_id, account_id, event_id, platform, action, reason, state) VALUES ($1,$2,$3,$4,'instagram',$5,'t',$6)`, [w.tenantId, w.brandId, ig, ev[k], k === 0 ? 'private_reply' : 'reply', state]);
    });
    const s = await dailySummary(app, w.scope, new Date(), { tz: 'Europe/London' });
    expect(s.automated.privateRepliesSent24h).toEqual({ instagram: 1 }); expect(s.automated.heldForOwner24h).toEqual({ instagram: 2 });
    expect(s.owner.items.find(i => i.id === 'held:instagram')?.action).toMatch(/2 held comment/); expect(s.owner.totalSeconds).toBeLessThanOrEqual(120);
    expect(s.owner.items.map(i => i.id)).toEqual(expect.arrayContaining(['status:instagram', 'status:youtube']));
  });
});
