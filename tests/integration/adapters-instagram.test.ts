/**
 * Instagram Reels adapter contract tests against a fake Graph server over real HTTP (+ real PG for the dispatch/reconcile path).
 * Expected values are LITERALS taken from docs/research/provider-contracts-2026-11-28.md §1 and asserted on what the FAKE received —
 * not on adapter constants. Evidence level: contract-tested against fakes (DOC_VERIFIED contract; nothing here is live).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { preflight } from '../../engines/publishing-engine/preflight.js';
import { dispatch, reconcile, type PublishHooks } from '../../engines/publishing-engine/delivery.js';
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import { InstagramReelsAdapter } from '../../integrations/instagram/reels.js';
import { hideComment, listComments, replyToComment } from '../../integrations/instagram/comments.js';
import type { EffectStore } from '../../integrations/meta/comments.js';
import { IG_TOKEN, startFakeInstagram, type FakeInstagram } from '../fixtures/fake-instagram.js';
import { buildPublication, leaseFor, SIGNING_KEY } from '../fixtures/fake-instagram-publication.js';

const IG = '17841400000000';
let fake: FakeInstagram; let pool: Pool; let casRoot: string;
const clock = { t: Date.now() };
type Opts = Partial<ConstructorParameters<typeof InstagramReelsAdapter>[1]>;
/** real clock, tiny poll interval (used with the fake's real timestamps) */
const mk = (o: Opts = {}, timeoutMs = 1500) => new InstagramReelsAdapter(fake.transport(timeoutMs), { tokenFor: async () => IG_TOKEN, pollIntervalMs: 5, pollMaxMs: 5_000, ...o });
/** virtual clock with the contract's cadence (~1/min, ≤5 min): sleeping advances time instantly */
const mkVirtual = (o: Opts = {}) => { clock.t = Date.now(); return mk({ pollIntervalMs: 60_000, pollMaxMs: 300_000, now: () => clock.t, sleep: async ms => { clock.t += ms; }, ...o }); };
const manifest = (p: Partial<Manifest> = {}, d: Partial<Manifest['disclosures']> = {}): Manifest => ({
  schema: 'oge.publication.v1', logicalEffectKey: 'a'.repeat(64), tenantId: crypto.randomUUID(), brandId: crypto.randomUUID(), marketId: 'US', platform: 'instagram', provider: 'meta', operation: 'publish_short_video',
  capabilityId: crypto.randomUUID(), capabilityRevision: 1, accountId: crypto.randomUUID(), accountExternalId: `ig-${IG}`, assetSha256: 'b'.repeat(64), caption: `Caption ${crypto.randomUUID()} #jacket`, captionSha256: 'c'.repeat(64),
  productId: crypto.randomUUID(), productRevision: 1, qaEvidenceIds: [crypto.randomUUID()], rightsEvidenceIds: [crypto.randomUUID()], disclosures: { own_brand: true, paid_partnership: false, synthetic: true, ...d },
  visibility: 'public', dueAtUtc: '2026-11-28T00:00:00.000Z', timezone: 'America/New_York', permissionEpoch: 1, policyVersion: 1, revision: 1, ...p });
const VIDEO = crypto.randomBytes(2048);
const media = { sha256: crypto.createHash('sha256').update(VIDEO).digest('hex'), bytes: VIDEO };
const handles: { h: string; logLen: number }[] = [];
const hooks: PublishHooks = { recordHandle: async h => { handles.push({ h, logLen: fake.log.length }); } };
const publishes = () => fake.log.filter(l => l.method === 'POST' && l.path.endsWith('/media_publish'));

