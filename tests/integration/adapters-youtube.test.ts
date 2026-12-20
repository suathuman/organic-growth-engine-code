/**
 * YouTube resumable-upload adapter: contract tests against a fake service over real HTTP (+ real PG for dispatch/reconcile).
 * Literals come from docs/research/provider-contracts-2026-11-28.md §3 and are asserted on what the FAKE received.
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
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import { YouTubeUploadAdapter, memorySessions, sessionHash } from '../../integrations/youtube/upload.js';
import { QuotaTracker, nextQuotaResetMs, pacificDay, youtubeQuotaCost } from '../../integrations/youtube/quota.js';
import { listThreads, moderateComments, postTopLevelComment, replyToComment } from '../../integrations/youtube/comments.js';
import type { EffectStore } from '../../integrations/meta/comments.js';
import { CHANNEL_ID, YT_TOKEN, startFakeYouTube, type FakeYouTube } from '../fixtures/fake-youtube.js';
import { buildPublication, leaseFor, SIGNING_KEY } from '../fixtures/fake-instagram-publication.js';

const KIB = 1024; let fake: FakeYouTube; let pool: Pool; let casRoot: string;
const VIDEO = crypto.randomBytes(600 * KIB);                                    // 614400 bytes → 3 chunks of 256 KiB, 256 KiB, 88 KiB
const media = { sha256: crypto.createHash('sha256').update(VIDEO).digest('hex'), bytes: VIDEO };
type Opts = Partial<ConstructorParameters<typeof YouTubeUploadAdapter>[1]>;
const sleeps: number[] = [];
const mk = (o: Opts = {}, timeoutMs = 1500) => new YouTubeUploadAdapter(fake.transport(timeoutMs), { tokenFor: async () => YT_TOKEN, madeForKids: false, categoryId: '22', chunkBytes: 256 * KIB, sleep: async ms => { sleeps.push(ms); }, ...o });
const manifest = (p: Partial<Manifest> = {}, d: Partial<Manifest['disclosures']> = {}): Manifest => ({
  schema: 'oge.publication.v1', logicalEffectKey: 'a'.repeat(64), tenantId: crypto.randomUUID(), brandId: crypto.randomUUID(), marketId: 'US', platform: 'youtube', provider: 'google', operation: 'publish_short_video',
  capabilityId: crypto.randomUUID(), capabilityRevision: 1, accountId: crypto.randomUUID(), accountExternalId: CHANNEL_ID, assetSha256: 'b'.repeat(64), caption: `Jacket reveal ${crypto.randomUUID()}\nSecond line of the description`, captionSha256: 'c'.repeat(64),
  productId: crypto.randomUUID(), productRevision: 1, qaEvidenceIds: [crypto.randomUUID()], rightsEvidenceIds: [crypto.randomUUID()], disclosures: { own_brand: true, paid_partnership: false, synthetic: true, ...d },
  visibility: 'public', dueAtUtc: '2026-11-28T00:00:00.000Z', timezone: 'America/New_York', permissionEpoch: 1, policyVersion: 1, revision: 1, ...p });
const handles: { h: string; logLen: number }[] = [];
const hooks: PublishHooks = { recordHandle: async h => { handles.push({ h, logLen: fake.log.length }); } };
const puts = () => fake.log.filter(l => l.method === 'PUT');
const starts = () => fake.log.filter(l => l.method === 'POST' && l.path === '/upload/youtube/v3/videos');
const store = (): EffectStore => { const m = new Map<string, string | null>(); return { has: async k => m.has(k), mark: async (k, v) => { m.set(k, v); } }; };
beforeAll(async () => { fake = await startFakeYouTube(); pool = appPool(6); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-adp-yt-')); });
afterAll(async () => { await fake.close(); await pool.end(); });
beforeEach(() => { sleeps.length = 0; fake.log.length = 0; handles.length = 0; fake.sessions.clear(); fake.videos.clear(); fake.comments.clear(); fake.chunkSizes.length = 0; for (const k of Object.keys(fake.faults)) delete (fake.faults as Record<string, unknown>)[k]; });

describe('YouTube upload — exact request shapes (contract §3.4/§3.5)', () => {
  it('session start → recordHandle(sha256 of session URI) → contiguous Content-Range chunks → 201 + video id', async () => {
    const m = manifest(); const a = mk();
    const out = await a.publish(m, media, 'k', hooks);
    const [vid] = [...fake.videos.keys()]; expect(out).toEqual({ kind: 'accepted', remoteId: vid });
    const s = starts()[0]!;
    expect(s).toMatchObject({ host: 'www.googleapis.com', query: { uploadType: 'resumable', part: 'snippet,status,paidProductPlacementDetails' } });
    expect(s.headers).toMatchObject({ authorization: `Bearer ${YT_TOKEN}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': '614400', 'x-upload-content-type': 'video/mp4' });
    expect(JSON.parse(s.body)).toEqual({ snippet: { title: m.caption.split('\n')[0], description: m.caption, categoryId: '22' },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: false, containsSyntheticMedia: true }, paidProductPlacementDetails: { hasPaidProductPlacement: false } });
    const sess = [...fake.sessions.values()][0]!; const uri = `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=${sess.id}`;
    expect(handles).toEqual([{ h: sessionHash(uri), logLen: 1 }]);                       // hash of the URI, recorded before the first byte
    expect(handles[0]!.h).toMatch(/^[0-9a-f]{64}$/); expect(JSON.stringify(handles)).not.toContain(sess.id);
    expect(puts().map(p => p.range)).toEqual(['bytes 0-262143/614400', 'bytes 262144-524287/614400', 'bytes 524288-614399/614400']);
    expect(fake.chunkSizes).toEqual([262144, 262144, 90112]);                              // all but the last a multiple of 256 KiB
    for (const p of puts()) { expect(p.headers.authorization).toBeUndefined(); expect(p.headers['content-type']).toBe('video/mp4'); }   // no credentials on the session PUT
    expect(Buffer.concat(sess.chunks).equals(VIDEO)).toBe(true);
    for (const l of fake.log) expect(l.path + JSON.stringify(l.query) + l.body).not.toContain(YT_TOKEN);
  });
  it.each([['public', 'public'], ['private', 'private'], ['unlisted', 'unlisted']] as const)('privacyStatus is always explicit: manifest %s → %s', async (v, want) => {
    await mk().publish(manifest({ visibility: v }), media, 'k', hooks);
    expect(JSON.parse(starts()[0]!.body).status.privacyStatus).toBe(want);
  });
  it('selfDeclaredMadeForKids and containsSyntheticMedia come from the operator option / manifest, paid placement is explicit', async () => {
    await mk({ madeForKids: true }).publish(manifest({}, { synthetic: false, paid_partnership: true }), media, 'k', hooks);
    const b = JSON.parse(starts()[0]!.body); expect(b.status).toMatchObject({ selfDeclaredMadeForKids: true, containsSyntheticMedia: false }); expect(b.paidProductPlacementDetails).toEqual({ hasPaidProductPlacement: true });
  });
  it('UNVERIFIED paid-placement part can be switched off (part=snippet,status; no such body field)', async () => {
    await mk({ paidPlacementPart: false }).publish(manifest(), media, 'k', hooks);
    expect(starts()[0]!.query.part).toBe('snippet,status'); expect(JSON.parse(starts()[0]!.body).paidProductPlacementDetails).toBeUndefined();
  });
  it('limits and misuse fail before any request: foreign platform, description >5000 bytes, bad chunk size', async () => {
    expect(await mk().publish(manifest({ platform: 'tiktok' }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'not_a_youtube_manifest' });
    expect(await mk().publish(manifest({ caption: 'é'.repeat(2600) }), media, 'k', hooks)).toEqual({ kind: 'rejected', code: 'description_too_long' });
    expect(() => mk({ chunkBytes: 300_000 })).toThrow(/256 KiB/);
    expect(fake.log).toHaveLength(0);
  });
});

describe('YouTube upload — quota accounting (contract §3.2)', () => {
  it('documented costs (literals)', () => {
    expect(youtubeQuotaCost('videos.insert')).toEqual({ bucket: 'video_uploads', units: 1 });
    expect(youtubeQuotaCost('search.list')).toEqual({ bucket: 'search', units: 1 });
    for (const [mth, u] of [['videos.list', 1], ['channels.list', 1], ['commentThreads.list', 1], ['comments.list', 1], ['playlistItems.list', 1], ['videos.update', 50], ['commentThreads.insert', 50], ['comments.insert', 50], ['comments.setModerationStatus', 50], ['thumbnails.set', 50]] as const)
      expect(youtubeQuotaCost(mth)).toEqual({ bucket: 'default', units: u });
    expect(() => youtubeQuotaCost('captions.insert')).toThrow(/not documented/);
  });
  it('resets at midnight Pacific Time (PST and PDT)', () => {
    expect(pacificDay(Date.parse('2026-11-28T07:59:00Z'))).toBe('2026-11-27'); expect(pacificDay(Date.parse('2026-11-28T08:00:00Z'))).toBe('2026-11-28');
    expect(nextQuotaResetMs(Date.parse('2026-11-28T20:00:00Z'))).toBe(Date.parse('2026-11-29T08:00:00Z'));
    expect(nextQuotaResetMs(Date.parse('2026-07-01T12:00:00Z'))).toBe(Date.parse('2026-07-02T07:00:00Z'));
  });
  it('100 uploads/day: the 101st is refused locally with retry-after = time to reset; the default bucket is independent', async () => {
    let t = Date.parse('2026-11-28T20:00:00Z'); const q = new QuotaTracker(undefined, () => t);
    for (let i = 0; i < 100; i++) q.spend('videos.insert');
    expect(q.can('videos.insert')).toMatchObject({ ok: false, remaining: 0, resetAtMs: Date.parse('2026-11-29T08:00:00Z') }); expect(q.can('commentThreads.list').ok).toBe(true);
    const out = await mk({ quota: q, now: () => t }).publish(manifest(), media, 'k', hooks);
    expect(out).toEqual({ kind: 'not_sent', code: 'quota_exhausted_local', retryable: true, retryAfterMs: 12 * 3600_000 }); expect(fake.log).toHaveLength(0);
    t = Date.parse('2026-11-29T08:00:00Z'); expect(q.can('videos.insert').ok).toBe(true);        // next Pacific day
  });
  it('a successful session start spends exactly one upload unit', async () => {
    const a = mk(); await a.publish(manifest(), media, 'k', hooks); expect(a.quota.snapshot().used).toEqual({ default: 0, video_uploads: 1, search: 0 });
  });
});

describe('YouTube upload — outcome classification before any byte moves', () => {
  const E = (status: number, reason: string, h: Record<string, string> = {}) => ({ status, reason, n: 1, h });
  it.each([
    ['403 quotaExceeded', 403, 'quotaExceeded', { kind: 'not_sent', retryable: true }],
    ['400 uploadLimitExceeded', 400, 'uploadLimitExceeded', { kind: 'not_sent', retryable: true }],
    ['400 invalidTitle', 400, 'invalidTitle', { kind: 'rejected' }],
    ['403 forbiddenPrivacySetting', 403, 'forbiddenPrivacySetting', { kind: 'rejected' }],
    ['403 channelSuspended', 403, 'channelSuspended', { kind: 'rejected' }],
    ['403 insufficientPermissions', 403, 'insufficientPermissions', { kind: 'not_sent', retryable: false }],
    ['401 youtubeSignupRequired', 401, 'youtubeSignupRequired', { kind: 'not_sent', retryable: false }],
    ['503 backendError', 503, 'backendError', { kind: 'not_sent', retryable: true }],
  ])('%s', async (_n, status, reason, want) => {
    fake.faults.startError = E(status, reason);
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject(want);
    expect(handles).toHaveLength(0); expect(puts()).toHaveLength(0); expect([...fake.sessions.values()]).toHaveLength(0);
  });
  it('quotaExceeded waits until the next Pacific midnight (≥ 60 s)', async () => {
    fake.faults.startError = E(403, 'quotaExceeded'); const t = Date.parse('2026-11-28T20:00:00Z');
    const out = await mk({ now: () => t }).publish(manifest(), media, 'k', hooks);
    expect(out).toMatchObject({ kind: 'not_sent', retryAfterMs: 12 * 3600_000 });
  });
  it('429 rateLimitExceeded at session start honours Retry-After (UNVERIFIED as an insert error, classified by status)', async () => {
    fake.faults.startError = { status: 429, reason: 'rateLimitExceeded', n: 1, headers: { 'retry-after': '17' } };
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: true, retryAfterMs: 17_000 });
  });
  it('expired token → 401 → not_sent non-retryable', async () => {
    fake.faults.tokenExpired = true; expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: false });
  });
  it('a session Location on a foreign host is refused (SSRF) — no PUT, no handle', async () => {
    fake.faults.locationHost = 'evil.example.com';
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'session:no_valid_location' });
    expect(handles).toHaveLength(0); expect(puts()).toHaveLength(0);
  });
  it('recordHandle throws (lease lost) → no byte is sent', async () => {
    const bad: PublishHooks = { recordHandle: async () => { throw new Error('lease lost'); } };
    await expect(mk().publish(manifest(), media, 'k', bad)).rejects.toThrow('lease lost');
    expect(starts()).toHaveLength(1); expect(puts()).toHaveLength(0); expect(fake.videos.size).toBe(0);
  });
});

describe('YouTube upload — resumable interruption and the effect boundary', () => {
  it('connection dropped mid-chunk → status probe (308 + Range) → resume at N+1 → ONE video with identical bytes', async () => {
    fake.faults.dropAtByte = 300_000;
    const out = await mk().publish(manifest(), media, 'k', hooks);
    expect(out.kind).toBe('accepted'); expect(fake.videos.size).toBe(1);
    expect(puts().map(p => p.range)).toEqual(['bytes 0-262143/614400', 'bytes 262144-524287/614400', 'bytes */614400', 'bytes 300000-562143/614400', 'bytes 562144-614399/614400']);
    expect(puts()[2]!.headers['content-length']).toBe('0');
    expect(Buffer.concat([...fake.sessions.values()][0]!.chunks).equals(VIDEO)).toBe(true);
  });
  it('503 before the first chunk (nothing received → 308 without Range) → resume from byte 0', async () => {
    fake.faults.chunk503 = 1; expect((await mk().publish(manifest(), media, 'k', hooks)).kind).toBe('accepted');
    expect(puts().map(p => p.range)).toEqual(['bytes 0-262143/614400', 'bytes */614400', 'bytes 0-262143/614400', 'bytes 262144-524287/614400', 'bytes 524288-614399/614400']);
  });
  it('resumes are bounded: persistent 503 → not_sent (retryable), no video, finite requests', async () => {
    fake.faults.chunk503 = 1000; const out = await mk({ maxResumes: 2 }).publish(manifest(), media, 'k', hooks);
    expect(out).toMatchObject({ kind: 'not_sent', code: 'upload:interrupted', retryable: true }); expect(fake.videos.size).toBe(0); expect(puts().length).toBeLessThanOrEqual(6);
  });
  it('session expired (404) before the final chunk → not_sent (a fresh session is a fresh attempt)', async () => {
    fake.faults.sessionExpired = true; expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'upload:session_expired', retryable: true });
  });
  it('session 404 that directly answers the FIRST final-chunk request is definitive (nothing landed) → not_sent; but 404 on the probe after an UNKNOWN final attempt → throws', async () => {
    const one = Buffer.alloc(100 * KIB, 7); fake.faults.sessionExpired = true;
    expect(await mk().publish(manifest(), { sha256: 'x', bytes: one }, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'upload:session_expired' });
    fake.faults.sessionExpired = false; Object.assign(fake.faults, { finalMode: 'timeout_before_effect', probeStatus: 404 });
    await expect(mk({}, 300).publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/);
  });
  it('original final chunk lands AFTER the probe, the re-send is answered 400 → not a rejection: probe returns the original resource → accepted; ONE video', async () => {
    Object.assign(fake.faults, { finalLandsAfterProbe: true, lateLandResend400: true }); const out = await mk({}, 300).publish(manifest(), media, 'k', hooks);
    expect(fake.videos.size).toBe(1); expect(out).toEqual({ kind: 'accepted', remoteId: [...fake.videos.keys()][0] });
  });
  it('resume backs off (exponential) and honours Retry-After on the status check (§3.4)', async () => {
    fake.faults.chunk503 = 2; fake.faults.probeRetryAfterS = 3;
    expect((await mk({ backoffBaseMs: 1000 }).publish(manifest(), media, 'k', hooks)).kind).toBe('accepted');
    expect(sleeps).toEqual([1000, 3000, 2000, 3000]);
  });
  it.each(['timeout_after_effect', 'http503_after_effect'] as const)('final chunk %s: the video EXISTS, response lost → the status probe returns the original resource → accepted; no duplicate', async mode => {
    fake.faults.finalMode = mode; const out = await mk({}, 400).publish(manifest(), media, 'k', hooks);
    expect(fake.videos.size).toBe(1); expect(out).toEqual({ kind: 'accepted', remoteId: [...fake.videos.keys()][0] });
    expect(puts().filter(p => p.range?.startsWith('bytes 524288-')).length).toBe(1);        // the final chunk was NOT re-sent
  });
  it('final chunk accepted-then-timeout AND the probe fails → throws (ambiguous); the video exists exactly once', async () => {
    Object.assign(fake.faults, { finalMode: 'timeout_after_effect', probeStatus: 503 });
    await expect(mk({}, 400).publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/); expect(fake.videos.size).toBe(1);
  });
  it('final chunk received but never completed (timeout before effect) → throws (ambiguous); zero videos', async () => {
    fake.faults.finalMode = 'timeout_before_effect';
    await expect(mk({}, 400).publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/); expect(fake.videos.size).toBe(0);
  });
  it('a completed session answers a duplicate probe/PUT with the ORIGINAL resource (no second video)', async () => {
    const out = await mk().publish(manifest(), media, 'k', hooks); const sess = [...fake.sessions.values()][0]!;
    const r = await fake.transport().request({ method: 'PUT', url: `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=${sess.id}`, headers: { 'content-length': '0', 'content-range': 'bytes */614400' } });
    expect(r.status).toBe(200); expect((r.json as { id: string }).id).toBe((out as { remoteId: string }).remoteId); expect(fake.videos.size).toBe(1);
  });
});

