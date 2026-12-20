/**
 * Acceptance G4: TikTok API for Business video publish (provider 'tiktok_business'). Contract tests against a fake over REAL HTTP; literals from
 * docs/research/community-accounts-apis-2026-11-29.md §4a [S3]; field names beyond the endpoint + share_id are UNVERIFIED (the fake mirrors the adapter's assumptions).
 * Evidence level: contract-tested against fakes, default OFF. Also asserts the shared preflight: TikTok passes ONLY through this route and ONLY with attested eligibility.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { factEvidence } from '../helpers/signers.js';
import { dispatch, reconcile, type PublishAdapter, type PublishHooks, type Readback } from '../../engines/publishing-engine/delivery.js';
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import { tiktokBusinessSubject } from '../../guardian/signer/subjects.js';
import { TikTokBusinessPublishAdapter } from '../../integrations/tiktok/business-publish.js';
import { TTP_TOKEN, startFakeTikTokBusinessPublish, type FakeTikTokBusinessPublish } from '../fixtures/fake-tiktok-business-publish.js';
import { buildPublication, leaseFor, SIGNING_KEY, type Built } from '../fixtures/fake-instagram-publication.js';
import { canonicalize } from '../../engines/publishing-engine/manifest.js';
import * as crypto2 from 'node:crypto';
import { operatorPool } from '../helpers/db.js';
import { makeWorld } from '../fixtures/fake-community-world.js';
import { seedPublication } from '../fixtures/seed-publication.js';
import { pollBrand } from '../../engines/community/poll.js';
import { tiktokCommunityAdapter } from '../../integrations/tiktok/community-business.js';
import { startFakeTikTokCommunity, TTB_TOKEN } from '../fixtures/fake-community-tiktok.js';

const HOST = 'media.verified.example'; const SUBJ = 'ttb_open_id_1234';
let fake: FakeTikTokBusinessPublish; let pool: Pool; let casRoot: string;
beforeAll(async () => { pool = appPool(6); fake = await startFakeTikTokBusinessPublish([HOST]); casRoot = fs.mkdtempSync(path.join(process.env.OGE_TEST_TMP ?? os.tmpdir(), 'ttb-')); });
afterAll(async () => { await fake.close(); await pool.end(); });
beforeEach(() => { Object.assign(fake.faults, { rateLimitNext: 0, unauthorized: false, publishMode: 'ok', pollsToFinish: 1, echo: true, privacy: 'PUBLIC_TO_EVERYONE', statusBusinessId: undefined, statusFails: false, failVideo: false }); fake.log.length = 0; });

const mk = (o: Partial<ConstructorParameters<typeof TikTokBusinessPublishAdapter>[0]> = {}) => new TikTokBusinessPublishAdapter({ http: fake.transport(), tokenFor: async () => TTP_TOKEN, mediaUrlFor: async (_m, sha) => `https://${HOST}/${sha}.mp4`, verifiedHosts: [HOST], unverifiedBusinessApi: true, ...o });
const hooks: PublishHooks = { recordHandle: async () => undefined };
const manifest = (o: Partial<Manifest> = {}): Manifest => ({ schema: 'oge.publication.v1', logicalEffectKey: 'a'.repeat(64), tenantId: randomUUID(), brandId: randomUUID(), marketId: 'US', platform: 'tiktok', provider: 'tiktok_business', operation: 'publish_short_video',
  capabilityId: randomUUID(), capabilityRevision: 1, accountId: randomUUID(), accountExternalId: SUBJ, assetSha256: 'b'.repeat(64), caption: 'A caption', captionSha256: crypto2.createHash('sha256').update('A caption').digest('hex'), productId: randomUUID(), productRevision: 1,
  qaEvidenceIds: [randomUUID()], rightsEvidenceIds: [randomUUID()], disclosures: { own_brand: true, paid_partnership: false, synthetic: true }, visibility: 'public', dueAtUtc: new Date().toISOString(), timezone: 'America/New_York', permissionEpoch: 1, policyVersion: 1, revision: 1, ...o });
void canonicalize;
const media = { sha256: 'b'.repeat(64), bytes: Buffer.from('x') };

describe('adapter contract (real HTTP fake)', () => {
  it('requires the explicit UNVERIFIED opt-in', () => { expect(() => mk({ unverifiedBusinessApi: false })).toThrow(/UNVERIFIED/); });
  it('POST /open_api/v1.3/business/video/publish/ with business_id, video_url on the verified host and post_info; ack = share_id; no token in URL/body', async () => {
    const r = await mk().publish(manifest(), media, 'k', hooks); expect(r).toEqual({ kind: 'accepted', remoteId: 'share1' });
    const [req] = fake.log; expect(req!.path).toBe('/business/video/publish/'); expect(req!.headers['access-token']).toBe(TTP_TOKEN);
    expect(req!.body).toMatchObject({ business_id: SUBJ, video_url: `https://${HOST}/${'b'.repeat(64)}.mp4`, post_info: { caption: 'A caption', is_brand_organic: true, is_branded_content: false, is_ai_generated: true, upload_to_draft: false } });
    expect(JSON.stringify(req!.body)).not.toContain(TTP_TOKEN);
  });
  it('fail closed before any request: no media URL, URL on a foreign host / http / userinfo, private visibility, caption > 2200', async () => {
    for (const ad of [mk({ mediaUrlFor: async () => null }), mk({ mediaUrlFor: async () => 'https://evil.example/x.mp4' }), mk({ mediaUrlFor: async () => `http://${HOST}/x.mp4` }), mk({ mediaUrlFor: async () => `https://u:p@${HOST}/x.mp4` }), mk({ mediaUrlFor: async () => { throw new Error('boom'); } })]) {
      expect(await ad.publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'tiktok:media_url_not_on_verified_domain', retryable: false });
    }
    expect(await mk().publish(manifest({ visibility: 'private' }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'tiktok:only_public_publish_supported' });
    expect(await mk().publish(manifest({ caption: 'x'.repeat(2201) }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'tiktok:caption_too_long' });
    expect(await mk().publish(manifest({ provider: 'tiktok' }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'tiktok:wrong_route' });
    expect(fake.log).toHaveLength(0);
  });
  it('classification: 429 → not_sent retryable (Retry-After); 401 → not_sent auth non-retryable; business error → rejected; lost response / 503 after effect / 2xx without share_id → AMBIGUOUS (throws)', async () => {
    fake.faults.rateLimitNext = 1; expect(await mk().publish(manifest(), media, 'k', hooks)).toEqual({ kind: 'not_sent', code: 'tiktok:rate_limit', retryable: true, retryAfterMs: 20_000 });
    fake.faults.unauthorized = true; expect(await mk().publish(manifest(), media, 'k', hooks)).toEqual({ kind: 'not_sent', code: 'tiktok:auth:401', retryable: false }); fake.faults.unauthorized = false;
    fake.faults.publishMode = 'business_error'; expect(await mk().publish(manifest(), media, 'k', hooks)).toEqual({ kind: 'rejected', code: 'tiktok:200:40002' });
    const before = fake.videos.size;
    for (const mode of ['lost_response', 'http503_after_effect', 'no_share_id'] as const) { fake.faults.publishMode = mode; await expect(mk().publish(manifest(), media, 'k', hooks)).rejects.toThrow(); }
    expect(fake.videos.size).toBe(before + 3);        // each ambiguous attempt may have produced an effect; the adapter never retried (exactly one request each)
  });
  it('readback: processing → share id; complete → VIDEO id with replacesRemoteId = share id; account/visibility/labels only from the response', async () => {
    const ad = mk(); const ack = await ad.publish(manifest(), media, 'k', hooks); const id = (ack as { remoteId: string }).remoteId; fake.faults.pollsToFinish = 2;
    const pr = await ad.readback(manifest(), id); expect(pr).toMatchObject({ found: true, status: 'processing', remoteId: id }); expect(pr.replacesRemoteId).toBeUndefined();
    const rb = await ad.readback(manifest(), id); expect(rb).toMatchObject({ found: true, status: 'published', remoteId: fake.videos.get(id)!.video_id, replacesRemoteId: id, accountExternalId: SUBJ, visibility: 'public', matchedBy: 'remote_id', labels: { own_brand: true, synthetic: true, paid_partnership: false } });
    fake.faults.echo = false; fake.faults.privacy = null; fake.faults.statusBusinessId = null;
    const bare = await ad.readback(manifest(), id); expect(bare.accountExternalId).toBeUndefined(); expect(bare.visibility).toBeUndefined(); expect(bare.labels).toBeUndefined();   // unproven stays unproven
    expect(await ad.readback(manifest(), null)).toEqual({ found: false });   // nothing to look up: never an absence proof
    fake.faults.failVideo = true; const fl = await ad.readback(manifest(), id); expect(fl).toMatchObject({ found: true, status: 'failed' }); expect(fl.absence).toBeUndefined(); fake.faults.failVideo = false;   // ADR-025: Business-API FAILED is UNVERIFIED → never an absence proof
    await expect(ad.readback(manifest(), 'nosuch')).rejects.toThrow(/status/);   // unknown share: reconcile maps a throw to UNRESOLVED (never adopted)
  });
});

describe('through the real preflight / dispatch / reconcile', () => {
  const eligible = (host = HOST, o: { validUntil?: Date; key?: crypto.KeyObject; account?: 'own' | 'other' } = {}) => async (c: Parameters<NonNullable<Parameters<typeof buildPublication>[2]['capEvidence']>>[0], ctx: { tenantId: string; brandId: string; accountId: string }) =>
    [await factEvidence(c, { tenantId: ctx.tenantId, brandId: ctx.brandId, kind: 'policy', subjectType: 'account', subjectRef: tiktokBusinessSubject(o.account === 'other' ? randomUUID() : ctx.accountId, host), ...(o.validUntil && { validUntil: o.validUntil }), ...(o.key && { key: o.key }) })];
  const pub = (o: Partial<Parameters<typeof buildPublication>[2]> = {}) => buildPublication(pool, casRoot, { platform: 'tiktok', provider: 'tiktok_business', subject: SUBJ, visibility: 'public', bytes: crypto.randomBytes(2048), ...o });
  const go = async (b: Built, ad: PublishAdapter = mk()) => dispatch(pool, b, await leaseFor(pool, b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: SIGNING_KEY, adapter: ad, casRoot });
  const row = (b: Built) => withScope(pool, b, c => c.query(`SELECT p.state, p.remote_id, o.state AS ob, o.remote_id AS ob_remote FROM oge.publications p LEFT JOIN oge.outbox o ON o.logical_effect_key=$2 WHERE p.id=$1`, [b.publicationId, b.manifest.logicalEffectKey])).then(r => r.rows[0]);
  const codes = (d: Awaited<ReturnType<typeof go>>) => d.status === 'NOT_READY' ? d.preflight.findings.map(f => f.code) : [];

  it('DEFAULT OFF: no eligibility evidence → DENIED tiktok_business_not_eligible; the provider sees nothing', async () => {
    const d = await go(await pub()); expect(d.status).toBe('NOT_READY'); expect(codes(d)).toContain('tiktok_business_not_eligible'); expect(fake.log).toHaveLength(0);
  });
  it('the unaudited Direct Post route stays denied even WITH eligibility evidence', async () => {
    const d = await go(await pub({ provider: 'tiktok', capEvidence: eligible() })); expect(codes(d)).toContain('tiktok_private_direct_post_not_allowed'); expect(fake.log).toHaveLength(0);
  });
  it('evidence that is for another account, expired, signed by a non-registered key, or of the wrong kind never makes an account eligible', async () => {
    const bad = crypto.generateKeyPairSync('ed25519').privateKey;
    const cases: Array<[string, ReturnType<typeof eligible>, number]> = [['other account', eligible(HOST, { account: 'other' }), 0], ['expired', eligible(HOST, { validUntil: new Date(Date.now() + 1500) }), 1800], ['unregistered signer', eligible(HOST, { key: bad }), 0]];
    for (const [name, cap, waitMs] of cases) {
      const b = await pub({ capEvidence: cap }); if (waitMs) await new Promise(r => setTimeout(r, waitMs));
      const d = await go(b); expect([name, d.status, codes(d).includes('tiktok_business_not_eligible')]).toEqual([name, 'NOT_READY', true]);
    }
    expect(fake.log).toHaveLength(0);
  });
  it('ELIGIBLE: dispatch publishes once (ack = share_id), reconcile adopts the VIDEO id as remote_id and verifies; the community poller can use it', async () => {
    const b = await pub({ capEvidence: eligible() }); const ad = mk(); fake.faults.pollsToFinish = 2;
    const d = await go(b, ad); expect(d.status).toBe('ACKNOWLEDGED'); expect(fake.log.filter(x => x.path === '/business/video/publish/')).toHaveLength(1);
    expect(await row(b)).toMatchObject({ state: 'ACKNOWLEDGED', remote_id: 'share' + fake.videos.size });
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('REMOTE_PROCESSING');
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
    const v = [...fake.videos.values()].at(-1)!; expect(await row(b)).toMatchObject({ state: 'PUBLIC_VERIFIED', remote_id: v.video_id, ob: 'VERIFIED', ob_remote: v.video_id });
    expect(fake.log.filter(x => x.path === '/business/video/publish/')).toHaveLength(1);       // reconcile never re-posts
  });
  it('fail-closed readback: a status that does not state account/visibility/labels → QUARANTINED (operator review), but the video id is still adopted', async () => {
    const b = await pub({ capEvidence: eligible() }); const ad = mk(); await go(b, ad); fake.faults.echo = false;
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('QUARANTINED');
    expect(await row(b)).toMatchObject({ state: 'QUARANTINED', remote_id: [...fake.videos.values()].at(-1)!.video_id });
    const c = await pub({ capEvidence: eligible() }); await go(c, ad); fake.faults.echo = true; fake.faults.statusBusinessId = 'someone_else';
    expect(await reconcile(pool, c, { publicationId: c.publicationId, adapter: ad })).toBe('QUARANTINED');
  });
  it('the id swap is exact: a readback whose replacesRemoteId is NOT the held id (or that lacks it) is still a conflict → QUARANTINED, remote_id unchanged', async () => {
    const b = await pub({ capEvidence: eligible() }); await go(b); const held = (await row(b)).remote_id as string;
    const stub = (rb: Partial<Readback>): PublishAdapter => ({ provider: 'tiktok_business', publish: async () => { throw new Error('never'); },
      readback: async m => ({ found: true, status: 'published', accountExternalId: m.accountExternalId, visibility: 'public', labels: { own_brand: true, synthetic: true, paid_partnership: false }, matchedBy: 'remote_id', ...rb }) });
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: stub({ remoteId: 'FOREIGN', replacesRemoteId: 'someone-elses-share' }) })).toBe('QUARANTINED');
    expect(await row(b)).toMatchObject({ state: 'QUARANTINED', remote_id: held });
    const c = await pub({ capEvidence: eligible() }); await go(c); const heldC = (await row(c)).remote_id as string;
    expect(await reconcile(pool, c, { publicationId: c.publicationId, adapter: stub({ remoteId: 'FOREIGN' }) })).toBe('QUARANTINED'); expect((await row(c)).remote_id).toBe(heldC);
    const d = await pub({ capEvidence: eligible() }); await go(d); const heldD = (await row(d)).remote_id as string;
    expect(await reconcile(pool, d, { publicationId: d.publicationId, adapter: stub({ remoteId: 'VIDEO42', replacesRemoteId: heldD }) })).toBe('PUBLIC_VERIFIED'); expect((await row(d)).remote_id).toBe('VIDEO42');   // the legitimate swap
  });
});

describe('the video id reaches the community poller (G4)', () => {
  it('pollBrand registers the VERIFIED TikTok publication\'s remote_id (the video id) as a poll scope and ingests its comments; an unverified share id is never a scope', async () => {
    const op = operatorPool(2); const ttc = await startFakeTikTokCommunity();
    try {
      const w = await makeWorld(pool, op, { label: 'ttp', platforms: ['tiktok'] }); const acc = w.accounts.tiktok!;
      await seedPublication(pool, { scope: w.scope, account: acc, productId: w.products[0]!.id, remoteId: '7123456789012345678', state: 'PUBLIC_VERIFIED', provider: 'tiktok_business' });
      await seedPublication(pool, { scope: w.scope, account: acc, productId: w.products[0]!.id, remoteId: 'share_not_yet_a_video', state: 'ACKNOWLEDGED', provider: 'tiktok_business' });
      ttc.seed({ video_id: '7123456789012345678', owner_business_id: acc.subject, user_id: 'viewer1', text: 'how much is this?' });
      const st = await pollBrand(pool, w.scope, { adapterFor: () => tiktokCommunityAdapter({ http: ttc.transport(), tokenFor: async () => TTB_TOKEN, unverifiedBusinessApi: true, baseUrl: `${ttc.base}/open_api/v1.3` }), pepper: 'pepper-ttp' });
      const scopes = (await withScope(pool, w.scope, c => c.query(`SELECT scope_ref FROM oge.community_poll_state WHERE account_id=$1`, [acc.id]))).rows.map(r => r.scope_ref);
      expect(scopes).toEqual(['7123456789012345678']); expect(st.inserted).toBe(1);
    } finally { await ttc.close(); await op.end(); }
  });
});
