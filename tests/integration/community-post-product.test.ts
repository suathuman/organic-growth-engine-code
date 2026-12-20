/** Acceptance G6: the product of a comment's post comes from OUR publication's manifest — no operator mapping row needed. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { makeWorld, approveKnowledge } from '../fixtures/fake-community-world.js';
import { seedPublication } from '../fixtures/seed-publication.js';
import { resolveProduct } from '../../engines/community/facts.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });
const resolve = (w: { scope: { tenantId: string; brandId: string } }, platform: string, postRef: string | null, text = 'I want to buy it, where?') => withScope(app, w.scope, c => resolveProduct(c, w.scope.brandId, { platform, postRef, text }));
const two = [{ title: 'Alpine Merino Sweater', priceMinor: 18900, currency: 'USD', stock: 'IN_STOCK' }, { title: 'Glacier Wool Beanie', priceMinor: 4900, currency: 'USD', stock: 'IN_STOCK' }];

describe('G6 post → product from our own publication manifest', () => {
  it('resolves the manifest productId automatically (two products, no title words in the comment, NO operator row)', async () => {
    const w = await makeWorld(app, op, { label: 'g6', platforms: ['instagram', 'facebook'], products: two });
    await seedPublication(app, { scope: w.scope, account: w.accounts.instagram!, productId: w.products[1]!.id, remoteId: '17900000000000001', state: 'PUBLIC_VERIFIED' });
    expect(await resolve(w, 'instagram', '17900000000000001')).toBe(w.products[1]!.id);
    expect(await resolve(w, 'instagram', '17900000000000002')).toBeNull();                       // a post OGE did not publish and no operator row: still unresolved
    expect(await resolve(w, 'facebook', '17900000000000001')).toBeNull();                        // same remote id on another platform is not our post
    expect(await resolve(w, 'instagram', null)).toBeNull();
  });
  it('a QUARANTINED (live) post resolves too; a publication that never reached the platform (no remote id) does not', async () => {
    const w = await makeWorld(app, op, { label: 'g6q', platforms: ['facebook'], products: two });
    await seedPublication(app, { scope: w.scope, account: w.accounts.facebook!, productId: w.products[0]!.id, remoteId: '9990001', state: 'QUARANTINED' });
    await seedPublication(app, { scope: w.scope, account: w.accounts.facebook!, productId: w.products[1]!.id, remoteId: null, state: 'RELEASED' });
    expect(await resolve(w, 'facebook', '9990001')).toBe(w.products[0]!.id);
  });
  it('another brand\'s post (same remote id string) is never used; the operator row still serves foreign posts', async () => {
    const a = await makeWorld(app, op, { label: 'g6a', platforms: ['instagram'], products: two });
    const b = await makeWorld(app, op, { label: 'g6b', platforms: ['instagram'], products: two });
    await seedPublication(app, { scope: a.scope, account: a.accounts.instagram!, productId: a.products[1]!.id, remoteId: '5550001', state: 'PUBLIC_VERIFIED' });
    expect(await resolve(b, 'instagram', '5550001')).toBeNull();
    await approveKnowledge(op, b, { kind: 'brand_fact', key: 'post_product:instagram:5550001', answer: b.products[0]!.id });
    expect(await resolve(b, 'instagram', '5550001')).toBe(b.products[0]!.id);                    // operator knowledge for a post OGE did not publish
  });
  it('the manifest wins over a stale operator mapping for OUR post; an ambiguous manifest set is never guessed', async () => {
    const w = await makeWorld(app, op, { label: 'g6c', platforms: ['instagram'], products: two });
    await seedPublication(app, { scope: w.scope, account: w.accounts.instagram!, productId: w.products[1]!.id, remoteId: '7770001', state: 'PUBLIC_VERIFIED' });
    await approveKnowledge(op, w, { kind: 'brand_fact', key: 'post_product:instagram:7770001', answer: w.products[0]!.id });
    expect(await resolve(w, 'instagram', '7770001')).toBe(w.products[1]!.id);
    await seedPublication(app, { scope: w.scope, account: w.accounts.instagram!, productId: w.products[0]!.id, remoteId: '7770002', state: 'PUBLIC_VERIFIED' });
    await seedPublication(app, { scope: w.scope, account: w.accounts.instagram!, productId: w.products[1]!.id, remoteId: '7770002', state: 'PUBLIC_VERIFIED' });
    expect(await resolve(w, 'instagram', '7770002', 'hello')).toBeNull();
  });
});