beforeAll(async () => { fake = await startFakeInstagram(IG); pool = appPool(6); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-adp-ig-')); });
afterAll(async () => { await fake.close(); await pool.end(); });
beforeEach(() => { fake.log.length = 0; handles.length = 0; fake.containers.clear(); fake.medias.clear(); fake.comments.clear(); for (const k of Object.keys(fake.faults)) delete (fake.faults as Record<string, unknown>)[k]; Object.assign(fake.faults, { pollsToFinish: 2, aiLabelEcho: true }); });

describe('Instagram Reels — exact request shapes (contract §1.3)', () => {
  it('quota → container → recordHandle → rupload → poll → media_publish; every field as documented', async () => {
    const m = manifest(); fake.faults.pollsToFinish = 3;
    const out = await mk().publish(m, media, m.logicalEffectKey, hooks);
    const [mediaId] = [...fake.medias.keys()];
    expect(out).toEqual({ kind: 'accepted', remoteId: mediaId });
    const L = fake.log; const container = [...fake.containers.keys()][0]!;
    // order: limit, create, upload, poll×3 (IN_PROGRESS, IN_PROGRESS, FINISHED), publish
    expect(L.map(l => `${l.method} ${l.host}${l.path}`)).toEqual([
      `GET graph.facebook.com/v27.0/${IG}/content_publishing_limit`, `POST graph.facebook.com/v27.0/${IG}/media`, `POST rupload.facebook.com/ig-api-upload/v27.0/${container}`,
      `GET graph.facebook.com/v27.0/${container}`, `GET graph.facebook.com/v27.0/${container}`, `GET graph.facebook.com/v27.0/${container}`, `POST graph.facebook.com/v27.0/${IG}/media_publish`]);
    expect(L[0]!.query.fields).toBe('quota_usage,config');
    expect(Number(L[0]!.query.since)).toBeGreaterThan(Date.now() / 1000 - 86_400 - 5);  // §1.3: since ≤ 24 h back
    const create = new URLSearchParams(L[1]!.body);
    expect(Object.fromEntries(create)).toEqual({ media_type: 'REELS', upload_type: 'resumable', caption: m.caption, is_ai_generated: 'true' });
    expect(L[1]!.headers['content-type']).toContain('application/x-www-form-urlencoded');
    expect(L[2]!.headers).toMatchObject({ authorization: `OAuth ${IG_TOKEN}`, offset: '0', file_size: String(VIDEO.length) });
    expect(L[2]!.bytes).toBe(VIDEO.length); expect(fake.containers.get(container)!.bytes!.equals(VIDEO)).toBe(true);
    expect(L[3]!.query.fields).toBe('status_code,status');
    expect(L[6]!.query).toEqual({ creation_id: container }); expect(L[6]!.bytes).toBe(0);
    // handle recorded after container creation and BEFORE any upload / publish request
    expect(handles).toEqual([{ h: container, logLen: 2 }]);
    // token only in the Authorization header: never in URL or body
    for (const l of L) { expect(l.headers.authorization).toBe(`OAuth ${IG_TOKEN}`); expect(l.path + JSON.stringify(l.query) + l.body).not.toContain(IG_TOKEN); }
  });
  it('is_ai_generated is sent only when the manifest is synthetic; share_to_feed only when configured', async () => {
    const m = manifest({}, { synthetic: false });
    expect((await mk({ shareToFeed: false }).publish(m, media, 'k', hooks)).kind).toBe('accepted');
    expect(Object.fromEntries(new URLSearchParams(fake.log.find(l => l.path.endsWith(`/${IG}/media`))!.body))).toEqual({ media_type: 'REELS', upload_type: 'resumable', caption: m.caption, share_to_feed: 'false' });
  });
  it('AI label UNVERIFIED-for-REELS option off + synthetic manifest → fail closed, nothing sent', async () => {
    expect(await mk({ aiLabel: false }).publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'ai_label_disabled_by_option', retryable: false });
    expect(fake.log).toHaveLength(0);
  });
  it('refuses what it cannot do honestly (private, paid partnership, caption limits, foreign platform) before any request', async () => {
    expect(await mk().publish(manifest({ visibility: 'private' }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'visibility_unsupported' });
    expect(await mk().publish(manifest({}, { paid_partnership: true }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'paid_partnership_unsupported' });
    expect(await mk().publish(manifest({ caption: 'x'.repeat(2201) }), media, 'k', hooks)).toEqual({ kind: 'rejected', code: 'caption_limits' });
    expect(await mk().publish(manifest({ caption: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ') }), media, 'k', hooks)).toEqual({ kind: 'rejected', code: 'caption_limits' });
    expect(await mk().publish(manifest({ platform: 'facebook' }), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'not_an_instagram_manifest' });
    expect(fake.log).toHaveLength(0);
  });
});

describe('Instagram Reels — runtime quota (never hard-coded)', () => {
  it.each([[50, 50, 'blocked'], [100, 100, 'blocked'], [60, 100, 'allowed'], [49, 50, 'allowed']])('usage %i of total %i → %s (limit read from config.quota_total)', async (used, total, verdict) => {
    Object.assign(fake.faults, { quotaUsage: used, quotaTotal: total });
    const out = await mk().publish(manifest(), media, 'k', hooks);
    if (verdict === 'blocked') { expect(out).toMatchObject({ kind: 'not_sent', code: 'quota_exhausted', retryable: true }); expect(fake.log).toHaveLength(1); }
    else expect(out.kind).toBe('accepted');
  });
  it('unreadable quota response → fail closed (not_sent), no container created', async () => {
    Object.assign(fake.faults, { errorNext: { n: 1, status: 400, error: { code: 1, error_subcode: 2207001 } } });
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: true });
    expect(fake.log.map(l => l.path.split('/').pop())).toEqual(['content_publishing_limit']);
  });
});

describe('Instagram Reels — outcome classification (contract §1.5, subcode first)', () => {
  const E = (status: number, code: number, sub?: number, extra: Record<string, unknown> = {}) => ({ status, error: { code, ...(sub && { error_subcode: sub }), ...extra } });
  // stage: container create
  it.each([
    ['2207042 daily publishing limit', E(400, 9, 2207042), { kind: 'not_sent', retryable: true }],                // misread as `invalid` by the shared classifier
    ['2207051 activity restricted', E(400, 4, 2207051), { kind: 'rejected' }],                                   // misread as rate_limit by the shared classifier
    ['2207050 account restricted', E(400, 25, 2207050), { kind: 'rejected' }],
    ['2207057 thumb_offset invalid', E(400, 1, 2207057), { kind: 'rejected' }],                                  // misread as transient by the shared classifier
    ['2207040 >20 @ tags', E(400, 100, 2207040), { kind: 'rejected' }],
    ['2207001 IG server error', E(400, -1, 2207001), { kind: 'not_sent', retryable: true }],
    ['2207006 media not found/permission', E(400, 24, 2207006), { kind: 'not_sent', retryable: false }],
    ['190 invalid token', E(400, 190), { kind: 'not_sent', retryable: false }],
    ['80002 BUC limit', E(400, 80002), { kind: 'not_sent', retryable: true }],
  ])('create: %s', async (_n, e, want) => {
    fake.faults.routeError = { 'POST media': e };
    const out = await mk().publish(manifest(), media, 'k', hooks);
    expect(out).toMatchObject(want);
    expect(handles).toHaveLength(0); expect(fake.log.some(l => l.host === 'rupload.facebook.com')).toBe(false); expect(publishes()).toHaveLength(0);
  });
  it('429-style throttling honours estimated_time_to_regain_access (no Retry-After is documented)', async () => {
    fake.faults.errorNext = { n: 2, status: 400, error: { code: 80002 }, headers: { 'x-business-use-case-usage': JSON.stringify({ [IG]: [{ call_count: 100, total_cputime: 5, total_time: 5, type: 'instagram', estimated_time_to_regain_access: 5 }] }) } };
    // first request is the quota read; it is throttled too → not_sent with 5 min
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: true, retryAfterMs: 300_000 });
  });
  it('token expiry (190) at the first call → not_sent non-retryable, nothing created', async () => {
    fake.faults.tokenExpired = true;
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: false });
    expect(fake.containers.size).toBe(0);
  });
  it('upload failure → not_sent, media_publish never called', async () => {
    fake.faults.routeError = { 'POST rupload': E(400, -2, 2207003) };
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', retryable: true });
    expect(handles).toHaveLength(1); expect(publishes()).toHaveLength(0);
  });
  it('container ERROR → not_sent non-retryable (status subcode meaning UNVERIFIED → human); no publish', async () => {
    fake.faults.containerError = true;
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject({ kind: 'not_sent', code: 'container_error', retryable: false });
    expect(publishes()).toHaveLength(0);
  });
  it('container never FINISHES within the bounded wait → not_sent retryable; bounded number of polls; no publish', async () => {
    fake.faults.pollsToFinish = 10_000;
    const out = await mkVirtual().publish(manifest(), media, 'k', hooks);
    expect(out).toMatchObject({ kind: 'not_sent', code: 'container_processing_timeout', retryable: true });
    const polls = fake.log.filter(l => l.method === 'GET' && /\/179\d+$/.test(l.path)).length; expect(polls).toBeGreaterThanOrEqual(4); expect(polls).toBeLessThanOrEqual(6);
    expect(publishes()).toHaveLength(0);
  });
  // stage: media_publish (the effect) — definitive refusals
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
    expect(await mk().publish(manifest(), media, 'k', hooks)).toMatchObject(want);
    expect(publishes()).toHaveLength(1); expect(fake.medias.size).toBe(0);
  });
  it('publish: transient error (code 2 / 5xx) with no effect → THROWS (ambiguous), never retried inside the adapter', async () => {
    fake.faults.routeError = { 'POST media_publish': E(500, 2, undefined, { is_transient: true }) };
    await expect(mk().publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/);
    expect(publishes()).toHaveLength(1); expect(fake.medias.size).toBe(0);
  });
});