describe('YouTube readback — channel ownership + video state', () => {
  const live = async (o: Opts = {}) => { const a = mk(o); const m = manifest(); const out = await a.publish(m, media, 'k', hooks); return { a, m, id: (out as { remoteId: string }).remoteId }; };
  it('channels.list mine=true + videos.list; labels from status; owned channel proven', async () => {
    const { a, m, id } = await live(); fake.log.length = 0;
    const rb = await a.readback(m, id, handles[0]!.h);
    expect(rb).toMatchObject({ found: true, matchedBy: 'remote_id', remoteId: id, status: 'published', visibility: 'public', accountExternalId: CHANNEL_ID, permalink: `https://www.youtube.com/watch?v=${id}`, labels: { own_brand: true, synthetic: true, paid_partnership: false } });
    expect(fake.log.map(l => `${l.method} ${l.path}`)).toEqual(['GET /youtube/v3/channels', 'GET /youtube/v3/videos']);
    expect(fake.log[0]!.query).toEqual({ part: 'id,snippet,contentDetails', mine: 'true' });
    expect(fake.log[1]!.query).toEqual({ part: 'status,processingDetails,snippet,paidProductPlacementDetails', id });
    for (const l of fake.log) expect(l.headers.authorization).toBe(`Bearer ${YT_TOKEN}`);
  });
  it('processing → status processing; video on a foreign channel / no channelId → NOT the manifest account (fail closed)', async () => {
    const { a, m, id } = await live(); fake.faults.processingPolls = 1000; expect((await a.readback(m, id)).status).toBe('processing'); fake.faults.processingPolls = 0;
    fake.faults.foreignChannel = true; expect((await a.readback(m, id)).accountExternalId).toMatch(/^unverified_channel:UCzzz/);
    fake.faults.foreignChannel = false; fake.faults.omitChannelId = true; expect((await a.readback(m, id)).accountExternalId).toBe('unverified_channel:none');
  });
  it('AI flag not echoed → synthetic null; unknown video → found:false', async () => {
    const { a, m, id } = await live(); fake.faults.noContainsSynthetic = true; expect((await a.readback(m, id)).labels!.synthetic).toBeNull();
    expect(await a.readback(m, 'doesNotExist1')).toEqual({ found: false });
  });
  it('handle-only: unknown session → found:false; incomplete session → unpublished; completed session → found:false (video id not deliverable without quarantine)', async () => {
    const sessions = memorySessions(); const a = mk({ sessions }); const m = manifest();
    expect(await a.readback(m, null, 'f'.repeat(64))).toEqual({ found: false });
    fake.faults.finalMode = 'timeout_before_effect'; await expect(mk({ sessions }, 400).publish(m, media, 'k', hooks)).rejects.toThrow(/ambiguous/);
    fake.faults.finalMode = 'ok'; expect(await a.readback(m, null, handles[0]!.h)).toMatchObject({ found: true, status: 'unpublished', remoteId: handles[0]!.h });
    // completed session: the original resource exists, but remoteId(video id) ≠ handle → reconcile would quarantine → found:false
    fake.sessions.clear(); fake.videos.clear(); handles.length = 0;
    Object.assign(fake.faults, { finalMode: 'timeout_after_effect', probeStatus: 503 }); await expect(mk({ sessions }, 400).publish(m, media, 'k', hooks)).rejects.toThrow(/ambiguous/);
    Object.assign(fake.faults, { finalMode: 'ok', probeStatus: undefined }); expect(fake.videos.size).toBe(1);
    expect(await a.readback(m, null, handles[0]!.h)).toEqual({ found: false });
  });
});

