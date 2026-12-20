/**
 * COM-04 / CCE-07: the operator consumer of community escalations (apps/operator/escalations.ts) on the oge_operator role: ordered queue,
 * show with event + decision, resolve/dismiss exactly once with an audit row, a rationale for dismissing grave escalations, and the app role
 * still cannot resolve (0029 trigger).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { makeWorld, type World } from '../fixtures/fake-community-world.js';
import { listEscalations, resolveEscalation, showEscalation } from '../../apps/operator/escalations.js';

let app: Pool, op: Pool, w: World;
beforeAll(async () => { app = appPool(4); op = operatorPool(2); w = await makeWorld(app, op, { label: 'esc', platforms: ['instagram'] }); });
afterAll(async () => { await app.end(); await op.end(); });
const T = () => ({ tenantId: w.tenantId });
async function escalation(category: string, severity: string, text = 'where is my refund, order 1234?') {
  return withScope(app, w.scope, async c => {
    const ev = (await c.query(`INSERT INTO oge.community_events(tenant_id, brand_id, account_id, platform, account_ref, provider_event_id, text, text_sha256, source) VALUES ($1,$2,$6,'instagram','acct',$3,$4,$5,'poll') RETURNING id`,
      [w.tenantId, w.brandId, `ev-${randomUUID()}`, text, createHash('sha256').update(text).digest('hex'), w.accounts.instagram!.id])).rows[0].id;
    return (await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary, draft_reply) VALUES ($1,$2,$3,$4,$5,'customer asks about a refund','We are sorry — please DM us your order number.') RETURNING id`,
      [w.tenantId, w.brandId, ev, category, severity])).rows[0].id as string;
  });
}

describe('operator escalation consumer', () => {
  it('lists OPEN escalations most severe first; shows event + draft; resolves once with an audit row', async () => {
    const low = await escalation('low_confidence', 'low'); const crit = await escalation('safety', 'critical', 'the zipper cut my child'); const norm = await escalation('complaint', 'normal');
    const ids = (await listEscalations(op, T(), { brandId: w.brandId })).map(e => e.id);
    expect(ids.indexOf(crit)).toBeLessThan(ids.indexOf(norm)); expect(ids.indexOf(norm)).toBeLessThan(ids.indexOf(low));
    const s = await showEscalation(op, T(), norm);
    expect(s.escalation).toMatchObject({ category: 'complaint', state: 'OPEN', draft_reply: expect.stringContaining('DM us') }); expect(s.event).toMatchObject({ platform: 'instagram', text: 'where is my refund, order 1234?' });
    await expect(resolveEscalation(op, T(), norm, { operator: 'suat', outcome: 'resolved', note: 'short' })).rejects.toThrow(/note/);
    expect(await resolveEscalation(op, T(), norm, { operator: 'suat', outcome: 'resolved', note: 'refund issued in Shopify, replied by DM' })).toEqual({ id: norm, state: 'RESOLVED' });
    await expect(resolveEscalation(op, T(), norm, { operator: 'suat', outcome: 'dismissed', note: 'second attempt should fail' })).rejects.toThrow(/RESOLVED/);
    const row = (await withScope(app, w.scope, c => c.query(`SELECT state, resolved_by FROM oge.community_escalations WHERE id=$1`, [norm]))).rows[0]; expect(row).toEqual({ state: 'RESOLVED', resolved_by: 'operator:suat' });
    const a = (await withScope(app, w.scope, c => c.query(`SELECT actor, detail FROM oge.audit_events WHERE action='community.escalation_resolved' AND object_id=$1`, [norm]))).rows;
    expect(a).toEqual([{ actor: 'operator:suat', detail: { outcome: 'resolved', category: 'complaint', severity: 'normal', note: 'refund issued in Shopify, replied by DM' } }]);
    expect((await listEscalations(op, T(), { brandId: w.brandId })).map(e => e.id)).not.toContain(norm);
  });
  it('dismissing a safety/critical escalation needs a >= 30 char rationale; the app role cannot resolve at all', async () => {
    const crit = await escalation('safety', 'critical', 'it burned my skin');
    await expect(resolveEscalation(op, T(), crit, { operator: 'suat', outcome: 'dismissed', note: 'spam account' })).rejects.toThrow(/rationale/);
    await expect(withScope(app, w.scope, c => c.query(`UPDATE oge.community_escalations SET state='DISMISSED' WHERE id=$1`, [crit]))).rejects.toThrow(/human act/);
    expect(await resolveEscalation(op, T(), crit, { operator: 'suat', outcome: 'dismissed', note: 'account is a known bot network; no product in the photo' })).toMatchObject({ state: 'DISMISSED' });
    await expect(showEscalation(op, T(), 'nope')).rejects.toThrow(/bad_escalation_id/);
    await expect(showEscalation(op, { tenantId: randomUUID() }, crit)).rejects.toThrow(/not_found/);     // another tenant does not see it
  });
});