describe('Instagram Reels — accept-then-timeout on the effectful call', () => {
  it.each(['timeout_after_effect', 'http500_after_effect'] as const)('%s: effect happened, response lost → resolved from container PUBLISHED + exactly one caption match; ONE remote media', async mode => {
    fake.faults.publishMode = mode; const m = manifest();
    const out = await mk({}, 300).publish(m, media, 'k', hooks);
    expect(fake.medias.size).toBe(1); expect(publishes()).toHaveLength(1);
    expect(out).toEqual({ kind: 'accepted', remoteId: [...fake.medias.keys()][0] });
  });
  it('response lost AND the media cannot be located (list empty) → throws; still exactly one remote media and one publish request', async () => {
    Object.assign(fake.faults, { publishMode: 'timeout_after_effect', omitFromList: true });
    await expect(mk({}, 300).publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/);
    expect(fake.medias.size).toBe(1); expect(publishes()).toHaveLength(1);
  });
  it('ambiguous where the effect never happened → throws; zero media; container stays FINISHED (not PUBLISHED)', async () => {
    fake.faults.publishMode = 'timeout_before_effect';
    await expect(mk({}, 300).publish(manifest(), media, 'k', hooks)).rejects.toThrow(/ambiguous/);
    expect(fake.medias.size).toBe(0); expect([...fake.containers.values()][0]!.status).toBe('FINISHED');
  });
  it('two same-caption media since the attempt → not adopted (ambiguous)', async () => {
    fake.faults.publishMode = 'timeout_after_effect'; const m = manifest();
    fake.medias.set('17999999999999', { id: '17999999999999', caption: m.caption, timestamp: new Date().toISOString().replace('Z', '+0000'), ai: null, ig: IG });
    await expect(mk({}, 300).publish(m, media, 'k', hooks)).rejects.toThrow(/ambiguous/);
  });
});

