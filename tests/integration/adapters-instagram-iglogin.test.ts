/**
 * Instagram Reels adapter — INSTAGRAM LOGIN variant (graph.instagram.com, no Facebook Page) — contract tests against a fake over real HTTP
 * (+ real PG only in the last describe: dispatch/reconcile). Expected values are LITERALS from docs/research/provider-contracts-iglogin-2026-12-02.md
 * and asserted on what the FAKE received, not on adapter constants. Evidence level: contract-tested against fakes (nothing here is live).
 * Pure cases (everything before 'through the REAL dispatch()') need no database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { dispatch, reconcile, type PublishHooks } from '../../engines/publishing-engine/delivery.js';
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import { InstagramLoginReelsAdapter } from '../../integrations/instagram/reels-iglogin.js';
import { IGL_TOKEN, startFakeInstagramLogin, type FakeInstagramLogin } from '../fixtures/fake-instagram-login.js';
import { buildPublication, leaseFor, SIGNING_KEY } from '../fixtures/fake-instagram-publication.js';

const IG = '17841400000000';
const HOST = 'media.example.test';
const VIDEO = crypto.randomBytes(2048);
const media = { sha256: crypto.createHash('sha256').update(VIDEO).digest('hex'), bytes: VIDEO };
const URL_OF = (sha: string) => `https://${HOST}/${sha}.mp4`;
let fake: FakeInstagramLogin;
const clock = { t: Date.now() };
type Opts = Partial<ConstructorParameters<typeof InstagramLoginReelsAdapter>[1]>;
const mk = (o: Opts = {}, timeoutMs = 1500) => new InstagramLoginReelsAdapter(fake.transport(timeoutMs), {
  unverifiedInstagramLogin: true, tokenFor: async () => IGL_TOKEN, pollIntervalMs: 5, pollMaxMs: 5_000, verifiedHosts: [HOST],
  mediaUrlFor: async (_m, sha) => URL_OF(sha), fetchMedia: async url => { const b = fake.hosted.get(url); if (!b) throw new Error('404'); return b; }, ...o });
const mkVirtual = (o: Opts = {}) => { clock.t = Date.now(); return mk({ pollIntervalMs: 60_000, pollMaxMs: 300_000, now: () => clock.t, sleep: async ms => { clock.t += ms; }, ...o }); };
const manifest = (p: Partial<Manifest> = {}, d: Partial<Manifest['disclosures']> = {}): Manifest => ({
  schema: 'oge.publication.v1', logicalEffectKey: 'a'.repeat(64), tenantId: crypto.randomUUID(), brandId: crypto.randomUUID(), marketId: 'US', platform: 'instagram', provider: 'instagram_login', operation: 'publish_short_video',
  capabilityId: crypto.randomUUID(), capabilityRevision: 1, accountId: crypto.randomUUID(), accountExternalId: `ig-${IG}`, assetSha256: media.sha256, caption: `Caption ${crypto.randomUUID()} #jacket`, captionSha256: 'c'.repeat(64),
  productId: crypto.randomUUID(), productRevision: 1, qaEvidenceIds: [crypto.randomUUID()], rightsEvidenceIds: [crypto.randomUUID()], disclosures: { own_brand: true, paid_partnership: false, synthetic: true, ...d },
  visibility: 'public', dueAtUtc: '2026-12-02T00:00:00.000Z', timezone: 'America/New_York', permissionEpoch: 1, policyVersion: 1, revision: 1, ...p });
const handles: { h: string; logLen: number }[] = [];
const hooks: PublishHooks = { recordHandle: async h => { handles.push({ h, logLen: fake.log.length }); } };
const publishes = () => fake.log.filter(l => l.method === 'POST' && l.path.endsWith('/media_publish'));
const E = (status: number, code: number, sub?: number, extra: Record<string, unknown> = {}) => ({ status, error: { code, ...(sub && { error_subcode: sub }), ...extra } });

beforeAll(async () => { fake = await startFakeInstagramLogin(IG); });
afterAll(async () => { await fake.close(); });
beforeEach(() => {
  fake.log.length = 0; handles.length = 0; fake.containers.clear(); fake.medias.clear(); fake.hosted.clear(); fake.hostFetches.length = 0;
  for (const k of Object.keys(fake.faults)) delete (fake.faults as Record<string, unknown>)[k];
  Object.assign(fake.faults, { pollsToFinish: 2, aiLabelEcho: true }); fake.hosted.set(URL_OF(media.sha256), VIDEO);
});

describe('Instagram Login Reels — opt-in and routing guards', () => {
  it('constructor refuses without the explicit UNVERIFIED opt-in', () => {
    expect(() => new InstagramLoginReelsAdapter(fake.transport(), { unverifiedInstagramLogin: false, tokenFor: async () => 'x', mediaUrlFor: async () => null, verifiedHosts: [], fetchMedia: async () => Buffer.alloc(0) })).toThrow(/UNVERIFIED/);
  });
  it('provider is its own route; a manifest for provider meta (Facebook Login) or another platform is refused before any request', async () => {
    expect(mk().provider).toBe('instagram_login');
    expect(await mk().publish(manifest({ provider: 'meta' }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'not_an_instagram_login_manifest', retryable: false });
    expect(await mk().publish(manifest({ platform: 'facebook' }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'not_an_instagram_login_manifest' });
    expect(fake.log).toHaveLength(0);
  });
  it('refuses what it cannot do honestly (private, paid partnership = Facebook-Login only, caption limits) before any request', async () => {
    expect(await mk().publish(manifest({ visibility: 'private' }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'visibility_unsupported' });
    expect(await mk().publish(manifest({}, { paid_partnership: true }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'paid_partnership_unsupported' });
    expect(await mk().publish(manifest({ caption: 'x'.repeat(2201) }), media, 'k', hooks)).toEqual({ kind: 'rejected', code: 'caption_limits' });
    expect(await mk().publish(manifest({ caption: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ') }), media, 'k', hooks)).toEqual({ kind: 'rejected', code: 'caption_limits' });
    expect(fake.log).toHaveLength(0);
  });
  it('AI label option off + synthetic manifest → fail closed, nothing sent', async () => {
    expect(await mk({ aiLabel: false }).publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'ai_label_disabled_by_option', retryable: false });
    expect(fake.log).toHaveLength(0);
  });
});

describe('Instagram Login Reels — exact request shapes (contract §3)', () => {
  it('quota → (hosted-file probe) → container(video_url) → recordHandle → poll → media_publish; only graph.instagram.com; Bearer; JSON', async () => {
    const m = manifest(); fake.faults.pollsToFinish = 3;
    const out = await mk().publish(m, media, m.logicalEffectKey, hooks);
    const [mediaId] = [...fake.medias.keys()]; const container = [...fake.containers.keys()][0]!;
    expect(out).toEqual({ kind: 'accepted', remoteId: mediaId });
    const L = fake.log;
    expect(L.map(l => `${l.method} ${l.host}${l.path}`)).toEqual([
      `GET graph.instagram.com/v27.0/${IG}/content_publishing_limit`, `POST graph.instagram.com/v27.0/${IG}/media`,
      `GET graph.instagram.com/v27.0/${container}`, `GET graph.instagram.com/v27.0/${container}`, `GET graph.instagram.com/v27.0/${container}`, `POST graph.instagram.com/v27.0/${IG}/media_publish`]);
    expect(L[0]!.query.fields).toBe('quota_usage,config'); expect(Number(L[0]!.query.since)).toBeGreaterThan(Date.now() / 1000 - 86_400 - 5);
    expect(L[1]!.headers['content-type']).toContain('application/json');
    expect(JSON.parse(L[1]!.body)).toEqual({ media_type: 'REELS', video_url: URL_OF(media.sha256), caption: m.caption, is_ai_generated: true });   // no upload_type, no rupload
    expect(L[2]!.query.fields).toBe('status_code,status');
    expect(JSON.parse(L[5]!.body)).toEqual({ creation_id: container }); expect(L[5]!.query).toEqual({});
    expect(fake.containers.get(container)!.fetched!.equals(VIDEO)).toBe(true);       // Meta fetched exactly the verified bytes
    expect(handles).toEqual([{ h: container, logLen: 2 }]);                           // handle durable after container creation, BEFORE poll/publish
    for (const l of L) { expect(l.headers.authorization).toBe(`Bearer ${IGL_TOKEN}`); expect(l.path + JSON.stringify(l.query) + l.body).not.toContain(IGL_TOKEN); }
  });
  it('is_ai_generated only when synthetic; share_to_feed only when configured', async () => {
    const m = manifest({}, { synthetic: false });
    expect((await mk({ shareToFeed: false }).publish(m, media, 'k', hooks)).kind).toBe('accepted');
    expect(JSON.parse(fake.log.find(l => l.path.endsWith(`/${IG}/media`))!.body)).toEqual({ media_type: 'REELS', video_url: URL_OF(media.sha256), caption: m.caption, share_to_feed: false });
  });
});

describe('Instagram Login Reels — the container must point to OUR verified bytes', () => {
  it('URL not on a verified host / not https / credentials in URL → not_sent, zero requests', async () => {
    for (const u of ['https://evil.example.test/a.mp4', 'http://media.example.test/a.mp4', 'https://user:pw@media.example.test/a.mp4', null]) {
      expect(await mk({ mediaUrlFor: async () => u }).publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'media_url_not_on_verified_host', retryable: false });
    }
    expect(fake.log).toHaveLength(0);
  });
  it('hosted file differs from the manifest asset → not_sent non-retryable; no container is created', async () => {
    fake.hosted.set(URL_OF(media.sha256), crypto.randomBytes(2048));
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'media_url_content_mismatch', retryable: false });
    expect(fake.containers.size).toBe(0); expect(handles).toHaveLength(0);
  });
  it('hosted file unreachable → not_sent retryable; no container', async () => {
    fake.hosted.clear();
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'media_url_unreachable', retryable: true });
    expect(fake.containers.size).toBe(0);
  });
  it('bytes that do not hash to the manifest asset (caller bug) → not_sent, zero requests', async () => {
    expect(await mk().publish(manifest(), { sha256: media.sha256, bytes: crypto.randomBytes(2048) }, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'media_hash_mismatch' });
    expect(fake.log).toHaveLength(0);
  });
  it('Meta cannot fetch the URL (file disappears after our probe) → container ERROR → not_sent non-retryable; no publish', async () => {
    const ad = mk({ fetchMedia: async () => VIDEO }); fake.hosted.clear();   // probe passes, Meta's fetch finds nothing
    expect(await ad.publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'container_error', retryable: false });
    expect(publishes()).toHaveLength(0);
  });
});

describe('Instagram Login Reels — runtime quota (never hard-coded)', () => {
  it.each([[50, 50, 'blocked'], [100, 100, 'blocked'], [60, 100, 'allowed'], [49, 50, 'allowed']])('usage %i of total %i → %s', async (used, total, verdict) => {
    Object.assign(fake.faults, { quotaUsage: used, quotaTotal: total });
    const out = await mk().publish(manifest(), media, 'k', hooks);
    if (verdict === 'blocked') { expect(out).toMatchObject({ kind: 'not_sent', code: 'quota_exhausted', retryable: true }); expect(fake.log).toHaveLength(1); } else expect(out.kind).toBe('accepted');
  });
  it('unreadable quota → fail closed, no container', async () => {
    fake.faults.errorNext = { n: 1, status: 400, error: { code: 1, error_subcode: 2207001 } };
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: true });
    expect(fake.log.map(l => l.path.split('/').pop())).toEqual(['content_publishing_limit']);
  });
});

describe('Instagram Login Reels — outcome classification (§1.5 subcode first)', () => {
  it.each([
    ['2207042 daily limit', E(400, 9, 2207042), { kind: 'not_sent', retryable: true }],
    ['2207051 activity restricted', E(400, 4, 2207051), { kind: 'rejected' }],
    ['2207050 account restricted', E(400, 25, 2207050), { kind: 'rejected' }],
    ['2207040 >20 @ tags', E(400, 100, 2207040), { kind: 'rejected' }],
    ['2207001 IG server error', E(400, -1, 2207001), { kind: 'not_sent', retryable: true }],
    ['2207052 media could not be fetched = OUR hosting, not a content refusal', E(400, 9004, 2207052), { kind: 'not_sent', code: 'container:media_fetch:2207052', retryable: true }],
    ['2207003 download timed out', E(400, -2, 2207003), { kind: 'not_sent', code: 'container:media_fetch:2207003', retryable: true }],
    ['190 invalid token', E(400, 190), { kind: 'not_sent', retryable: false }],
    ['80002 BUC limit', E(400, 80002), { kind: 'not_sent', retryable: true }],
  ])('create: %s', async (_n, e, want) => {
    fake.faults.routeError = { 'POST media': e };
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject(want);
    expect(handles).toHaveLength(0); expect(publishes()).toHaveLength(0);
  });
  it('429-style throttling honours estimated_time_to_regain_access', async () => {
    fake.faults.errorNext = { n: 2, status: 400, error: { code: 80002 }, headers: { 'x-business-use-case-usage': JSON.stringify({ [IG]: [{ call_count: 100, total_cputime: 5, total_time: 5, type: 'instagram', estimated_time_to_regain_access: 5 }] }) } };
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: true, retryAfterMs: 300_000 });
  });
  it('token expiry (190) → not_sent non-retryable, nothing created', async () => {
    fake.faults.tokenExpired = true;
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: false }); expect(fake.containers.size).toBe(0);
  });
  it('container ERROR → not_sent non-retryable (status subcode meaning UNVERIFIED → human); no publish', async () => {
    fake.faults.containerError = true;
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'container_error', retryable: false }); expect(publishes()).toHaveLength(0);
  });
  it('container never FINISHES within the bounded wait → not_sent retryable; bounded polls; no publish', async () => {
    fake.faults.pollsToFinish = 10_000;
    expect(await mkVirtual().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'container_processing_timeout', retryable: true });
    const polls = fake.log.filter(l => l.method === 'GET' && /\/179\d+$/.test(l.path)).length; expect(polls).toBeGreaterThanOrEqual(4); expect(polls).toBeLessThanOrEqual(6); expect(publishes()).toHaveLength(0);
  });
  it.each([
    ['2207042 daily limit', E(400, 9, 2207042), { kind: 'not_sent', retryable: true }],
    ['2207027 not ready', E(400, 9007, 2207027), { kind: 'not_sent', retryable: true }],
    ['2207008 container gone', E(400, 24, 2207008), { kind: 'not_sent', retryable: true }],
    ['2207026 unsupported format', E(400, 352, 2207026), { kind: 'rejected' }],
    ['2207051 restricted', E(400, 4, 2207051), { kind: 'rejected' }],
    ['190 token', E(400, 190), { kind: 'not_sent', retryable: false }],
    ['200 permission', E(403, 200), { kind: 'not_sent', retryable: false }],
  ])('publish: %s', async (_n, e, want) => {
    fake.faults.routeError = { 'POST media_publish': e };
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject(want); expect(publishes()).toHaveLength(1); expect(fake.medias.size).toBe(0);
  });
  it('publish: transient error / 5xx with no effect → THROWS (ambiguous), never retried inside the adapter', async () => {
    fake.faults.routeError = { 'POST media_publish': E(500, 2, undefined, { is_transient: true }) };
    await expect(mk().publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/); expect(publishes()).toHaveLength(1); expect(fake.medias.size).toBe(0);
  });
});

describe('Instagram Login Reels — accept-then-timeout: caption is NOT readable on this host → fail closed by default', () => {
  it.each(['timeout_after_effect', 'http500_after_effect'] as const)('%s: default → THROWS (UNKNOWN_REMOTE), one remote media, one publish request, list never read', async mode => {
    fake.faults.publishMode = mode; fake.faults.captionInList = true;
    await expect(mk({}, 300).publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/);
    expect(fake.medias.size).toBe(1); expect(publishes()).toHaveLength(1);
    expect(fake.log.some(l => l.path.endsWith(`/${IG}/media`) && l.method === 'GET')).toBe(false);
  });
  it('captionResolutionUnverified ON + caption returned + exactly one match → accepted with that media id', async () => {
    Object.assign(fake.faults, { publishMode: 'timeout_after_effect', captionInList: true });
    const out = await mk({ captionResolutionUnverified: true }, 300).publish(manifest(), media, 'k', hooks);
    expect(out).toEqual({ kind: 'accepted', remoteId: [...fake.medias.keys()][0] }); expect(publishes()).toHaveLength(1);
  });
  it('captionResolutionUnverified ON but the API does not return captions → still ambiguous (no timestamp-only fallback)', async () => {
    fake.faults.publishMode = 'timeout_after_effect';
    await expect(mk({ captionResolutionUnverified: true }, 300).publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/);
  });
  it('captionResolutionUnverified ON, two same-caption media since the attempt → not adopted', async () => {
    Object.assign(fake.faults, { publishMode: 'timeout_after_effect', captionInList: true }); const m = manifest();
    fake.medias.set('17999999999999', { id: '17999999999999', caption: m.caption, timestamp: new Date().toISOString().replace('Z', '+0000'), ai: null, ig: IG });
    await expect(mk({ captionResolutionUnverified: true }, 300).publish(m, media, 'k', hooks)).rejects.toThrow(/ambiguous/);
  });
  it('ambiguous where the effect never happened → throws; zero media; container stays FINISHED', async () => {
    fake.faults.publishMode = 'timeout_before_effect';
    await expect(mk({ captionResolutionUnverified: true }, 300).publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/);
    expect(fake.medias.size).toBe(0); expect([...fake.containers.values()][0]!.status).toBe('FINISHED');
  });
});

describe('Instagram Login Reels — media_publish partial success (config_issue)', () => {
  it('id + config_issue CAPTION_NOT_ATTACHED → still accepted (never retried/thrown); readback marks it failed → reconcile quarantines', async () => {
    fake.faults.configIssue = 'CAPTION_NOT_ATTACHED'; const m = manifest(); const ad = mk();
    const out = await ad.publish(m, media, 'k', hooks); expect(out.kind).toBe('accepted'); expect(publishes()).toHaveLength(1);
    expect(await ad.readback(m, (out as { remoteId: string }).remoteId)).toMatchObject({ found: true, status: 'failed' });
  });
});

describe('Instagram Login Reels — fencing: a lost lease stops the flow at the handle', () => {
  it('recordHandle throws → publish rejects; fake saw only quota read + container create', async () => {
    const bad: PublishHooks = { recordHandle: async () => { throw new Error('lease lost'); } };
    await expect(mk().publish(manifest(), media, 'k', bad)).rejects.toThrow('lease lost');
    expect(fake.log.map(l => l.path.split('/').pop())).toEqual(['content_publishing_limit', 'media']); expect(publishes()).toHaveLength(0);
  });
});

describe('Instagram Login Reels — readback with account proof', () => {
  const published = async (m: Manifest = manifest()) => { const out = await mk().publish(m, media, 'k', hooks); return { m, id: (out as { remoteId: string }).remoteId }; };
  it('published media: documented fields only (no caption / media_product_type), owner + membership, AI label from is_ai_generated', async () => {
    const { m, id } = await published(); fake.log.length = 0;
    expect(await mk().readback(m, id, handles[0]!.h)).toMatchObject({ found: true, matchedBy: 'remote_id', remoteId: id, status: 'published', visibility: 'public', accountExternalId: `ig-${IG}`, labels: { own_brand: true, synthetic: true, paid_partnership: null } });
    expect(fake.log[0]!.query.fields).toBe('id,media_type,permalink,timestamp,owner,username,is_ai_generated');
    expect(fake.log[1]!.path).toBe(`/v27.0/${IG}/media`); expect(fake.log[1]!.query.fields).toBe('id');
  });
  it('wrong owner or not listed → accountExternalId is NOT the manifest account (reconcile would quarantine)', async () => {
    const { m, id } = await published();
    fake.faults.ownerMismatch = true; expect((await mk().readback(m, id)).accountExternalId).toBe('not_listed_on_account');
    fake.faults.ownerMismatch = false; fake.faults.omitFromList = true; expect((await mk().readback(m, id)).accountExternalId).toBe('not_listed_on_account');
  });
  it('owner not returned: membership alone decides (listed → ours; not listed → not ours)', async () => {
    const { m, id } = await published(); fake.faults.ownerOmitted = true; fake.faults.omitFromList = true;
    expect((await mk().readback(m, id)).accountExternalId).toBe('not_listed_on_account');
  });
  it('list paging: only graph.instagram.com links are followed, and an echoed access_token is stripped from the followed URL', async () => {
    const { m, id } = await published();
    fake.faults.pagingNext = 'https://evil.example.test/v27.0/x/media?fields=id'; fake.log.length = 0;
    expect((await mk().readback(m, id)).accountExternalId).toBe('not_listed_on_account'); expect(fake.log.some(l => l.host !== 'graph.instagram.com')).toBe(false);
    fake.faults.pagingNext = `https://graph.instagram.com/v27.0/${IG}/media?fields=id&page2=1&access_token=LEAKED-IN-NEXT`; fake.log.length = 0;
    expect((await mk().readback(m, id)).accountExternalId).toBe(`ig-${IG}`);
    const follow = fake.log.find(l => l.query.page2 === '1')!; expect(follow.query.access_token).toBeUndefined(); expect(follow.headers.authorization).toBe(`Bearer ${IGL_TOKEN}`);
  });
  it('AI label not echoed → labels.synthetic null (never assumed true)', async () => {
    const { m, id } = await published(); fake.faults.aiLabelEcho = false; expect((await mk().readback(m, id)).labels!.synthetic).toBeNull();
  });
  it('unknown media id → found:false on 404; handle-only: FINISHED → unpublished, IN_PROGRESS → processing, PUBLISHED → found:false, EXPIRED/ERROR → provider-proven absence', async () => {
    const m = manifest();
    fake.faults.errorNext = { n: 1, status: 404, error: { code: 803 } }; expect(await mk().readback(m, '17000000000001')).toEqual({ found: false });
    const container = '17555555555555';
    fake.containers.set(container, { id: container, caption: '', params: {}, polls: 0, status: 'FINISHED', fetched: null, mediaId: null });
    expect(await mk().readback(m, null, container)).toMatchObject({ found: true, matchedBy: 'handle', status: 'unpublished', remoteId: container });
    fake.containers.get(container)!.status = 'PUBLISHED'; expect(await mk().readback(m, null, container)).toEqual({ found: false });
    for (const st of ['EXPIRED', 'ERROR'] as const) { fake.containers.get(container)!.status = st; expect(await mk().readback(m, null, container)).toEqual({ found: false, absence: { basis: `igl_container_${st}` } }); }
  });
});

describe('Instagram Login Reels through the REAL dispatch() / reconcile() (needs PG)', () => {
  let pool: Pool; let casRoot: string;
  beforeAll(() => { pool = appPool(6); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-adp-igl-')); });
  afterAll(async () => { await pool.end(); });
  const pub = (over: Record<string, unknown> = {}) => buildPublication(pool, casRoot, { platform: 'instagram', provider: 'instagram_login', subject: `ig-${IG}`, bytes: VIDEO, ...over });
  const run = async (b: Awaited<ReturnType<typeof pub>>, ad: InstagramLoginReelsAdapter) => dispatch(pool, b, await leaseFor(pool, b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: SIGNING_KEY, adapter: ad, casRoot });
  it('happy path: ACKNOWLEDGED → handle durable before the effect → reconcile PUBLIC_VERIFIED (AI label observed true)', async () => {
    const b = await pub(); const ad = mk(); const d = await run(b, ad);
    expect(d).toEqual({ status: 'ACKNOWLEDGED', remoteId: [...fake.medias.keys()][0] });
    const row = (await withScope(pool, b, c => c.query(`SELECT remote_handle, remote_id FROM oge.outbox WHERE logical_effect_key=$1`, [b.manifest.logicalEffectKey]))).rows[0];
    expect(row.remote_handle).toBe([...fake.containers.keys()][0]); expect(row.remote_id).toBe([...fake.medias.keys()][0]);
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED'); expect(publishes()).toHaveLength(1);
  });
  it('lost response after the effect (default, caption unreadable) → UNKNOWN_REMOTE, never retried; reconcile by handle → UNRESOLVED; one media, one publish', async () => {
    fake.faults.publishMode = 'timeout_after_effect'; const b = await pub(); const ad = mk({}, 400);
    expect((await run(b, ad)).status).toBe('UNKNOWN_REMOTE'); fake.faults.publishMode = 'ok';
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('UNRESOLVED'); expect(publishes()).toHaveLength(1); expect(fake.medias.size).toBe(1);
  });
  it('platform refusal 2207026 → REJECTED; daily-limit → NOT_SENT', async () => {
    fake.faults.routeError = { 'POST media_publish': { status: 400, error: { code: 352, error_subcode: 2207026 } } };
    expect(await run(await pub(), mk())).toMatchObject({ status: 'REJECTED', code: 'publish:invalid:2207026' });
    fake.faults.routeError = {}; Object.assign(fake.faults, { quotaUsage: 50, quotaTotal: 50 });
    expect(await run(await pub(), mk())).toMatchObject({ status: 'NOT_SENT', code: 'quota_exhausted' });
  });
  it('hosted bytes ≠ CAS bytes → NOT_SENT media_url_content_mismatch, nothing created remotely', async () => {
    fake.hosted.set(URL_OF(media.sha256), crypto.randomBytes(2048));
    expect(await run(await pub(), mk())).toMatchObject({ status: 'NOT_SENT', code: 'media_url_content_mismatch' }); expect(fake.containers.size).toBe(0);
  });
  it('wrong-account / unlisted media is QUARANTINED; a missing AI echo is QUARANTINED; partial success (caption not attached) is QUARANTINED', async () => {
    const b = await pub(); const ad = mk(); expect((await run(b, ad)).status).toBe('ACKNOWLEDGED');
    fake.faults.omitFromList = true; expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('QUARANTINED');
    const c = await pub(); expect((await run(c, ad)).status).toBe('ACKNOWLEDGED');
    Object.assign(fake.faults, { omitFromList: false, aiLabelEcho: false }); expect(await reconcile(pool, c, { publicationId: c.publicationId, adapter: ad })).toBe('QUARANTINED');
    Object.assign(fake.faults, { aiLabelEcho: true, configIssue: 'CAPTION_NOT_ATTACHED' }); const d = await pub(); expect((await run(d, ad)).status).toBe('ACKNOWLEDGED');
    expect(await reconcile(pool, d, { publicationId: d.publicationId, adapter: ad })).toBe('QUARANTINED');
  });
  it('no token in any request URL/body across a whole dispatch, and no request ever left graph.instagram.com', async () => {
    const b = await pub(); const ad = mk(); await run(b, ad); await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad }); expect(fake.log.length).toBeGreaterThan(5);
    for (const l of fake.log) { expect(l.path + JSON.stringify(l.query) + l.body).not.toContain(IGL_TOKEN); expect(l.host).toBe('graph.instagram.com'); }
  });
});