describe('YouTube comments — list / insert / reply / moderate (contract §3.7)', () => {
  const q = () => new QuotaTracker(undefined, () => Date.parse('2026-11-28T20:00:00Z'));
  it('commentThreads.list: parameters as documented, pagination by pageToken, 1 unit each', async () => {
    fake.seedComment('where can I buy'); fake.seedComment('price?'); fake.seedComment('love it'); const quota = q();
    const p1 = await listThreads(fake.transport(), YT_TOKEN, quota, { videoId: 'vid-seed-001' });
    expect(p1.threads.map(t => t.text)).toEqual(['where can I buy', 'price?']); expect(p1.nextPageToken).toBe('2');
    const p2 = await listThreads(fake.transport(), YT_TOKEN, quota, { videoId: 'vid-seed-001', pageToken: p1.nextPageToken! });
    expect(p2.threads.map(t => t.text)).toEqual(['love it']); expect(p2.nextPageToken).toBeNull();
    expect(fake.log[0]).toMatchObject({ method: 'GET', path: '/youtube/v3/commentThreads', query: { part: 'snippet', videoId: 'vid-seed-001', maxResults: '100', textFormat: 'plainText', order: 'time' } });
    expect(quota.snapshot().used.default).toBe(2);
    await expect(listThreads(fake.transport(), YT_TOKEN, quota, { videoId: 'disabled0001' })).rejects.toMatchObject({ yt: { klass: 'forbidden', reason: 'commentsDisabled' } });
  });
  it('insert top-level comment + reply: bodies as documented, 50 units each, approval required, once per logical effect', async () => {
    const quota = q(), st = store(), t = fake.transport();
    expect(() => postTopLevelComment(t, YT_TOKEN, quota, st, { channelId: CHANNEL_ID, videoId: 'vid-seed-001', text: 'hi', revision: 1, approvalRef: null })).toThrow(/approval/);
    const r1 = await postTopLevelComment(t, YT_TOKEN, quota, st, { channelId: CHANNEL_ID, videoId: 'vid-seed-001', text: 'Pinned note', revision: 1, approvalRef: 'a1' });
    expect(r1.status).toBe('DONE');
    expect(fake.log[0]).toMatchObject({ method: 'POST', path: '/youtube/v3/commentThreads', query: { part: 'snippet' } });
    expect(JSON.parse(fake.log[0]!.body)).toEqual({ snippet: { channelId: CHANNEL_ID, videoId: 'vid-seed-001', topLevelComment: { snippet: { textOriginal: 'Pinned note' } } } });
    const parent = (r1 as { remoteId: string }).remoteId;
    expect((await replyToComment(t, YT_TOKEN, quota, st, { parentId: parent, text: 'Thanks!', revision: 1, approvalRef: 'a2' })).status).toBe('DONE');
    expect(JSON.parse(fake.log[1]!.body)).toEqual({ snippet: { parentId: parent, textOriginal: 'Thanks!' } });
    expect(await replyToComment(t, YT_TOKEN, quota, st, { parentId: parent, text: 'Thanks!', revision: 1, approvalRef: 'a2' })).toEqual({ status: 'ALREADY_DONE' });
    expect(fake.log).toHaveLength(2); expect(quota.snapshot().used.default).toBe(100);
  });
  it('setModerationStatus: query as documented → 204; banAuthor only with rejected; ids ≤50; local quota exhaustion → NOT_SENT', async () => {
    const id = fake.seedComment('buy crypto now'); const quota = q(), st = store(), t = fake.transport();
    const r = await moderateComments(t, YT_TOKEN, quota, st, { ids: [id], status: 'rejected', banAuthor: true, revision: 1, approvalRef: 'a' });
    expect(r).toEqual({ status: 'DONE', remoteId: null });
    expect(fake.log[0]).toMatchObject({ method: 'POST', path: '/youtube/v3/comments/setModerationStatus', query: { id, moderationStatus: 'rejected', banAuthor: 'true' } });
    expect(() => moderateComments(t, YT_TOKEN, quota, st, { ids: [id], status: 'published', banAuthor: true, revision: 2, approvalRef: 'a' })).toThrow(/banAuthor/);
    expect(() => moderateComments(t, YT_TOKEN, quota, st, { ids: Array.from({ length: 51 }, (_, i) => `Ugx${i}abc`), status: 'rejected', revision: 3, approvalRef: 'a' })).toThrow(/1-50/);
    for (let i = 0; i < 200; i++) quota.spend('comments.insert');
    expect(await moderateComments(t, YT_TOKEN, quota, st, { ids: [id], status: 'heldForReview', revision: 4, approvalRef: 'a' })).toMatchObject({ status: 'NOT_SENT', retryable: true });
  });
  it('a lost response on a public effect → UNKNOWN_REMOTE (never retried); 403 ineligibleAccount → NOT_SENT non-retryable', async () => {
    const quota = q(), st = store(); const dead = fake.transport(300);
    fake.faults.tokenExpired = true;
    expect(await postTopLevelComment(dead, YT_TOKEN, quota, st, { channelId: CHANNEL_ID, videoId: 'vid-seed-001', text: 'x y', revision: 1, approvalRef: 'a' })).toMatchObject({ status: 'NOT_SENT', retryable: false });
    fake.faults.tokenExpired = false;
    const timeoutT = { request: async () => { throw new Error('timeout'); } };
    expect(await postTopLevelComment(timeoutT, YT_TOKEN, quota, st, { channelId: CHANNEL_ID, videoId: 'vid-seed-001', text: 'x y', revision: 2, approvalRef: 'a' })).toMatchObject({ status: 'UNKNOWN_REMOTE' });
  });
});