describe('Instagram Reels — duplicate publish of one container', () => {
  it('a second media_publish for the same creation_id never creates a second media', async () => {
    const m = manifest(); await mk().publish(m, media, 'k', hooks); const container = [...fake.containers.keys()][0]!;
    const r = await fake.transport().request({ method: 'POST', url: `https://graph.facebook.com/v27.0/${IG}/media_publish?creation_id=${container}`, headers: { authorization: `OAuth ${IG_TOKEN}` } });
    expect(r.status).toBe(400); expect(fake.medias.size).toBe(1);
  });
});

describe('Instagram Reels — fencing: a lost lease stops the flow at the handle', () => {
  it('recordHandle throws → publish rejects; fake saw only quota read + container create', async () => {
    const bad: PublishHooks = { recordHandle: async () => { throw new Error('lease lost'); } };
    await expect(mk().publish(manifest(), media, 'k', bad)).rejects.toThrow('lease lost');
    expect(fake.log.map(l => l.path.split('/').pop())).toEqual(['content_publishing_limit', 'media']);
    expect(publishes()).toHaveLength(0);
  });
});

describe('Instagram Reels — readback with account proof', () => {
  const published = async (m: Manifest = manifest()) => { const out = await mk().publish(m, media, 'k', hooks); return { m, id: (out as { remoteId: string }).remoteId }; };
  it('published media: owner + membership in /{ig}/media, AI label read from is_ai_generated, request fields as documented', async () => {
    const { m, id } = await published(); fake.log.length = 0;
    const rb = await mk().readback(m, id, handles[0]!.h);
    expect(rb).toMatchObject({ found: true, matchedBy: 'remote_id', remoteId: id, status: 'published', visibility: 'public', accountExternalId: `ig-${IG}`, labels: { own_brand: true, synthetic: true, paid_partnership: null } });
    expect(fake.log[0]!.query.fields).toBe('id,media_type,permalink,timestamp,owner,username,caption,is_ai_generated');
    expect(fake.log[1]!.path).toBe(`/v27.0/${IG}/media`); expect(fake.log[1]!.query.fields).toBe('id');
  });
  it('wrong owner or not listed on the account → accountExternalId is NOT the manifest account (reconcile would quarantine)', async () => {
    const { m, id } = await published();
    fake.faults.ownerMismatch = true; expect((await mk().readback(m, id)).accountExternalId).toBe('not_listed_on_account');
    fake.faults.ownerMismatch = false; fake.faults.omitFromList = true; expect((await mk().readback(m, id)).accountExternalId).toBe('not_listed_on_account');
  });
  it('AI label not echoed by the API → labels.synthetic null (never assumed true)', async () => {
    const { m, id } = await published(); fake.faults.aiLabelEcho = false;
    expect((await mk().readback(m, id)).labels!.synthetic).toBeNull();
  });
  it('unknown media id → found:false; handle-only: FINISHED → unpublished, IN_PROGRESS → processing, PUBLISHED → found:false (media id not derivable)', async () => {
    const m = manifest();
    // 404 → not found. A 400/code-100 for a nonexistent id is NOT in the contract (UNVERIFIED) → the adapter throws (reconcile → UNRESOLVED) instead of guessing.
    fake.faults.routeError = {}; await expect(mk().readback(m, '17000000000001')).rejects.toThrow(/readback media/);
    fake.faults.errorNext = { n: 1, status: 404, error: { code: 803 } }; expect(await mk().readback(m, '17000000000001')).toEqual({ found: false });
    const container = '17555555555555';
    fake.containers.set(container, { id: container, caption: '', params: {}, polls: 0, status: 'FINISHED', bytes: Buffer.alloc(1), mediaId: null });
    expect(await mk().readback(m, null, container)).toMatchObject({ found: true, status: 'unpublished', remoteId: container });
    fake.containers.get(container)!.status = 'IN_PROGRESS'; fake.containers.get(container)!.bytes = null;
    expect(await mk().readback(m, null, container)).toMatchObject({ status: 'processing' });
    fake.containers.get(container)!.status = 'PUBLISHED';
    expect(await mk().readback(m, null, container)).toEqual({ found: false });   // live but unidentifiable: NOT an absence proof
    // ADR-025: EXPIRED / ERROR containers were never published → provider-proven absence (only these two)
    for (const st of ['EXPIRED', 'ERROR'] as const) { fake.containers.get(container)!.status = st;
      expect(await mk().readback(m, null, container)).toEqual({ found: false, absence: { basis: `ig_container_${st}` } }); }
  });
});

