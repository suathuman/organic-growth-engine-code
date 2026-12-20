/**
 * TikTok Direct Post adapter: contract tests against a fake over real HTTP. Literals from docs/research/provider-contracts-2026-11-28.md §2,
 * asserted on what the FAKE received. The shared preflight hard-denies provider 'tiktok' (spec §11.3) so the real dispatch() path is asserted as
 * NOT_READY with zero provider traffic; the adapter itself is driven directly and through the REAL reconcile() with outbox state set as dispatch would.
 * Evidence level: contract-tested against fakes (nothing live).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { dispatch, reconcile, type PublishHooks } from '../../engines/publishing-engine/delivery.js';
import { sha256, type Manifest } from '../../engines/publishing-engine/manifest.js';
import { TikTokDirectPostAdapter, planChunks, toRemoteId, fromRemoteId } from '../../integrations/tiktok/direct-post.js';
import { TT_TOKEN, UPLOAD_HOST, startFakeTikTok, type FakeTikTok } from '../fixtures/fake-tiktok.js';
import { buildPublication, leaseFor, SIGNING_KEY } from '../fixtures/fake-instagram-publication.js';

const MIB = 1024 * 1024; let fake: FakeTikTok; let pool: Pool; let casRoot: string;
const BIG = crypto.randomBytes(12 * MIB), SMALL = crypto.randomBytes(3 * MIB);
const med = (b: Buffer) => ({ sha256: crypto.createHash('sha256').update(b).digest('hex'), bytes: b });
type Opts = Partial<ConstructorParameters<typeof TikTokDirectPostAdapter>[1]>;
const mk = (o: Opts = {}, timeoutMs = 3000) => new TikTokDirectPostAdapter(fake.transport(timeoutMs), { tokenFor: async () => TT_TOKEN, uploadHosts: [UPLOAD_HOST], videoDurationSec: () => 20, chunkBytes: 5 * MIB, sleep: async () => undefined, ...o });
const manifest = (p: Partial<Manifest> = {}, d: Partial<Manifest['disclosures']> = {}): Manifest => ({
  schema: 'oge.publication.v1', logicalEffectKey: 'a'.repeat(64), tenantId: crypto.randomUUID(), brandId: crypto.randomUUID(), marketId: 'US', platform: 'tiktok', provider: 'tiktok', operation: 'publish_short_video',
  capabilityId: crypto.randomUUID(), capabilityRevision: 1, accountId: crypto.randomUUID(), accountExternalId: 'tt_open_id_1234', assetSha256: 'b'.repeat(64), caption: `Jacket reveal ${crypto.randomUUID()} #fyp`, captionSha256: 'c'.repeat(64),
  productId: crypto.randomUUID(), productRevision: 1, qaEvidenceIds: [crypto.randomUUID()], rightsEvidenceIds: [crypto.randomUUID()], disclosures: { own_brand: true, paid_partnership: false, synthetic: true, ...d },
  visibility: 'private', dueAtUtc: '2026-11-28T00:00:00.000Z', timezone: 'America/New_York', permissionEpoch: 1, policyVersion: 1, revision: 1, ...p });
const handles: { h: string; logLen: number }[] = [];
const hooks: PublishHooks = { recordHandle: async h => { handles.push({ h, logLen: fake.log.length }); } };
const puts = () => fake.log.filter(l => l.method === 'PUT'); const api = (suffix: string) => fake.log.filter(l => l.path === suffix);
beforeAll(async () => { fake = await startFakeTikTok(); pool = appPool(6); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-adp-tt-')); });
afterAll(async () => { await fake.close(); await pool.end(); });
beforeEach(() => { fake.log.length = 0; handles.length = 0; fake.posts.clear(); fake.listed.length = 0; for (const k of Object.keys(fake.faults)) delete (fake.faults as Record<string, unknown>)[k]; Object.assign(fake.faults, { privacyOptions: ['SELF_ONLY'], maxDurationSec: 600, pollsToComplete: 2 }); });

describe('TikTok chunk rules (contract §2.4)', () => {
  it('planChunks: <5 MB single chunk; 5 MB+ floor(size/chunk) with the last absorbing the remainder; ≤1000; ≤4 GB', () => {
    expect(planChunks(3_000_000)).toMatchObject({ chunkSize: 3_000_000, totalChunks: 1, ranges: [[0, 2_999_999]] });
    expect(planChunks(5 * MIB)).toMatchObject({ chunkSize: 5 * MIB, totalChunks: 1 });
    expect(planChunks(12 * MIB, 5 * MIB)).toMatchObject({ chunkSize: 5 * MIB, totalChunks: 2, ranges: [[0, 5 * MIB - 1], [5 * MIB, 12 * MIB - 1]] });
    const p = planChunks(200_000_000, 64_000_000); expect(p).toMatchObject({ chunkSize: 64_000_000, totalChunks: 3 }); expect(p.ranges[2]).toEqual([128_000_000, 199_999_999]);
    expect(planChunks(4 * 1024 ** 3, 64_000_000).totalChunks).toBe(67);
    expect(planChunks(100_000_000, 1).chunkSize).toBe(5 * MIB);                      // preferred below the minimum is raised
    expect(() => planChunks(4 * 1024 ** 3 + 1)).toThrow(/4 GB/); expect(() => planChunks(0)).toThrow();
  });
  it('remote id mapping is reversible and outbox-safe', () => { expect(toRemoteId('v_pub_file~v2-1.7000001')).toBe('v_pub_file:v2-1.7000001'); expect(fromRemoteId('v_pub_file:v2-1.7000001')).toBe('v_pub_file~v2-1.7000001'); expect(toRemoteId('v_pub_file~v2-1.7000001')).toMatch(/^[A-Za-z0-9_.:-]{1,128}$/); });
});

describe('TikTok Direct Post — exact request shapes', () => {
  it('creator_info → init → recordHandle(publish_id) → sequential chunks; bodies/headers literal', async () => {
    const m = manifest(); const out = await mk().publish(m, med(BIG), 'k', hooks);
    const pid = [...fake.posts.keys()][0]!; expect(pid).toBe('v_pub_file~v2-1.7000001');
    expect(out).toEqual({ kind: 'accepted', remoteId: 'v_pub_file:v2-1.7000001' });
    expect(fake.log.map(l => `${l.method} ${l.host}${l.path}`)).toEqual(['POST open.tiktokapis.com/v2/post/publish/creator_info/query/', 'POST open.tiktokapis.com/v2/post/publish/video/init/',
      `PUT ${UPLOAD_HOST}/video/`, `PUT ${UPLOAD_HOST}/video/`]);
    expect(fake.log[0]!.headers).toMatchObject({ authorization: `Bearer ${TT_TOKEN}`, 'content-type': 'application/json; charset=UTF-8' });
    expect(JSON.parse(fake.log[1]!.body)).toEqual({
      post_info: { title: m.caption, privacy_level: 'SELF_ONLY', disable_duet: true, disable_stitch: true, disable_comment: true, brand_content_toggle: false, brand_organic_toggle: true, is_aigc: true },
      source_info: { source: 'FILE_UPLOAD', video_size: 12582912, chunk_size: 5242880, total_chunk_count: 2 } });
    expect(handles).toEqual([{ h: pid, logLen: 2 }]);                                                       // raw publish_id, before any byte
    expect(puts().map(p => p.headers['content-range'])).toEqual(['bytes 0-5242879/12582912', 'bytes 5242880-12582911/12582912']);
    expect(puts().map(p => p.headers['content-length'])).toEqual(['5242880', '7340032']);                  // last chunk absorbs the remainder
    for (const p of puts()) { expect(p.headers['content-type']).toBe('video/mp4'); expect(p.headers.authorization).toBeUndefined(); }   // pre-signed URL: no credentials
    expect(Buffer.concat(fake.posts.get(pid)!.chunks).equals(BIG)).toBe(true);
    for (const l of fake.log) expect(l.path + JSON.stringify(l.query) + l.body).not.toContain(TT_TOKEN);
  });
  it('a file under 5 MB goes as ONE chunk with chunk_size = video_size', async () => {
    await mk().publish(manifest(), med(SMALL), 'k', hooks);
    expect(JSON.parse(fake.log[1]!.body).source_info).toEqual({ source: 'FILE_UPLOAD', video_size: 3145728, chunk_size: 3145728, total_chunk_count: 1 });
    expect(puts().map(p => p.headers['content-range'])).toEqual(['bytes 0-3145727/3145728']);
  });
  it('interaction toggles: off by default, enabled only by option, and creator-disabled stays disabled; brand toggles explicit; is_aigc follows the manifest', async () => {
    fake.faults.commentDisabled = true;
    await mk({ allowComment: true, allowDuet: true, allowStitch: true }).publish(manifest({}, { synthetic: false, own_brand: false }), med(SMALL), 'k', hooks);
    expect(JSON.parse(fake.log[1]!.body).post_info).toMatchObject({ disable_comment: true, disable_duet: false, disable_stitch: false, brand_organic_toggle: false, is_aigc: false });
  });
  it('title over 2200 UTF-16 units → rejected before any request', async () => {
    expect(await mk().publish(manifest({ caption: 'x'.repeat(2201) }), med(SMALL), 'k', hooks)).toEqual({ kind: 'rejected', code: 'title_too_long' }); expect(fake.log).toHaveLength(0);
  });
});

describe('TikTok — unaudited client ⇒ SELF_ONLY only (contract §2.7)', () => {
  it('public manifest with audited:false is refused locally, zero requests', async () => {
    expect(await mk().publish(manifest({ visibility: 'public' }), med(SMALL), 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'unaudited_client_public_refused', retryable: false });
    expect(fake.log).toHaveLength(0);
  });
  it('unlisted has no TikTok equivalent → refused; branded content cannot be SELF_ONLY → refused', async () => {
    expect(await mk({ audited: true }).publish(manifest({ visibility: 'unlisted' }), med(SMALL), 'k', hooks)).toMatchObject({ code: 'visibility_unsupported' });
    expect(await mk().publish(manifest({}, { paid_partnership: true }), med(SMALL), 'k', hooks)).toMatchObject({ code: 'branded_content_cannot_be_private' }); expect(fake.log).toHaveLength(0);
  });
  it('audited:true + creator offers PUBLIC_TO_EVERYONE → sent with that privacy level and brand_content_toggle for paid partnerships', async () => {
    Object.assign(fake.faults, { audited: true, privacyOptions: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'] });
    expect((await mk({ audited: true }).publish(manifest({ visibility: 'public' }, { paid_partnership: true }), med(SMALL), 'k', hooks)).kind).toBe('accepted');
    expect(JSON.parse(fake.log[1]!.body).post_info).toMatchObject({ privacy_level: 'PUBLIC_TO_EVERYONE', brand_content_toggle: true });
  });
  it('audited:true but creator_info does not offer the level → not_sent, no init', async () => {
    expect(await mk({ audited: true }).publish(manifest({ visibility: 'public' }), med(SMALL), 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'privacy_option_unavailable:PUBLIC_TO_EVERYONE' });
    expect(api('/v2/post/publish/video/init/')).toHaveLength(0);
  });
  it('option says audited but the SERVER disagrees → 403 unaudited_client_can_only_post_to_private_accounts → not_sent non-retryable (no bytes)', async () => {
    Object.assign(fake.faults, { audited: false, privacyOptions: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'] });
    expect(await mk({ audited: true }).publish(manifest({ visibility: 'public' }), med(SMALL), 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'init:unaudited_client_can_only_post_to_private_accounts', retryable: false });
    expect(puts()).toHaveLength(0);
  });
});

describe('TikTok — creator_info gates', () => {
  it('duration: unknown → fail closed; above creator max → rejected', async () => {
    expect(await mk({ videoDurationSec: () => null }).publish(manifest(), med(SMALL), 'k', hooks)).toMatchObject({ code: 'duration_unknown' });
    fake.faults.maxDurationSec = 15; expect(await mk().publish(manifest(), med(SMALL), 'k', hooks)).toEqual({ kind: 'rejected', code: 'duration_exceeds_creator_max:15' });
    expect(api('/v2/post/publish/video/init/')).toHaveLength(0);
  });
  it.each([
    ['spam_risk_too_many_posts (HTTP 200 + code)', 200, 'spam_risk_too_many_posts', { kind: 'not_sent', retryable: true }],
    ['spam_risk_user_banned_from_posting', 200, 'spam_risk_user_banned_from_posting', { kind: 'rejected' }],
    ['reached_active_user_cap', 200, 'reached_active_user_cap', { kind: 'not_sent', retryable: true }],
    ['401 access_token_invalid', 401, 'access_token_invalid', { kind: 'not_sent', retryable: false }],
    ['401 scope_not_authorized', 401, 'scope_not_authorized', { kind: 'not_sent', retryable: false }],
    ['429 rate_limit_exceeded', 429, 'rate_limit_exceeded', { kind: 'not_sent', retryable: true }],
    ['500', 500, 'internal_error', { kind: 'not_sent', retryable: true }],
  ])('%s', async (_n, status, code, want) => {
    fake.faults.creatorInfoError = { status, code };
    expect(await mk().publish(manifest(), med(SMALL), 'k', hooks)).toMatchObject(want); expect(api('/v2/post/publish/video/init/')).toHaveLength(0);
  });
  it('429 honours Retry-After', async () => {
    fake.faults.rateLimitNext = 1; fake.faults.retryAfterS = 42;
    expect(await mk().publish(manifest(), med(SMALL), 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: true, retryAfterMs: 42_000 });
  });
  it('expired token → not_sent non-retryable', async () => { fake.faults.tokenExpired = true; expect(await mk().publish(manifest(), med(SMALL), 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: false }); });
});

describe('TikTok — init classification (contract §2.3 table)', () => {
  it.each([
    ['400 invalid_param', 400, 'invalid_param', { kind: 'rejected' }],
    ['403 spam_risk_too_many_posts', 403, 'spam_risk_too_many_posts', { kind: 'not_sent', retryable: true }],
    ['403 spam_risk_user_banned_from_posting', 403, 'spam_risk_user_banned_from_posting', { kind: 'rejected' }],
    ['403 reached_active_user_cap', 403, 'reached_active_user_cap', { kind: 'not_sent', retryable: true }],
    ['403 privacy_level_option_mismatch', 403, 'privacy_level_option_mismatch', { kind: 'rejected' }],
    ['403 url_ownership_unverified', 403, 'url_ownership_unverified', { kind: 'not_sent', retryable: false }],
    ['401 access_token_invalid', 401, 'access_token_invalid', { kind: 'not_sent', retryable: false }],
    ['429', 429, 'rate_limit_exceeded', { kind: 'not_sent', retryable: true }],
    ['503', 503, 'internal_error', { kind: 'not_sent', retryable: true }],
  ])('%s', async (_n, status, code, want) => {
    fake.faults.initError = { status, code, n: 1 };
    expect(await mk().publish(manifest(), med(SMALL), 'k', hooks)).toMatchObject(want); expect(handles).toHaveLength(0); expect(puts()).toHaveLength(0);
  });
  it('init accepted-then-timeout: not_sent flagged init_unconfirmed (no upload_url ⇒ nothing can publish); no handle, no PUT; the fake shows the dangling init', async () => {
    fake.faults.initTimeoutAfterEffect = true;
    expect(await mk({}, 300).publish(manifest(), med(SMALL), 'k', hooks)).toEqual({ kind: 'not_sent', code: 'init:network:init_unconfirmed', retryable: false });
    expect(fake.posts.size).toBe(1); expect(puts()).toHaveLength(0); expect(handles).toHaveLength(0);
  });
  it('upload_url on a foreign host is refused (SSRF); publish_id that the outbox cannot store is refused before any byte', async () => {
    fake.faults.evilUploadHost = true; expect(await mk().publish(manifest(), med(SMALL), 'k', hooks)).toMatchObject({ code: 'init:upload_url_not_allowed' }); expect(puts()).toHaveLength(0);
    fake.faults.evilUploadHost = false; fake.faults.publishIdStyle = 'colon'; handles.length = 0;
    expect(await mk().publish(manifest(), med(SMALL), 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'init:publish_id_unusable', retryable: false }); expect(handles).toHaveLength(0);
    fake.faults.publishIdStyle = 'plain'; const out = await mk().publish(manifest(), med(SMALL), 'k', hooks);
    expect(out).toMatchObject({ kind: 'accepted' }); expect((out as { remoteId: string }).remoteId).toMatch(/^v_pub_file_\d+$/);
  });
  it('recordHandle throws → publish rejects; no chunk was sent', async () => {
    const bad: PublishHooks = { recordHandle: async () => { throw new Error('lease lost'); } };
    await expect(mk().publish(manifest(), med(SMALL), 'k', bad)).rejects.toThrow('lease lost'); expect(puts()).toHaveLength(0); expect(fake.log).toHaveLength(2);
  });
});

describe('TikTok — chunk upload faults and the effect boundary', () => {
  it('5xx on an intermediate chunk → the same chunk is retried (bounded) → success; Content-Range unchanged', async () => {
    fake.faults.chunk5xx = 1; expect((await mk().publish(manifest(), med(BIG), 'k', hooks)).kind).toBe('accepted');
    expect(puts().map(p => p.headers['content-range'])).toEqual(['bytes 0-5242879/12582912', 'bytes 0-5242879/12582912', 'bytes 5242880-12582911/12582912']);
  });
  it('persistent 5xx → not_sent (retryable) after the bounded retries; the final chunk was never sent', async () => {
    fake.faults.chunk5xx = 100; expect(await mk({ maxChunkRetries: 1 }).publish(manifest(), med(BIG), 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'upload:interrupted', retryable: true });
    expect(puts()).toHaveLength(2); expect([...fake.posts.values()][0]!.complete).toBe(false);
  });
  it('upload_url expired (403) → not_sent retryable (fresh init next attempt)', async () => { fake.faults.uploadExpired = true; expect(await mk().publish(manifest(), med(SMALL), 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'upload:http_403', retryable: true }); });
  it.each(['timeout_after_effect', 'http503_after_effect'] as const)('final chunk %s: all bytes arrived → ONE status fetch proves uploaded_bytes = total → accepted; final chunk not re-sent', async mode => {
    fake.faults.finalMode = mode; const out = await mk({}, 400).publish(manifest(), med(BIG), 'k', hooks);
    expect(out).toEqual({ kind: 'accepted', remoteId: toRemoteId([...fake.posts.keys()][0]!) });
    expect(puts().filter(p => p.headers['content-range']!.startsWith('bytes 5242880-'))).toHaveLength(1); expect(api('/v2/post/publish/status/fetch/')).toHaveLength(1);
    expect(JSON.parse(api('/v2/post/publish/status/fetch/')[0]!.body)).toEqual({ publish_id: [...fake.posts.keys()][0] });
  });
  it('final chunk hangs, status shows fewer bytes, the ORIGINAL then lands, the re-send is refused (416) → NOT a not_sent: status proves all bytes → accepted; ONE post', async () => {
    fake.faults.finalLandsAfterStatus = true; const out = await mk({}, 300).publish(manifest(), med(BIG), 'k', hooks);
    expect(out.kind).toBe('accepted'); expect(fake.posts.size).toBe(1); expect([...fake.posts.values()][0]!.complete).toBe(true);
    expect(puts().filter(p => p.headers['content-range']!.startsWith('bytes 5242880-'))).toHaveLength(2);
    expect(Buffer.concat([...fake.posts.values()][0]!.chunks).equals(BIG)).toBe(true);
  });
  it('accept-then-timeout is resolved by the uploaded_bytes === total branch (the fake reports PROCESSING_UPLOAD with full bytes, not a download state)', async () => {
    fake.faults.finalMode = 'timeout_after_effect'; await mk({}, 300).publish(manifest(), med(BIG), 'k', hooks);
    expect(fake.log.at(-1)!.path).toBe('/v2/post/publish/status/fetch/'); expect([...fake.posts.values()][0]!.got).toBe(BIG.length);
  });
  it('final chunk lost BEFORE landing (status shows fewer bytes) → re-sent once → accepted', async () => {
    fake.faults.finalBeforeOnce = true; const out = await mk({}, 400).publish(manifest(), med(BIG), 'k', hooks);
    expect(out.kind).toBe('accepted'); expect(puts().filter(p => p.headers['content-range']!.startsWith('bytes 5242880-'))).toHaveLength(2);
    expect(Buffer.concat([...fake.posts.values()][0]!.chunks).equals(BIG)).toBe(true);
  });
  it('final chunk outcome unknowable (status fetch down, or chunk never lands within retries) → THROWS', async () => {
    Object.assign(fake.faults, { finalMode: 'timeout_after_effect', statusError: { status: 500, code: 'internal_error' } });
    await expect(mk({}, 300).publish(manifest(), med(BIG), 'k', hooks)).rejects.toThrow(/ambiguous/);
    Object.assign(fake.faults, { finalMode: 'timeout_before_effect', statusError: undefined }); fake.posts.clear();
    await expect(mk({ maxChunkRetries: 1 }, 300).publish(manifest(), med(BIG), 'k', hooks)).rejects.toThrow(/ambiguous/);
  });
  it('status FAILED after an ambiguous final chunk: internal → retryable not_sent; media check failure → rejected', async () => {
    Object.assign(fake.faults, { finalMode: 'timeout_after_effect', failReason: 'internal' }); fake.posts.clear();
    // the post is `complete` ⇒ the fake reports FAILED(internal)
    expect(await mk({}, 300).publish(manifest(), med(BIG), 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: true });
    fake.faults.failReason = 'file_format_check_failed'; expect(await mk({}, 300).publish(manifest(), med(BIG), 'k', hooks)).toEqual({ kind: 'rejected', code: 'status:file_format_check_failed' });
  });
});

describe('TikTok — status polling and readback', () => {
  const posted = async (o: Opts = {}, mp: Partial<Manifest> = {}, fm: Partial<Manifest['disclosures']> = {}) => { const a = mk(o); const m = manifest(mp, fm); const out = await a.publish(m, med(SMALL), 'k', hooks); return { a, m, rid: (out as { remoteId: string }).remoteId }; };
  it('waitForStatus polls until PUBLISH_COMPLETE; bounded when it never completes', async () => {
    const { a, m, rid } = await posted(); fake.log.length = 0;
    expect((await a.waitForStatus(m, rid, { intervalMs: 1 }))?.status).toBe('PUBLISH_COMPLETE'); expect(fake.log.length).toBe(2);
    fake.faults.pollsToComplete = 10_000; fake.log.length = 0; expect((await a.waitForStatus(m, rid, { intervalMs: 10, maxMs: 40 }))?.status).toBe('PROCESSING_UPLOAD'); expect(fake.log.length).toBeLessThanOrEqual(6);
  });
  it('readback mapping + honesty: status/fetch names no account and no privacy ⇒ both left undefined (reconcile will not verify a private post)', async () => {
    const { a, m, rid } = await posted(); fake.log.length = 0;
    const p1 = await a.readback(m, rid, handles[0]!.h); expect(p1).toMatchObject({ found: true, matchedBy: 'remote_id', remoteId: rid, status: 'processing' });
    const p2 = await a.readback(m, rid); expect(p2).toMatchObject({ status: 'published' }); expect(p2.accountExternalId).toBeUndefined(); expect(p2.visibility).toBeUndefined(); expect(p2.labels!.synthetic).toBeNull();
    expect(JSON.parse(fake.log[0]!.body)).toEqual({ publish_id: fromRemoteId(rid) }); expect(fake.log[0]!.headers.authorization).toBe(`Bearer ${TT_TOKEN}`);
    expect(await a.readback(m, null, handles[0]!.h)).toMatchObject({ found: true, matchedBy: 'handle', remoteId: handles[0]!.h });
  });
  it('FAILED / unknown id / foreign publish id', async () => {
    const { a, m, rid } = await posted(); fake.faults.failReason = 'duration_check_failed'; expect((await a.readback(m, rid)).status).toBe('failed');
    expect(await a.readback(m, toRemoteId('v_pub_file~v2-1.999'))).toEqual({ found: false });
    fake.faults.statusError = { status: 400, code: 'token_not_authorized_for_specified_publish_id' }; expect(await a.readback(m, rid)).toMatchObject({ found: true, accountExternalId: 'foreign_publish_id' });
    fake.faults.statusError = { status: 500, code: 'internal_error' }; await expect(a.readback(m, rid)).rejects.toThrow(/status\/fetch/);
  });
  it('displayVerify (public posts only): the post appears in the creator\'s own video list ⇒ account + public visibility + is_aigc observed', async () => {
    Object.assign(fake.faults, { audited: true, privacyOptions: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'], pollsToComplete: 1 });
    const { a, m, rid } = await posted({ audited: true, displayVerify: true }, { visibility: 'public' }); fake.log.length = 0;
    const rb = await a.readback(m, rid);
    expect(rb).toMatchObject({ found: true, status: 'published', accountExternalId: 'tt_open_id_1234', visibility: 'public', labels: { own_brand: true, synthetic: true, paid_partnership: null } });
    expect(fake.log[1]).toMatchObject({ method: 'POST', path: '/v2/video/list/', query: { fields: 'id,create_time,share_url,video_description,duration,title,is_aigc' } }); expect(JSON.parse(fake.log[1]!.body)).toEqual({ max_count: 20 });
  });
});

describe('TikTok through the real dispatch() / reconcile()', () => {
  const pub = (o: Partial<Parameters<typeof buildPublication>[2]> = {}) => buildPublication(pool, casRoot, { platform: 'tiktok', provider: 'tiktok', subject: 'tt_open_id_1234', visibility: 'private', bytes: crypto.randomBytes(4096), ...o });
  it('dispatch is gated by the shared preflight (tiktok_private_direct_post_not_allowed): NOT_READY, the adapter and the provider see nothing', async () => {
    const b = await pub(); const ad = mk(); const d = await dispatch(pool, b, await leaseFor(pool, b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: SIGNING_KEY, adapter: ad, casRoot });
    expect(d.status).toBe('NOT_READY'); expect((d as { preflight: { findings: { code: string }[] } }).preflight.findings.map(f => f.code)).toContain('tiktok_private_direct_post_not_allowed'); expect(fake.log).toHaveLength(0);
  });
  /** Put the publication into the state dispatch() leaves after an ACK (the gate itself cannot be passed for tiktok). */
  const ack = async (b: Awaited<ReturnType<typeof pub>>, handle: string, remoteId: string) => withScope(pool, b, async c => {
    await c.query(`INSERT INTO oge.outbox(tenant_id, brand_id, logical_effect_key, provider, operation, payload, payload_sha256, state, remote_handle, remote_id) VALUES ($1,$2,$3,'tiktok','publish_short_video','{}',$4,'ACKNOWLEDGED',$5,$6)`, [b.tenantId, b.brandId, b.manifest.logicalEffectKey, sha256('{}'), handle, remoteId]);
    await c.query(`UPDATE oge.publications SET state='ACKNOWLEDGED', remote_id=$2 WHERE id=$1`, [b.publicationId, remoteId]);
  });
  it('private (unaudited) post: publish() works, but reconcile() cannot prove account/visibility → QUARANTINED (never silently verified)', async () => {
    const b = await pub(); const ad = mk({ videoDurationSec: () => 12 }); fake.faults.pollsToComplete = 1;
    const out = await ad.publish(b.manifest, med(Buffer.alloc(4096, 1)), b.manifest.logicalEffectKey, hooks) as { remoteId: string };
    await ack(b, handles[0]!.h, out.remoteId);
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('QUARANTINED');
  });
  it('audited public post with Display-API verification: reconcile → PUBLIC_VERIFIED (account, public, is_aigc observed)', async () => {
    Object.assign(fake.faults, { audited: true, privacyOptions: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'], pollsToComplete: 1 });
    const b = await pub({ visibility: 'public' }); const ad = mk({ audited: true, displayVerify: true });
    const out = await ad.publish(b.manifest, med(Buffer.alloc(4096, 2)), b.manifest.logicalEffectKey, hooks) as { remoteId: string };
    await ack(b, handles[0]!.h, out.remoteId);
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
  });
});