describe('YouTube upload through the REAL dispatch() / reconcile()', () => {
  const pub = () => buildPublication(pool, casRoot, { platform: 'youtube', provider: 'google', subject: CHANNEL_ID, bytes: VIDEO });
  const run = async (b: Awaited<ReturnType<typeof pub>>, ad: YouTubeUploadAdapter) => dispatch(pool, b, await leaseFor(pool, b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: SIGNING_KEY, adapter: ad, casRoot });
  const outbox = async (b: Awaited<ReturnType<typeof pub>>) => (await withScope(pool, b, c => c.query(`SELECT remote_handle, remote_id, state FROM oge.outbox WHERE logical_effect_key=$1`, [b.manifest.logicalEffectKey]))).rows[0];
  it('happy path: ACKNOWLEDGED(video id), handle = hash of the session URI → reconcile PUBLIC_VERIFIED (channel owned, AI flag observed)', async () => {
    const b = await pub(); const ad = mk(); const d = await run(b, ad); const vid = [...fake.videos.keys()][0]!;
    expect(d).toEqual({ status: 'ACKNOWLEDGED', remoteId: vid });
    const row = await outbox(b); expect(row.remote_id).toBe(vid); expect(row.remote_handle).toMatch(/^[0-9a-f]{64}$/);
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
  });
  it('interrupted upload resumes inside dispatch: still exactly one video, VERIFIED', async () => {
    fake.faults.dropAtByte = 300_000; const b = await pub(); const ad = mk();
    expect((await run(b, ad)).status).toBe('ACKNOWLEDGED'); expect(fake.videos.size).toBe(1);
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
  });
  it('final response lost: resolved by the status probe → ACKNOWLEDGED, one video', async () => {
    fake.faults.finalMode = 'timeout_after_effect'; const b = await pub(); const ad = mk({}, 400);
    expect((await run(b, ad)).status).toBe('ACKNOWLEDGED'); fake.faults.finalMode = 'ok'; expect(fake.videos.size).toBe(1);
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
  });
  it('final response lost and probe down → UNKNOWN_REMOTE (never retried); reconcile by handle cannot adopt it safely → UNRESOLVED; still one video', async () => {
    Object.assign(fake.faults, { finalMode: 'timeout_after_effect', probeStatus: 503 }); const b = await pub(); const sessions = memorySessions(); const ad = mk({ sessions }, 400);
    expect((await run(b, ad)).status).toBe('UNKNOWN_REMOTE'); Object.assign(fake.faults, { finalMode: 'ok', probeStatus: undefined });
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('UNRESOLVED'); expect(fake.videos.size).toBe(1);
  });
  it('bytes received but never completed → UNKNOWN_REMOTE → reconcile sees an unfinished session (UNRESOLVED), zero videos', async () => {
    fake.faults.finalMode = 'timeout_before_effect'; const b = await pub(); const ad = mk({}, 400);
    expect((await run(b, ad)).status).toBe('UNKNOWN_REMOTE'); fake.faults.finalMode = 'ok';
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('UNRESOLVED'); expect(fake.videos.size).toBe(0);
  });
  it('quota exceeded → NOT_SENT; rejected metadata → REJECTED; foreign channel on readback → QUARANTINED', async () => {
    fake.faults.startError = { status: 403, reason: 'quotaExceeded', n: 1 }; expect(await run(await pub(), mk())).toMatchObject({ status: 'NOT_SENT' });
    fake.faults.startError = { status: 400, reason: 'invalidTags', n: 1 }; expect(await run(await pub(), mk())).toMatchObject({ status: 'REJECTED', code: 'session:invalid:invalidTags' });
    const b = await pub(); const ad = mk(); expect((await run(b, ad)).status).toBe('ACKNOWLEDGED'); fake.faults.foreignChannel = true;
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('QUARANTINED');
  });
});