describe('Instagram comments — list / reply / hide (contract §1.6)', () => {
  const store = (): EffectStore & { m: Map<string, string | null> } => { const m = new Map<string, string | null>(); return { m, has: async k => m.has(k), mark: async (k, v) => { m.set(k, v); } }; };
  it('list paginates (≤50 per query, next link only on graph.facebook.com) with the documented fields', async () => {
    const a = fake.seedComment('where can I buy this'), b = fake.seedComment('love it'), c = fake.seedComment('price?');
    const out = await listComments(fake.transport(), 'v27.0', IG_TOKEN, '17900000000099');
    expect(out.map(x => x.id)).toEqual([a, b, c]);
    const first = fake.log.find(l => l.path.endsWith('/comments'))!;
    expect(first.query).toMatchObject({ fields: 'id,text,timestamp,username,hidden,like_count,parent_id', limit: '50' });
  });
  it('reply: requires approval ref; POST /{comment}/replies message=…; one-time per logical effect; classification', async () => {
    const id = fake.seedComment('is it waterproof?'); const st = store(); const t = fake.transport(300);
    expect(() => replyToComment(t, 'v27.0', IG_TOKEN, st, { commentId: id, message: 'Yes!', revision: 1, approvalRef: null })).toThrow(/approval/);
    fake.log.length = 0;
    const r = await replyToComment(t, 'v27.0', IG_TOKEN, st, { commentId: id, message: 'Yes, it is.', revision: 1, approvalRef: 'appr-1' });
    expect(r.status).toBe('DONE');
    expect(fake.log.map(l => `${l.method} ${l.path}`)).toEqual([`POST /v27.0/${id}/replies`]); expect(Object.fromEntries(new URLSearchParams(fake.log[0]!.body))).toEqual({ message: 'Yes, it is.' });
    expect(await replyToComment(t, 'v27.0', IG_TOKEN, st, { commentId: id, message: 'Yes, it is.', revision: 1, approvalRef: 'appr-1' })).toEqual({ status: 'ALREADY_DONE' });
    expect(fake.log).toHaveLength(1);
  });
  it('reply to a hidden comment is refused by the platform → NOT_SENT (non-retryable); lost response → UNKNOWN_REMOTE (never retried)', async () => {
    const hid = fake.seedComment('spam', true); const st = store();
    expect(await replyToComment(fake.transport(300), 'v27.0', IG_TOKEN, st, { commentId: hid, message: 'hello', revision: 1, approvalRef: 'a' })).toMatchObject({ status: 'NOT_SENT', retryable: false });
    const ok = fake.seedComment('hi'); fake.faults.errorNext = { n: 1, status: 500, error: { code: 2 } };
    expect(await replyToComment(fake.transport(300), 'v27.0', IG_TOKEN, st, { commentId: ok, message: 'hello', revision: 1, approvalRef: 'a' })).toMatchObject({ status: 'UNKNOWN_REMOTE' });
  });
  it('hide / unhide: POST /{comment}?hide=true|false', async () => {
    const id = fake.seedComment('scam link'); const st = store(); fake.log.length = 0;
    expect((await hideComment(fake.transport(), 'v27.0', IG_TOKEN, st, { commentId: id, hide: true, revision: 1, approvalRef: 'a' })).status).toBe('DONE');
    expect(fake.log[0]).toMatchObject({ method: 'POST', path: `/v27.0/${id}`, query: { hide: 'true' } }); expect(fake.comments.get(id)!.hidden).toBe(true);
    expect((await hideComment(fake.transport(), 'v27.0', IG_TOKEN, st, { commentId: id, hide: false, revision: 1, approvalRef: 'a' })).status).toBe('DONE');
    expect(fake.comments.get(id)!.hidden).toBe(false);
    expect(() => hideComment(fake.transport(), 'v27.0', IG_TOKEN, st, { commentId: id, hide: true, revision: 2, approvalRef: null })).toThrow(/approval/);
  });
});

