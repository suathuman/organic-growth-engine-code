/**
 * Acceptance G1: the planner rotates only through platforms that can actually publish, deprioritises/suspends platforms whose recent releases ended
 * held/denied/rejected/unresolved-quarantined, and never re-drafts the same unpublishable platform every cycle (rotation is keyed on DRAFTED counts, not on 48 h measurements).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { factEvidence } from '../helpers/signers.js';
import { makeWorld, type World } from '../fixtures/fake-community-world.js';
import { seedPublication } from '../fixtures/seed-publication.js';
import { decideBrand, DEFAULT_POLICY, readBrandInputs, type BrandInputs } from '../../engines/planning/next-cycle.js';
import { tiktokBusinessSubject } from '../../guardian/signer/subjects.js';

let app: Pool, op: Pool;
beforeAll(() => { app = appPool(6); op = operatorPool(2); });
afterAll(async () => { await app.end(); await op.end(); });
const NOW = new Date('2026-11-29T12:00:00Z');

type P = BrandInputs['platforms'][number];
const plat = (platform: string, o: Partial<P> = {}): P => ({ platform, accounts: 1, posts: 0, medianViews48h: null, ordersPer1kViews: null, snapshotIds: [], publish: { ok: true, reasons: [] }, drafted: 0, unresolvedQuarantine: 0, recentBad: 0, recentVerified: 0, ...o });
const inputs = (platforms: P[]): BrandInputs => ({ brandId: 'b', slug: 'b', tz: 'UTC', markets: [{ market: 'US', locale: 'en-US' }], insights: [{ id: 'i', confidence: 0.8, category: 'x' }], products: [{ id: 'p', title: 'P', briefs: 0 }], platforms,
  openBriefs: 0, briefsToday: 0, pendingDrafts: 0, lastPlannedAt: 0, llmRemainingMinor: 10_000, genRemainingMinor: 10_000, runningPostingExperiment: null, concludedPostingExperiment: null, lessons: [] });
const pol = DEFAULT_POLICY(NOW);

describe('G3 daily allowance', () => {
  it('a draft retired for a stale insight frees its daily slot; other briefs of the day still count', () => {
    const p1 = { ...pol, perBrandMaxBriefsPerDay: 1 }; const base = inputs([plat('instagram')]);
    expect(decideBrand({ ...base, briefsToday: 1 }, p1).briefDemand).toBe(0);                                 // one live brief today → cap reached
    expect(decideBrand({ ...base, briefsToday: 1, retiredStaleToday: 1 }, p1).briefDemand).toBe(1);           // it was retired stale → slot free again
    expect(decideBrand({ ...base, briefsToday: 2, retiredStaleToday: 1 }, p1).briefDemand).toBe(0);           // a second, live brief still uses the slot
  });
});

describe('G1 pure decision', () => {
  it('rotation does not starve: with nothing ever measured every publishable platform gets a turn (old order: always the same first platform)', () => {
    const names = ['facebook', 'instagram', 'tiktok', 'youtube']; const drafted: Record<string, number> = Object.fromEntries(names.map(n => [n, 0])); const picks: string[] = [];
    for (let k = 0; k < 12; k++) { const d = decideBrand(inputs(names.map(n => plat(n, { drafted: drafted[n]! }))), pol); const p = d.platformChoice.platform!; picks.push(p); drafted[p]!++; }
    expect(new Set(picks).size).toBe(4); expect(Math.max(...Object.values(drafted)) - Math.min(...Object.values(drafted))).toBeLessThanOrEqual(1); expect(picks.slice(0, 4).sort()).toEqual(names);
  });
  it('platforms that cannot publish never take part (reasons are recorded); none publishable → blocked, no demand', () => {
    const d = decideBrand(inputs([plat('facebook', { publish: { ok: false, reasons: ['ai_label_unverified'] } }), plat('tiktok', { publish: { ok: false, reasons: ['tiktok_private_direct_post_not_allowed'] } }), plat('youtube')]), pol);
    expect(d.platformChoice.platform).toBe('youtube'); expect(d.platformChoice.excluded).toEqual({ facebook: 'ai_label_unverified', tiktok: 'tiktok_private_direct_post_not_allowed' });
    const none = decideBrand(inputs([plat('facebook', { publish: { ok: false, reasons: ['capability_blocked'] } })]), pol);
    expect(none.eligible).toBe(false); expect(none.blockedBy).toContain('no_publishable_platform'); expect(none.briefDemand).toBe(0); expect(none.platformChoice.platform).toBeNull();
  });
  it('a platform with an unresolved quarantine / recent rejection is deprioritised, suspended after two, and re-admitted once something verified', () => {
    const base = [plat('facebook', { drafted: 0 }), plat('instagram', { drafted: 5 })];
    expect(decideBrand(inputs([plat('facebook', { drafted: 0, unresolvedQuarantine: 1 }), base[1]!]), pol).platformChoice.platform).toBe('instagram');      // healthy first although it was drafted more
    expect(decideBrand(inputs([plat('facebook', { unresolvedQuarantine: 1 })]), pol).platformChoice.platform).toBe('facebook');                                // the only candidate still gets work (not suspended yet)
    const two = decideBrand(inputs([plat('facebook', { unresolvedQuarantine: 1, recentBad: 1 }), base[1]!]), pol); expect(two.platformChoice.platform).toBe('instagram'); expect(two.platformChoice.excluded!.facebook).toMatch(/^suspended/);
    const only = decideBrand(inputs([plat('facebook', { unresolvedQuarantine: 2 })]), pol); expect(only.blockedBy).toContain('all_publishable_platforms_suspended'); expect(only.briefDemand).toBe(0);
    expect(decideBrand(inputs([plat('facebook', { unresolvedQuarantine: 2, recentVerified: 1 }), base[1]!]), pol).platformChoice.platform).toBe('facebook');       // proven to publish → not suspended
  });
  it('a never-measured platform BESIDE measured ones does not win every cycle (the reported case): it explores until it has its exploration drafts, then yields until a measurement exists', () => {
    const measured = plat('instagram', { medianViews48h: 500, posts: 4, drafted: 4 });
    expect(decideBrand(inputs([plat('facebook', { drafted: 0 }), measured]), pol).platformChoice.platform).toBe('facebook');          // explores first
    expect(decideBrand(inputs([plat('facebook', { drafted: 1 }), measured]), pol).platformChoice.platform).toBe('facebook');
    const yields = decideBrand(inputs([plat('facebook', { drafted: 2, recentVerified: 1 }), measured]), pol);                         // even after an operator confirmed it
    expect(yields.platformChoice).toMatchObject({ platform: 'instagram', basis: expect.stringMatching(/^exploit/) });
    const picks: string[] = []; let fb = 0; for (let k = 0; k < 10; k++) { const d = decideBrand(inputs([plat('facebook', { drafted: fb }), measured]), pol); picks.push(d.platformChoice.platform!); if (d.platformChoice.platform === 'facebook') fb++; }
    expect(picks.filter(x => x === 'facebook')).toHaveLength(2);                                                                      // exactly its exploration drafts, never every cycle
  });
  it('measured platforms are still exploited (best score), unmeasured explored first', () => {
    const d = decideBrand(inputs([plat('instagram', { medianViews48h: 100, posts: 3 }), plat('youtube', { medianViews48h: 900, posts: 3 })]), pol); expect(d.platformChoice).toMatchObject({ platform: 'youtube', basis: expect.stringMatching(/^exploit/) });
    expect(decideBrand(inputs([plat('instagram', { medianViews48h: 100, posts: 3 }), plat('youtube')]), pol).platformChoice.platform).toBe('youtube');
  });
});

describe('G1 DB-derived publish ability (same predicates as preflight)', () => {
  const cap = (w: World, platform: string, o: { provider?: string; status?: string; ai?: string; own?: string; automation?: string; evidence?: string[]; validUntil?: Date; markets?: string[] } = {}) => withScope(app, w.scope, c => c.query(
    `INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, allowed_automation, own_brand_label_supported, ai_label_supported, markets, paid, policy_version, valid_until, paid_partnership_label_supported, evidence_ids)
     VALUES ($1,$2,$3,$4,$5,'publish_short_video','v-test',$6,$7,$8,$9,$10,false,1,$11,'true',$12::uuid[])`,
    [w.tenantId, w.brandId, w.accounts[platform]!.id, o.provider ?? ({ instagram: 'meta', facebook: 'meta', youtube: 'google', tiktok: 'tiktok' } as Record<string, string>)[platform], platform, o.status ?? 'LIVE_VERIFIED', o.automation ?? 'true', o.own ?? 'true', o.ai ?? 'true', o.markets ?? ['US', 'DE', 'CA'], o.validUntil ?? new Date(Date.now() + 86_400_000), o.evidence ?? []]));
  const read = async (w: World) => Object.fromEntries((await readBrandInputs(app, w.tenantId, w.brandId, new Date())).platforms.map(p => [p.platform, p]));

  it('ACTIVE account + live unexpired capability + usable disclosure = publishable; every missing piece excludes with its reason', async () => {
    const w = await makeWorld(app, op, { label: 'g1', platforms: ['instagram', 'facebook', 'tiktok', 'youtube'] });
    expect((await read(w)).instagram!.publish).toEqual({ ok: false, reasons: ['no_capability'] });
    await cap(w, 'instagram'); await cap(w, 'facebook', { ai: 'false' }); await cap(w, 'tiktok'); await cap(w, 'youtube', { status: 'BLOCKED' });
    const r = await read(w);
    expect(r.instagram!.publish).toEqual({ ok: true, reasons: [] });
    expect(r.facebook!.publish!.reasons).toEqual(['ai_label_unverified']);                                       // disclosure route unusable → not drafted for
    expect(r.tiktok!.publish!.reasons).toEqual(['tiktok_private_direct_post_not_allowed']);                      // the unaudited Direct Post route stays denied
    expect(r.youtube!.publish!.reasons).toEqual(['capability_blocked']);
  });
  it('expired capability, non-live status, automation unknown, market not covered → excluded', async () => {
    const w = await makeWorld(app, op, { label: 'g1b', platforms: ['instagram', 'youtube', 'facebook'] });
    await cap(w, 'instagram', { validUntil: new Date(Date.now() - 1000) }); await cap(w, 'youtube', { automation: 'unknown', status: 'DOC_VERIFIED' }); await cap(w, 'facebook', { markets: ['DE'] });
    const r = await read(w);
    expect(r.instagram!.publish!.reasons).toEqual(['capability_expired']); expect(r.youtube!.publish!.reasons).toEqual(['capability_not_live:DOC_VERIFIED', 'automation_unknown']); expect(r.facebook!.publish!.reasons).toEqual(['capability_market_not_covered']);
  });
  it('TikTok becomes publishable ONLY via the Business route with attested eligibility evidence on its capability', async () => {
    const w = await makeWorld(app, op, { label: 'g1c', platforms: ['tiktok'] }); const acc = w.accounts.tiktok!;
    const ev = await withScope(app, w.scope, c => factEvidence(c, { tenantId: w.tenantId, brandId: w.brandId, kind: 'policy', subjectType: 'account', subjectRef: tiktokBusinessSubject(acc.id, 'media.verified.example') }));
    await cap(w, 'tiktok', { provider: 'tiktok_business', evidence: [] }); expect((await read(w)).tiktok!.publish!.reasons).toEqual(['tiktok_business_not_eligible']);
    const w2 = await makeWorld(app, op, { label: 'g1d', platforms: ['tiktok'] }); const acc2 = w2.accounts.tiktok!;
    const ev2 = await withScope(app, w2.scope, c => factEvidence(c, { tenantId: w2.tenantId, brandId: w2.brandId, kind: 'policy', subjectType: 'account', subjectRef: tiktokBusinessSubject(acc2.id, 'media.verified.example') }));
    await cap(w2, 'tiktok', { provider: 'tiktok_business', evidence: [ev2] }); expect((await read(w2)).tiktok!.publish).toEqual({ ok: true, reasons: [] }); void ev;
  });
  it('outcomes: unresolved quarantine and rejections count against the platform; an operator resolution clears the quarantine; drafted counts feed the rotation', async () => {
    const w = await makeWorld(app, op, { label: 'g1e', platforms: ['facebook', 'instagram'] });
    await cap(w, 'facebook'); await cap(w, 'instagram');
    const q = await seedPublication(app, { scope: w.scope, account: w.accounts.facebook!, productId: w.products[0]!.id, remoteId: 'fbq1', state: 'QUARANTINED' });
    await seedPublication(app, { scope: w.scope, account: w.accounts.instagram!, productId: w.products[0]!.id, remoteId: null, state: 'REJECTED' });
    await seedPublication(app, { scope: w.scope, account: w.accounts.instagram!, productId: w.products[0]!.id, remoteId: 'ig1', state: 'PUBLIC_VERIFIED' });
    const inv = await withScope(app, w.scope, async c => (await c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, cutoff_at) VALUES ($1,$2,'tiktok',$3,now()) RETURNING id::text`, [w.tenantId, w.brandId, `tt-${randomUUID().slice(0, 8)}`])).rows[0].id as string);
    await withScope(app, w.scope, async c => { for (let k = 0; k < 3; k++) await c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
      VALUES ($1,$2,$3,$4,$5::jsonb,'seed audience','seed relevance','{US}','seed hook strategy','seed retention','seed objective','{facebook}','g1-seed')`, [w.tenantId, w.brandId, w.products[0]!.id, `Seeded facebook brief ${k} for the rotation counters`, JSON.stringify([{ kind: 'research_inventory', ref: inv }])]); });
    let r = await read(w); expect(r.facebook).toMatchObject({ unresolvedQuarantine: 1, drafted: 3, recentBad: 0 }); expect(r.instagram).toMatchObject({ recentBad: 1, recentVerified: 1, drafted: 0 });
    await withScope(op, { tenantId: w.tenantId }, c => c.query(`INSERT INTO oge.publication_resolutions(tenant_id, brand_id, publication_id, decision, evidence, resolved_by, previous_state) VALUES ($1,$2,$3,'withdraw','{"note":"operator took the reel down"}','suat','QUARANTINED')`, [w.tenantId, w.brandId, q.publicationId]));
    r = await read(w); expect(r.facebook!.unresolvedQuarantine).toBe(0);
    const d = decideBrand({ ...inputs([]), ...(await readBrandInputs(app, w.tenantId, w.brandId, new Date())) }, DEFAULT_POLICY(new Date())); expect(d.platformChoice.platform).toBe('instagram');   // facebook drafted 3×, instagram 0×
  });
  it('a reconnect (permission epoch bump) voids old bad outcomes: a re-activated account is not suspended for what happened under the old grant', async () => {
    const w = await makeWorld(app, op, { label: 'g1f', platforms: ['youtube'] }); await cap(w, 'youtube');
    for (let k = 0; k < 2; k++) await seedPublication(app, { scope: w.scope, account: w.accounts.youtube!, productId: w.products[0]!.id, remoteId: null, state: 'REJECTED' });
    expect((await read(w)).youtube).toMatchObject({ recentBad: 2 });
    await withScope(app, w.scope, c => c.query(`UPDATE oge.account_registry SET permission_epoch = permission_epoch + 1 WHERE id=$1`, [w.accounts.youtube!.id]));
    expect((await read(w)).youtube).toMatchObject({ recentBad: 0 });
  });
});
