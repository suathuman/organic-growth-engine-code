/** Owner follow-up 2026-12-02: "no DM link while the product is not sellable" stays — and switches on by itself when the destination sweep sees the
 *  store selling (structured availability on the product page). Fail closed: UNKNOWN never unlocks; a sold-out page blocks even an IN_STOCK row. oge_test only. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { makeWorld } from '../fixtures/fake-community-world.js';
import { pageAvailability, sweepDestinations, type HealthVerdict } from '../../engines/conversion/destination-health.js';
import { routeProduct } from '../../engines/conversion/router.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });

describe('pageAvailability (structured data only)', () => {
  it('JSON-LD / microdata / meta; sold out wins; free text never counts', () => {
    expect(pageAvailability('<script type="application/ld+json">{"offers":{"availability":"https://schema.org/InStock"}}</script>')).toBe('SELLABLE');
    expect(pageAvailability('<link itemprop="availability" href="http://schema.org/OutOfStock">')).toBe('NOT_SELLABLE');
    expect(pageAvailability('<meta property="og:availability" content="instock">')).toBe('SELLABLE');
    expect(pageAvailability('{"availability":"InStock"} {"availability":"SoldOut"}')).toBe('SELLABLE');            // one size sold out: the product still sells
    expect(pageAvailability('{"availability":"SoldOut"} {"availability":"OutOfStock"}')).toBe('NOT_SELLABLE');
    expect(pageAvailability('<p>In stock! Buy now</p>')).toBe('UNKNOWN');
    expect(pageAvailability('{"availability":"https://schema.org/PreOrder"}')).toBe('UNKNOWN');
  });
});

describe('sellable gate on link issuance', () => {
  it('prelaunch product (stock UNKNOWN): availability_unknown until a fresh sweep sees the page selling → link; sold out locks it again; an IN_STOCK row is never blocked by the sweep; flips audited', async () => {
    const w = await makeWorld(app, op, { label: 'sell', platforms: ['instagram'] });
    const pid = w.products[0]!.id;
    await withScope(op, w.scope, c => c.query(`UPDATE oge.products SET stock_state='UNKNOWN' WHERE id=$1`, [pid]));
    const route = () => routeProduct(app, { tenantId: w.tenantId, brandId: w.brandId, platform: 'instagram', productId: pid, market: 'US', lang: 'en', method: 'private_reply' }, { healthCheck: async () => true, healthTtlMs: 45 * 60_000 });
    expect(await route()).toEqual({ ok: false, reason: 'availability_unknown' });                                        // the gate as it is today
    let page: HealthVerdict = { healthy: true, reason: null, sellable: 'UNKNOWN' };
    await sweepDestinations(app, w.scope, async () => page); expect(await route()).toEqual({ ok: false, reason: 'availability_unknown' });   // UNKNOWN never unlocks
    page = { healthy: true, reason: null, sellable: 'SELLABLE' };
    expect((await sweepDestinations(app, w.scope, async () => page)).sellable).toEqual({ [w.host]: 'SELLABLE' });
    const ok = await route(); expect(ok.ok).toBe(true);                                                                 // switched on by itself
    page = { healthy: true, reason: null, sellable: 'NOT_SELLABLE' }; await sweepDestinations(app, w.scope, async () => page);
    const r2 = await routeProduct(app, { tenantId: w.tenantId, brandId: w.brandId, platform: 'instagram', productId: pid, market: 'US', lang: 'en', method: 'private_reply' }, { healthTtlMs: 45 * 60_000 });
    expect(r2).toEqual({ ok: false, reason: 'availability_unknown' });                                                   // locked again for the UNKNOWN row
    await withScope(op, w.scope, c => c.query(`UPDATE oge.products SET stock_state='IN_STOCK' WHERE id=$1`, [pid]));
    expect((await routeProduct(app, { tenantId: w.tenantId, brandId: w.brandId, platform: 'instagram', productId: pid, market: 'US', lang: 'en', method: 'public_link' }, { healthTtlMs: 45 * 60_000 })).ok).toBe(true);   // operator truth wins
    const flips = (await withScope(app, w.scope, c => c.query(`SELECT detail->>'from' AS f, detail->>'to' AS t FROM oge.audit_events WHERE action='conversion.destination_sellable' ORDER BY id`))).rows;
    expect(flips).toEqual([{ f: 'UNKNOWN', t: 'SELLABLE' }, { f: 'SELLABLE', t: 'NOT_SELLABLE' }]);
  });
});
