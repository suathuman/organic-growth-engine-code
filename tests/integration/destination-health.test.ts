/**
 * PLR-05 (LD-29): the production destination check (https only, same-host redirects, storefront lock = FAIL, fail closed) and the scheduled sweep:
 * a broken product page fails its destination, the router then issues NO link, a new FAIL raises exactly one human task per failure epoch, and a
 * recovered destination returns to OK. Live-verification row PLR-05: "Break a store URL → destination FAIL; no link issued".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { makeWorld } from '../fixtures/fake-community-world.js';
import { checkDestinationUrl, sweepDestinations, type FetchLike, type HealthVerdict } from '../../engines/conversion/destination-health.js';
import { routeProduct } from '../../engines/conversion/router.js';
import { communityHandlers, communitySchedules } from '../../apps/worker/community-handlers.js';
import { closeTask } from '../../apps/operator/tasks.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });

type Page = { status: number; type?: string; location?: string; body?: string; throws?: string };
function site(pages: Record<string, Page>): FetchLike & { hits: string[] } {
  const hits: string[] = [];
  const f = (async (url: string, init: { signal: AbortSignal }) => {
    hits.push(url); const p = pages[url] ?? { status: 404, type: 'text/html' };
    if (p.throws === 'timeout') return new Promise((_r, rej) => init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }));
    if (p.throws) throw new Error(p.throws);
    const h: Record<string, string> = { 'content-type': p.type ?? 'text/html; charset=utf-8', ...(p.location && { location: p.location }) };
    return { status: p.status, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, text: async () => p.body ?? '<html>ok</html>' };
  }) as unknown as FetchLike & { hits: string[] };
  f.hits = hits; return f;
}

describe('checkDestinationUrl (production check)', () => {
  const H = 'https://shop.example.com';
  it('healthy only for a 200 HTML product page; same-host redirects are followed', async () => {
    expect(await checkDestinationUrl(site({ [`${H}/products/a`]: { status: 200 } }), `${H}/products/a`)).toEqual({ healthy: true, reason: null, status: 200, sellable: 'UNKNOWN' });
    const s = site({ [`${H}/products/a`]: { status: 301, location: '/products/a-new' }, [`${H}/products/a-new`]: { status: 200 } });
    expect((await checkDestinationUrl(s, `${H}/products/a`)).healthy).toBe(true); expect(s.hits).toHaveLength(2);
  });
  it('fails closed: 404/5xx, off-host or http redirect, password-locked store, non-HTML, plain http, timeout, network error, redirect loop', async () => {
    const r = async (pages: Record<string, Page>, url = `${H}/products/a`, o = {}) => (await checkDestinationUrl(site(pages), url, o)).reason;
    expect(await r({})).toBe('http_404');
    expect(await r({ [`${H}/products/a`]: { status: 503 } })).toBe('http_503');
    expect(await r({ [`${H}/products/a`]: { status: 302, location: 'https://evil.example.net/x' } })).toBe('redirect_off_host');
    expect(await r({ [`${H}/products/a`]: { status: 302, location: 'http://shop.example.com/products/a' } })).toBe('redirect_off_host');
    expect(await r({ [`${H}/products/a`]: { status: 302, location: '/password' } })).toBe('storefront_locked');
    expect(await r({ [`${H}/products/a`]: { status: 200, body: '<form method="post" action="/password">' } })).toBe('storefront_locked');
    expect(await r({ [`${H}/products/a`]: { status: 200, type: 'application/json' } })).toBe('not_html');
    expect(await r({}, 'http://shop.example.com/products/a')).toBe('not_https_default_port');
    expect(await r({}, 'https://shop.example.com:8443/products/a')).toBe('not_https_default_port');
    expect(await r({ [`${H}/products/a`]: { status: 200, throws: 'timeout' } }, `${H}/products/a`, { timeoutMs: 50 })).toBe('timeout');
    expect(await r({ [`${H}/products/a`]: { status: 200, throws: 'ECONNREFUSED' } })).toBe('network_error');
    expect(await r({ [`${H}/products/a`]: { status: 302, location: '/products/a' } })).toBe('too_many_redirects');
  });
});

describe('sweep + router + human task', () => {
  it('break a store URL → destination FAIL, no link issued, one task per failure epoch; recovery → OK and links again', async () => {
    const w = await makeWorld(app, op, { label: 'dh', platforms: ['instagram'] });
    const broken = new Set<string>(); const check = async (url: string): Promise<HealthVerdict> => broken.has(new URL(url).pathname) ? { healthy: false, reason: 'http_404' } : { healthy: true, reason: null };
    const state = async () => (await withScope(app, w.scope, c => c.query(`SELECT health_state, health_detail FROM oge.conversion_destinations WHERE id=$1`, [w.destId]))).rows[0];
    const handler = communityHandlers({ adapterFor: () => null, pepper: () => 'p', destinationCheck: check }).destination_health!;
    const lease = { tenantId: w.tenantId, brandId: null, jobId: 'j', payload: {} } as never;
    const run = async () => { const r = await handler({ pool: app, lease, scope: { tenantId: w.tenantId }, signal: new AbortController().signal } as never); if (!r.ok) throw new Error(JSON.stringify(r)); return (r as { result: { tasks: number; failed: number } }).result; };
    const tasks = async () => (await withScope(app, w.scope, c => c.query(`SELECT payload FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='destination_unhealthy' ORDER BY created_at`))).rows.map(r => r.payload);

    expect(await run()).toMatchObject({ failed: 0, tasks: 0 }); expect((await state()).health_state).toBe('OK');
    broken.add(`/products/${w.products[0]!.sku.toLowerCase()}`);
    expect(await run()).toMatchObject({ failed: 1, tasks: 1 });
    expect(await state()).toEqual({ health_state: 'FAIL', health_detail: `http_404 at /products/${w.products[0]!.sku.toLowerCase()}` });
    let hook = 0; const r = await routeProduct(app, { tenantId: w.tenantId, brandId: w.brandId, platform: 'instagram', productId: w.products[0]!.id, market: 'US', lang: 'en', method: 'public_link' }, { healthCheck: async () => { hook++; return true; } });
    expect(r).toEqual({ ok: false, reason: 'destination_unhealthy' }); expect(hook).toBe(0);                     // a fresh FAIL from the sweep blocks links without a re-check
    expect(await run()).toMatchObject({ failed: 1, tasks: 0 });                                                       // still FAIL: no second task
    expect(await tasks()).toEqual([expect.objectContaining({ type: 'destination_unhealthy', subject: w.destId, host: w.host, reason: 'http_404' })]);
    broken.clear(); expect(await run()).toMatchObject({ failed: 0 }); expect((await state()).health_state).toBe('OK');
    broken.add(`/products/${w.products[0]!.sku.toLowerCase()}`); expect(await run()).toMatchObject({ tasks: 0 });   // the first task is still OPEN: no duplicate
    const first = (await withScope(app, w.scope, c => c.query(`SELECT id FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='destination_unhealthy'`))).rows[0].id;
    await closeTask(op, { tenantId: w.tenantId }, first, { operator: 'suat', outcome: 'resolved', note: 'product page restored in Shopify' });
    expect(await run()).toMatchObject({ tasks: 1 });                                                                 // failing again after the task was closed → a new task (epoch 1)
    expect(await tasks()).toHaveLength(2);
    const audit = (await withScope(app, w.scope, c => c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action='conversion.destination_failed' AND object_id=$1`, [w.destId]))).rows[0].n; expect(audit).toBe(2);
  });
  it('a FAIL the router saw first still raises a task on the next sweep; a 429 is inconclusive (state kept, no task); duplicate paths are checked once', async () => {
    const w = await makeWorld(app, op, { label: 'dh3', platforms: ['instagram'], markets: [{ id: 'US', locale: 'en-US', currency: 'USD', ships: true }, { id: 'CA', locale: 'en-CA', currency: 'USD', ships: true }] });
    const r0 = await routeProduct(app, { tenantId: w.tenantId, brandId: w.brandId, platform: 'instagram', productId: w.products[0]!.id, market: 'US', lang: 'en', method: 'public_link' }, { healthCheck: async () => false });
    expect(r0).toEqual({ ok: false, reason: 'destination_unhealthy' });
    const h = communityHandlers({ adapterFor: () => null, pepper: () => 'p', destinationCheck: async () => ({ healthy: false, reason: 'http_404' }) }).destination_health!;
    const ctx = { pool: app, lease: { tenantId: w.tenantId, brandId: null, jobId: 'j', payload: {} }, scope: { tenantId: w.tenantId }, signal: new AbortController().signal } as never;
    expect(await h(ctx)).toMatchObject({ ok: true, result: { failed: 1, tasks: 1 } });
    const seen: string[] = []; const throttled = await sweepDestinations(app, w.scope, async u => { seen.push(u); return { healthy: false, reason: 'http_429', inconclusive: true }; });
    expect(throttled).toMatchObject({ inconclusive: 1, failed: 0, ok: 0 }); expect(new Set(seen).size).toBe(seen.length);   // same product path in two markets: one request
    expect((await withScope(app, w.scope, c => c.query(`SELECT health_state FROM oge.conversion_destinations WHERE id=$1`, [w.destId]))).rows[0].health_state).toBe('FAIL');
    expect(await checkDestinationUrl(site({ 'https://s.example.com/p': { status: 429 } }), 'https://s.example.com/p')).toMatchObject({ healthy: false, inconclusive: true });
  });
  it('a disabled destination is not swept; a check that throws counts as FAIL; the schedule exists and the handler is tenant-level', async () => {
    const w = await makeWorld(app, op, { label: 'dh2', platforms: ['instagram'] });
    expect((await sweepDestinations(app, w.scope, async () => { throw new Error('boom'); })).failed).toBe(1);
    await withScope(app, w.scope, c => c.query(`UPDATE oge.conversion_destinations SET status='disabled' WHERE id=$1`, [w.destId]));
    expect((await sweepDestinations(app, w.scope, async () => ({ healthy: true, reason: null }))).destinations).toBe(0);
    expect(communitySchedules().find(s => s.name === 'destination-health')).toMatchObject({ kind: 'destination_health', everyMs: 30 * 60_000 });
    const h = communityHandlers({ adapterFor: () => null, pepper: () => 'p' });
    expect(h.destination_health!.tenantOnly).toBe(true);
    expect(await h.destination_health!({ pool: app, lease: { tenantId: w.tenantId, brandId: null, jobId: 'j', payload: {} }, scope: { tenantId: w.tenantId }, signal: new AbortController().signal } as never)).toMatchObject({ ok: true, result: { skipped: expect.any(String) } });
  });
});