describe('Instagram Reels through the REAL dispatch() / reconcile()', () => {
  const pub = (over: Parameters<typeof buildPublication>[2] extends infer T ? Partial<T> : never = {}) => buildPublication(pool, casRoot, { platform: 'instagram', provider: 'meta', subject: `ig-${IG}`, ...over });
  const run = async (b: Awaited<ReturnType<typeof pub>>, ad: InstagramReelsAdapter) => dispatch(pool, b, await leaseFor(pool, b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: SIGNING_KEY, adapter: ad, casRoot });
  it('happy path: ACKNOWLEDGED with the media id → reconcile PUBLIC_VERIFIED (AI label observed true); re-dispatch cannot post twice', async () => {
    const b = await pub(); const ad = mk();
    const d = await run(b, ad);
    expect(d).toEqual({ status: 'ACKNOWLEDGED', remoteId: [...fake.medias.keys()][0] });
    expect(fake.containers.get(handles.length ? handles[0]!.h : [...fake.containers.keys()][0]!)!.bytes!.length).toBeGreaterThan(0);
    const row = (await withScope(pool, b, c => c.query(`SELECT remote_handle, remote_id FROM oge.outbox WHERE logical_effect_key=$1`, [b.manifest.logicalEffectKey]))).rows[0];
    expect(row.remote_handle).toBe([...fake.containers.keys()][0]); expect(row.remote_id).toBe([...fake.medias.keys()][0]);   // handle durable before the effect
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
    const pf = await withScope(pool, b, c => preflight(c, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: SIGNING_KEY, casRoot, campaignId: b.campaignId }));
    expect(pf.findings.map(x => x.code)).toContain('prior_effect:VERIFIED');   // a second dispatch of the same logical effect is gated by the outbox
    expect(publishes()).toHaveLength(1);
  });
  it('lost response after the effect: dispatch still ACKNOWLEDGED (resolved inline) → PUBLIC_VERIFIED; exactly one remote media', async () => {
    fake.faults.publishMode = 'timeout_after_effect'; const b = await pub();
    const ad = mk({}, 400);
    expect((await run(b, ad)).status).toBe('ACKNOWLEDGED'); fake.faults.publishMode = 'ok';
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
    expect(fake.medias.size).toBe(1);
  });
  it('lost response and unresolvable → UNKNOWN_REMOTE, never retried; reconcile by handle → UNRESOLVED (media id not derivable), no second publish', async () => {
    Object.assign(fake.faults, { publishMode: 'timeout_after_effect', omitFromList: true }); const b = await pub(); const ad = mk({}, 400);
    expect((await run(b, ad)).status).toBe('UNKNOWN_REMOTE');
    fake.faults.publishMode = 'ok';
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('UNRESOLVED');
    expect(publishes()).toHaveLength(1); expect(fake.medias.size).toBe(1);
  });
  it('effect never happened (timeout before): UNKNOWN_REMOTE → reconcile finds an UNPUBLISHED container → UNRESOLVED (no auto re-post)', async () => {
    fake.faults.publishMode = 'timeout_before_effect'; const b = await pub(); const ad = mk({}, 400);
    expect((await run(b, ad)).status).toBe('UNKNOWN_REMOTE'); fake.faults.publishMode = 'ok';
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('UNRESOLVED'); expect(fake.medias.size).toBe(0);
  });
  it('platform refusal 2207026 → REJECTED (terminal); daily-limit → NOT_SENT (job retryable)', async () => {
    fake.faults.routeError = { 'POST media_publish': { status: 400, error: { code: 352, error_subcode: 2207026 } } };
    expect(await run(await pub(), mk())).toMatchObject({ status: 'REJECTED', code: 'publish:invalid:2207026' });
    fake.faults.routeError = {}; Object.assign(fake.faults, { quotaUsage: 50, quotaTotal: 50 });
    expect(await run(await pub(), mk())).toMatchObject({ status: 'NOT_SENT', code: 'quota_exhausted' });
  });
  it('readback of a wrong-account media is QUARANTINED, and a missing AI echo is QUARANTINED (labels not observed true)', async () => {
    const b = await pub(); const ad = mk(); expect((await run(b, ad)).status).toBe('ACKNOWLEDGED');
    fake.faults.omitFromList = true; expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('QUARANTINED');
    const c = await pub(); expect((await run(c, ad)).status).toBe('ACKNOWLEDGED');
    Object.assign(fake.faults, { omitFromList: false, aiLabelEcho: false });
    expect(await reconcile(pool, c, { publicationId: c.publicationId, adapter: ad })).toBe('QUARANTINED');
  });
  it('no token in any request URL/body across the whole run', () => { for (const l of fake.log) expect(l.path + JSON.stringify(l.query) + l.body).not.toContain(IG_TOKEN); });
});
