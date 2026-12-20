/**
 * Higgsfield GenerationAdapter: contract tests against a fake over real HTTP, signed-webhook verification against an independent HMAC implementation,
 * and the REAL planGeneration → submitGeneration → pollGeneration path on PG + CAS. Literals from docs/research/provider-contracts-2026-11-28.md §4.
 * Evidence level: contract-tested against fakes (nothing live; no credentials, no spend).
 */
import { generationGuardian } from '../helpers/signers.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { approvedBrief } from '../helpers/chain.js';
import { createAccount, getAccount } from '../../guardian/budgets/ledger.js';
import { cancelGeneration, planGeneration, pollGeneration, reconcileUnknown, routeModel, submitGeneration, type GenerationRequest } from '../../engines/production/generation.js';
import { readVerified } from '../../infrastructure/storage/cas.js';
import { HiggsfieldAdapter, OutputExpiredError, memorySubmissions, type HiggsfieldOptions } from '../../integrations/higgsfield/adapter.js';
import { CAPABILITY_TABLE_VERSION, MODEL_TABLE } from '../../integrations/higgsfield/models.js';
import { verifyHiggsfieldWebhook } from '../../integrations/higgsfield/webhook.js';
import { CDN_HOST, HF_ID, HF_SECRET, UP_HOST, startFakeHiggsfield, type FakeHiggsfield } from '../fixtures/fake-higgsfield.js';

const SOUL = 'higgsfield-ai/soul/v2/standard', SEED = 'bytedance/seedance-2.5/reference-to-video', WAN = 'wan/v2.6/image-to-video';
let fake: FakeHiggsfield; let pool: Pool; let S: { tenantId: string; brandId: string }; let leaf = '';
const cas = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-adp-hf-cas-'));
const mk = (o: Partial<HiggsfieldOptions> = {}, timeoutMs = 1500) => new HiggsfieldAdapter(fake.transport(timeoutMs), { credentials: async () => ({ keyId: HF_ID, keySecret: HF_SECRET }), uploadHosts: [UP_HOST, CDN_HOST], outputHosts: [CDN_HOST], ...o });
const img = (p: Partial<GenerationRequest> = {}): GenerationRequest => ({ kind: 'image', prompt: `Studio product shot of a reactive jacket, macro texture ${crypto.randomUUID()}`, aspectRatio: '9:16', seed: 7, ...p });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);
const refSha = crypto.createHash('sha256').update(PNG).digest('hex');
const ref = { [refSha]: PNG };
const submits = () => fake.log.filter(l => l.method === 'POST' && l.host === 'api.higgsfield.ai' && l.path !== '/files/generate-upload-url' && !l.path.startsWith('/estimate/') && !l.path.includes('/cancel'));
const CREF = 'c'.repeat(64);

let BRIEF = '';
beforeAll(async () => {
  fake = await startFakeHiggsfield(); pool = appPool(4); S = await freshBrand(pool, 'hf'); BRIEF = await approvedBrief(pool, S);
  const now = new Date(Date.now() - 60_000), end = new Date(Date.now() + 86_400_000);
  const root = await createAccount(pool, { tenantId: S.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 10_000, periodStart: now, periodEnd: end });
  const prov = await createAccount(pool, { tenantId: S.tenantId }, { parentId: root, scopeKind: 'provider', scopeRef: 'higgsfield', currency: 'USD', limitMinor: 5_000, periodStart: now, periodEnd: end });
  leaf = await createAccount(pool, S, { parentId: prov, scopeKind: 'brand', scopeRef: S.brandId, currency: 'USD', limitMinor: 300, periodStart: now, periodEnd: end });
});
afterAll(async () => { await fake.close(); await pool.end(); });
beforeEach(() => { fake.reset(); fake.log.length = 0; for (const k of Object.keys(fake.faults)) delete (fake.faults as Record<string, unknown>)[k]; fake.faults.pollsToFinish = 2; });

describe('Higgsfield capability table (no model-list endpoint exists)', () => {
  it('versioned; rows cite the contract; verified models carry the documented parameters', async () => {
    expect(CAPABILITY_TABLE_VERSION).toBe('2026-11-28');
    for (const r of MODEL_TABLE) expect(r.source).toMatch(/contract §4\.3/);
    const caps = await mk().capabilities(); const by = (m: string) => caps.find(c => c.model === m)!;
    expect(by(SOUL)).toMatchObject({ provider: 'higgsfield', kind: 'image', status: 'available', supportsSeed: true, maxReferenceImages: 0, currency: 'USD', aspectRatios: ['9:16', '16:9', '4:3', '3:4', '1:1', '2:3', '3:2'] });
    expect(by(SEED)).toMatchObject({ kind: 'video', status: 'available', supportsSeed: false, maxReferenceImages: 30, aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'] });
    expect(by(SEED).durationsS).toEqual(Array.from({ length: 27 }, (_, i) => i + 4));
    expect(by(WAN)).toMatchObject({ status: 'unknown', aspectRatios: [] });                          // the schema has no aspect_ratio → none is invented
    for (const m of ['higgsfield-ai/soul/standard', 'kling-video/v2.5-turbo/pro/image-to-video', 'minimax/hailuo-2.3/standard/image-to-video']) expect(by(m).status).toBe('unknown');
    expect(caps.some(c => c.status === 'available' && c.model !== SOUL && c.model !== SEED)).toBe(false);   // nothing else is claimed available
  });
  it('routing excludes unknown models and unpriced models (cost fails closed)', async () => {
    const a = mk(); const caps = await a.capabilities();
    const probe: GenerationRequest = { kind: 'video', prompt: 'a reveal of the jacket in macro', aspectRatio: '9:16', durationS: 5, referenceSha256: [refSha] };
    let r = routeModel(caps, { kind: 'video', aspectRatio: '9:16', durationS: 5, referenceImages: 1, maxCostMinor: 100_000 }, probe);
    expect(r.model).toBeNull(); expect(r.rationale.rejected).toMatchObject({ [`higgsfield/${SEED}`]: 'cost', [`higgsfield/${WAN}`]: 'unknown' });   // not primed ⇒ unroutable
    await a.primeEstimates([{ model: SEED, request: probe }]);
    r = routeModel(await a.capabilities(), { kind: 'video', aspectRatio: '9:16', durationS: 5, referenceImages: 1, maxCostMinor: 100_000 }, probe);
    expect(r.model?.model).toBe(SEED); expect(r.rationale.rejected).toMatchObject({ [`higgsfield/${WAN}`]: 'unknown' });
  });
});

describe('Higgsfield cost via the estimate endpoint', () => {
  it('POST /estimate/{model} with the mapped params → {usd} → minor units rounded up; cached for the synchronous costMinor', async () => {
    const a = mk(); const q = img();
    expect(await a.estimate(SOUL, q)).toBe(10);
    expect(fake.log[0]).toMatchObject({ method: 'POST', host: 'api.higgsfield.ai', path: `/estimate/${SOUL}` });
    expect(fake.log[0]!.headers.authorization).toBe(`Key ${HF_ID}:${HF_SECRET}`); expect(JSON.parse(fake.log[0]!.body)).toEqual({ prompt: q.prompt, aspect_ratio: '9:16', seed: 7 });
    expect((await a.capabilities()).find(c => c.model === SOUL)!.costMinor(img({ prompt: 'another prompt, same price class' }))).toBe(10);
    for (const [usd, minor] of [['0.01', 1], ['0.10', 10], ['0.29', 29], ['1.2', 120], ['0', 0]] as const) { fake.faults.usd = usd; expect(await a.estimate(SOUL, q)).toBe(minor); }
  });
  it('estimate failure → throws and the model stays unpriced', async () => {
    const a = mk(); fake.faults.estimateError = true; await expect(a.estimate(SOUL, img())).rejects.toThrow(/estimate/);
    expect((await a.capabilities()).find(c => c.model === SOUL)!.costMinor(img())).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('Higgsfield submit — exact request shapes (contract §4.2/§4.4)', () => {
  it('soul: POST /<endpoint-id>, Authorization: Key id:secret, Idempotency-Key = clientRef, body fields as documented', async () => {
    const r = await mk().submit(SOUL, img({ extra: { resolution: '1080p' } }), {}, CREF);
    expect(r).toEqual({ kind: 'accepted', remoteId: [...fake.jobs.keys()][0] });
    const s = fake.log[0]!;
    expect(s).toMatchObject({ method: 'POST', host: 'api.higgsfield.ai', path: `/${SOUL}`, query: {} });
    expect(s.headers).toMatchObject({ authorization: `Key ${HF_ID}:${HF_SECRET}`, 'content-type': 'application/json', 'idempotency-key': CREF });
    expect(Object.keys(JSON.parse(s.body)).sort()).toEqual(['aspect_ratio', 'prompt', 'resolution', 'seed']); expect(JSON.parse(s.body)).toMatchObject({ aspect_ratio: '9:16', seed: 7, resolution: '1080p' });
    expect([...fake.jobs.values()][0]!.key).toBe(CREF);
  });
  it('hf_webhook query (https only, url-encoded)', async () => {
    await mk({ webhookUrl: 'https://hooks.example.com/hf?x=1&y=2' }).submit(SOUL, img(), {}, 'w'.repeat(64));
    expect(fake.log[0]!.query).toEqual({ hf_webhook: 'https://hooks.example.com/hf?x=1&y=2' }); expect(fake.log[0]!.path).toBe(`/${SOUL}`);
    fake.log.length = 0; expect(await mk({ webhookUrl: 'http://insecure.example.com/hf' }).submit(SOUL, img(), {}, 'x'.repeat(64))).toMatchObject({ kind: 'not_sent', code: 'webhook_must_be_https' }); expect(fake.log).toHaveLength(0);
  });
  it('seedance with references: upload-url → PUT (only the issued headers, NO Higgsfield credentials) → public URLs in image_urls; no seed; additionalProperties=false respected', async () => {
    const q: GenerationRequest = { kind: 'video', prompt: 'a slow reveal of the jacket texture in macro', aspectRatio: '9:16', durationS: 5, referenceSha256: [refSha, refSha], extra: { resolution: '720p', generate_audio: false } };
    const r = await mk().submit(SEED, q, ref, CREF);
    expect(r.kind).toBe('accepted');
    expect(fake.log.map(l => `${l.method} ${l.host}${l.path.replace(/[0-9a-f]{10}$/, '<id>')}`)).toEqual([
      'POST api.higgsfield.ai/files/generate-upload-url', `PUT ${UP_HOST}/put/<id>`, 'POST api.higgsfield.ai/files/generate-upload-url', `PUT ${UP_HOST}/put/<id>`, `POST api.higgsfield.ai/${SEED}`]);
    expect(JSON.parse(fake.log[0]!.body)).toEqual({ content_type: 'image/png' });
    const put = fake.log[1]!; expect(put.headers.authorization).toBeUndefined(); expect(put.headers).toMatchObject({ 'content-type': 'image/png' }); expect(put.headers['x-signed-token']).toMatch(/^sig-/); expect(put.bytes).toBe(PNG.length);
    const body = JSON.parse(fake.log[4]!.body);
    expect(body).toEqual({ prompt: q.prompt, image_urls: [expect.stringMatching(new RegExp(`^https://${CDN_HOST}/ref/[0-9a-f]{10}$`)), expect.stringMatching(/^https:\/\/cdn\./)], duration: 5, aspect_ratio: '9:16', resolution: '720p', generate_audio: false });
    expect(body).not.toHaveProperty('seed');
  });
  it.each([
    ['unknown extra key', SOUL, { extra: { foo: 1 } }, 'unsupported_extra:foo'], ['negative prompt', SOUL, { negativePrompt: 'blurry' }, 'negative_prompt_unsupported'],
    ['soul seed below range', SOUL, { seed: 0 }, 'seed_unsupported_or_out_of_range'], ['soul seed above range', SOUL, { seed: 1_000_001 }, 'seed_unsupported_or_out_of_range'],
    ['end frame', SOUL, { endFrameSha256: 'a'.repeat(64) }, 'end_frame_unsupported'], ['model not verified (wan)', WAN, {}, 'model_not_verified'], ['model not in table', 'foo/bar', {}, 'model_unknown'],
  ])('refused before any request: %s', async (_n, model, over, code) => {
    expect(await mk().submit(model, img(over as Partial<GenerationRequest>), {}, CREF)).toEqual({ kind: 'rejected', code }); expect(fake.log).toHaveLength(0);
  });
  it('seedance: seed unsupported, reference required, reference of unknown type, no upload hosts configured, invalid idempotency key', async () => {
    const v = (p: Partial<GenerationRequest> = {}): GenerationRequest => ({ kind: 'video', prompt: 'a slow reveal of the jacket', aspectRatio: '9:16', durationS: 5, ...p });
    expect(await mk().submit(SEED, v({ seed: 5 }), {}, CREF)).toEqual({ kind: 'rejected', code: 'seed_unsupported_or_out_of_range' });
    expect(await mk().submit(SEED, v(), {}, CREF)).toEqual({ kind: 'rejected', code: 'reference_required' });
    expect(await mk().submit(SEED, v({ referenceSha256: ['f'.repeat(64)] }), { ['f'.repeat(64)]: Buffer.from('not an image at all, really') }, CREF)).toEqual({ kind: 'rejected', code: 'reference_type_unsupported' });
    expect(await mk({ uploadHosts: [] }).submit(SEED, v({ referenceSha256: [refSha] }), ref, CREF)).toMatchObject({ kind: 'not_sent', code: 'upload_hosts_not_configured' });
    expect(await mk().submit(SOUL, img(), {}, 'has space')).toEqual({ kind: 'rejected', code: 'idempotency_key_invalid' }); expect(await mk().submit(SOUL, img(), {}, '')).toEqual({ kind: 'rejected', code: 'idempotency_key_invalid' });
    expect(fake.log).toHaveLength(0);
  });
  it('upload failure → not_sent (pre-effect); the submit POST is never made', async () => {
    const q: GenerationRequest = { kind: 'video', prompt: 'a slow reveal of the jacket', aspectRatio: '9:16', durationS: 5, referenceSha256: [refSha] };
    fake.faults.authExpired = true; expect(await mk().submit(SEED, q, ref, CREF)).toMatchObject({ kind: 'not_sent', code: 'auth', retryable: false }); expect(submits()).toHaveLength(0);
  });
});

describe('Higgsfield submit — outcome classification (contract §4.6) and idempotency (§4.4)', () => {
  it.each([
    ['429 account_queue_full + Retry-After', { rateLimitNext: 1, retryAfterS: 7 }, { kind: 'not_sent', code: 'rate_limited:account_queue_full', retryable: true, retryAfterMs: 7000 }],
    ['429 with retry_after_seconds in the body only', { rateLimitNext: 1, retryAfterS: 9, useBodyRetryAfter: true }, { kind: 'not_sent', retryable: true, retryAfterMs: 9000 }],
    ['401 invalid credentials', { authExpired: true }, { kind: 'not_sent', code: 'auth', retryable: false }],
    ['403 insufficient balance', { noBalance: true }, { kind: 'not_sent', code: 'insufficient_balance', retryable: false }],
    ['403 disabled key (Cache-Control: no-store)', { keyDisabled: true }, { kind: 'not_sent', code: 'key_disabled_or_expired', retryable: false }],
    ['423 model temporarily blocked', { modelBlocked: true }, { kind: 'not_sent', code: 'model_temporarily_blocked', retryable: true }],
    ['404 model not found / no access', { modelMissing: true }, { kind: 'rejected', code: 'model_not_found_or_no_access' }],
  ])('%s', async (_n, f, want) => {
    Object.assign(fake.faults, f); expect(await mk().submit(SOUL, img(), {}, CREF)).toMatchObject(want); expect(fake.jobs.size).toBe(0);
  });
  it('400 → rejected invalid_input', async () => { expect(await mk().submit(SOUL, img({ prompt: 'BAD400 prompt for testing' }), {}, CREF)).toEqual({ kind: 'rejected', code: 'invalid_input' }); });
  it('same key + same body → the ORIGINAL request_id, one job; same key + different params → 422 → rejected', async () => {
    const q = img(); const a = await mk().submit(SOUL, q, {}, CREF), b = await mk().submit(SOUL, q, {}, CREF);
    expect(a).toEqual(b); expect(fake.jobs.size).toBe(1);
    expect(await mk().submit(SOUL, img({ seed: 8 }), {}, CREF)).toEqual({ kind: 'rejected', code: 'validation_or_idempotency_conflict' }); expect(fake.jobs.size).toBe(1);
  });
  it.each([['accept-then-503', { createThen503: 1 }, 1], ['accept-then-hang', { createThenHang: 1 }, 1], ['hang before create', { hangBeforeCreate: 1 }, 0]] as const)('%s → THROWS (ambiguous), never a guess; remote jobs created: %i', async (_n, f, created) => {
    Object.assign(fake.faults, f); await expect(mk({}, 300).submit(SOUL, img(), {}, CREF)).rejects.toThrow();
    expect(fake.jobs.size).toBe(created);
  });
  it('credentials unavailable / URL blocked by the transport → provably pre-send → not_sent (NOT ambiguous)', async () => {
    expect(await mk({ credentials: async () => { throw new Error('keychain locked'); } }).submit(SOUL, img(), {}, CREF)).toEqual({ kind: 'not_sent', code: 'credentials_unavailable', retryable: false });
    const blocked = { request: async () => { throw new Error('blocked outbound url: host_not_allowlisted'); } };
    expect(await new HiggsfieldAdapter(blocked, { credentials: async () => ({ keyId: 'a', keySecret: 'b' }), outputHosts: [] }).submit(SOUL, img(), {}, CREF)).toEqual({ kind: 'not_sent', code: 'blocked_url', retryable: false });
    expect(fake.log).toHaveLength(0);
  });
  it('estimate endpoint is a named, switchable UNVERIFIED option; manual prices still route', async () => {
    const a = mk({ useEstimateEndpoint: false }); await expect(a.estimate(SOUL, img())).rejects.toThrow(/disabled/); expect(fake.log).toHaveLength(0);
    a.setEstimate(SOUL, img(), 12); expect((await a.capabilities()).find(c => c.model === SOUL)!.costMinor(img())).toBe(12);
    await mk({ estimatePlaceholderUrl: 'https://owned.example.com/ref.png' }).estimate(SEED, { kind: 'video', prompt: 'reveal of the jacket', aspectRatio: '9:16', durationS: 5, referenceSha256: [refSha] });
    expect(JSON.parse(fake.log[0]!.body).image_urls[0]).toMatch(/^https:\/\/owned\.example\.com\/ref\.png/);
  });
  it('2xx without request_id → throws (ambiguous)', async () => {
    const t = { request: async () => ({ status: 200, headers: {}, body: Buffer.from('{}'), json: {} }) };
    await expect(new HiggsfieldAdapter(t, { credentials: async () => ({ keyId: 'a', keySecret: 'b' }), outputHosts: [] }).submit(SOUL, img(), {}, CREF)).rejects.toThrow(/ambiguous/);
  });
  it('credentials never appear in a URL or body, or in thrown error text', async () => {
    fake.faults.createThen503 = 1; let msg = ''; try { await mk().submit(SOUL, img(), {}, CREF); } catch (e) { msg = String(e); }
    for (const l of fake.log) expect(l.path + JSON.stringify(l.query) + l.body).not.toContain(HF_SECRET); expect(msg).not.toContain(HF_SECRET);
  });
});

describe('Higgsfield findByClientRef — no lookup endpoint exists', () => {
  it('default: always "unknown" and makes ZERO requests', async () => {
    const subs = memorySubmissions(); const a = mk({ submissions: subs }); fake.faults.createThenHang = 1; await expect(mk({ submissions: subs }, 300).submit(SOUL, img(), {}, CREF)).rejects.toThrow();
    fake.log.length = 0; expect(await a.findByClientRef(CREF)).toBe('unknown'); expect(await a.findByClientRef('nope')).toBe('unknown'); expect(fake.log).toHaveLength(0);
  });
  it('opt-in replay after accept-then-hang: byte-identical body + same key → the ORIGINAL job (exactly one remote job)', async () => {
    const subs = memorySubmissions(); fake.faults.createThenHang = 1; await expect(mk({ submissions: subs }, 300).submit(SOUL, img(), {}, CREF)).rejects.toThrow();
    const first = [...fake.jobs.values()][0]!; fake.log.length = 0;
    expect(await mk({ submissions: subs, replay: { windowMs: 3_600_000 } }).findByClientRef(CREF)).toEqual({ remoteId: first.id });
    expect(fake.jobs.size).toBe(1); expect(fake.log).toHaveLength(1); expect(fake.log[0]!.headers['idempotency-key']).toBe(CREF);
  });
  it('opt-in replay when the original never reached the provider: creates exactly one job (documented side effect); expired window / unknown ref → "unknown", no request', async () => {
    const subs = memorySubmissions(); fake.faults.hangBeforeCreate = 1; await expect(mk({ submissions: subs }, 300).submit(SOUL, img(), {}, CREF)).rejects.toThrow(); expect(fake.jobs.size).toBe(0);
    const t0 = Date.now(); let t = t0; const a = mk({ submissions: subs, replay: { windowMs: 60_000 }, now: () => t });
    t = t0 + 61_000; fake.log.length = 0; expect(await a.findByClientRef(CREF)).toBe('unknown'); expect(await a.findByClientRef('missing')).toBe('unknown'); expect(fake.log).toHaveLength(0);
    t = t0 + 1000; const f = await a.findByClientRef(CREF); expect(f).toEqual({ remoteId: [...fake.jobs.keys()][0] }); expect(fake.jobs.size).toBe(1);
  });
  it('replay answering 5xx / auth error → "unknown" (never null)', async () => {
    const subs = memorySubmissions(); fake.faults.createThenHang = 1; await expect(mk({ submissions: subs }, 300).submit(SOUL, img(), {}, CREF)).rejects.toThrow();
    fake.faults.authExpired = true; expect(await mk({ submissions: subs, replay: { windowMs: 3_600_000 } }).findByClientRef(CREF)).toBe('unknown');
  });
});

describe('Higgsfield status / cancel / download', () => {
  const job = async (a: HiggsfieldAdapter, model = SOUL) => { const r = await a.submit(model, model === SOUL ? img() : { kind: 'video', prompt: 'reveal of the jacket', aspectRatio: '9:16', durationS: 5, referenceSha256: [refSha] }, ref, crypto.randomBytes(8).toString('hex')); return (r as { remoteId: string }).remoteId; };
  it('lifecycle mapping: queued → running → succeeded (images[].url, video.url) with expiry tracked; GET /requests/{id}/status', async () => {
    const a = mk(); const id = await job(a); fake.log.length = 0;
    expect(await a.status(id)).toEqual({ state: 'running' }); expect(fake.log[0]).toMatchObject({ method: 'GET', path: `/requests/${id}/status` });
    const s = await a.status(id); expect(s).toEqual({ state: 'succeeded', outputs: [{ url: `https://${CDN_HOST}/out/${id}`, mime: 'image/png' }] }); expect(s.costMinor).toBeUndefined();   // the status carries no cost
    const v = await job(a, SEED); await a.status(v); const vs = await a.status(v);
    expect(vs.outputs).toEqual([{ url: `https://${CDN_HOST}/out/${v}.mp4`, mime: 'video/mp4' }]);
    expect(await a.status('00000000-0000-4000-8000-000000000000')).toEqual({ state: 'not_found' }); expect(await a.status('not-a-uuid')).toEqual({ state: 'not_found' });
  });
  it('failed → failed(error); nsfw → failed("nsfw"); canceled → cancelled; a brand-new status is "queued"', async () => {
    const a = mk(); const id = await job(a); expect(fake.jobs.get(id)!.state).toBe('queued');
    fake.faults.failJobs = true; await a.status(id); expect(await a.status(id)).toEqual({ state: 'failed', error: 'generation_failed' });
    fake.faults.failJobs = false; fake.faults.nsfwJobs = true; const n = await job(a); await a.status(n); expect(await a.status(n)).toEqual({ state: 'failed', error: 'nsfw' });
    const c = await job(a); expect(await a.cancel(c)).toBe('cancelled'); expect(await a.status(c)).toEqual({ state: 'cancelled' });
  });
  it('cancel: 202 while queued; 400 once started → too_late; 404 → not_found; other → throws', async () => {
    const a = mk(); const id = await job(a); expect(await a.cancel(id)).toBe('cancelled'); expect(fake.log.at(-1)).toMatchObject({ method: 'POST', path: `/requests/${id}/cancel` });
    const s = await job(a); await a.status(s); expect(await a.cancel(s)).toBe('too_late');
    expect(await a.cancel('00000000-0000-4000-8000-000000000000')).toBe('not_found'); expect(await a.cancel('x')).toBe('not_found');
    fake.faults.authExpired = true; await expect(a.cancel(s)).rejects.toThrow(/cancel/);
  });
  it('7-day retention: completed with an expired expires_at → typed OutputExpiredError (NOT a failed state)', async () => {
    const a = mk(); const id = await job(a); await a.status(id); fake.faults.expiresAt = new Date(Date.now() - 1000).toISOString();
    await expect(a.status(id)).rejects.toBeInstanceOf(OutputExpiredError);
    fake.faults.expiresAt = new Date(Date.now() + 7 * 86400_000).toISOString(); const ok = await a.status(id); expect(ok.state).toBe('succeeded');
  });
  it('download: bytes with NO credentials; host allowlist; gone → OutputExpiredError; tracked expiry fires without a request', async () => {
    let t = Date.now(); const a = mk({ now: () => t }); const id = await job(a); await a.status(id); fake.faults.expiresAt = new Date(t + 5000).toISOString();
    const s = await a.status(id); const url = s.outputs![0]!.url; fake.log.length = 0;
    const b = await a.download(url); expect(b.subarray(0, 4).toString('hex')).toBe('89504e47'); expect(fake.log[0]!.headers.authorization).toBeUndefined(); expect(fake.log[0]!.host).toBe(CDN_HOST);
    await expect(mk().download('https://evil.example.com/x.png')).rejects.toThrow(/blocked/); await expect(mk().download('http://' + CDN_HOST + '/x')).rejects.toThrow(/blocked/);
    fake.faults.outputGone = true; await expect(mk().download(url)).rejects.toBeInstanceOf(OutputExpiredError); fake.faults.outputGone = false;
    t += 6000; fake.log.length = 0; await expect(a.download(url)).rejects.toBeInstanceOf(OutputExpiredError); expect(fake.log).toHaveLength(0);
    await expect(mk({ outputHosts: [] }).download(url)).rejects.toThrow(/blocked/);
  });
});

describe('Higgsfield webhook verification (Standard Webhooks, contract §4.5)', () => {
  const secretRaw = crypto.randomBytes(24); const secret = `whsec_${secretRaw.toString('base64')}`;
  const body = JSON.stringify({ request_id: 'r1', status: 'completed', error: null, expires_at: '2026-12-05T00:00:00Z', payload: { video: { url: 'https://cdn.example/x.mp4', content_type: 'video/mp4' } } });
  const sig = (id: string, ts: string, b: string, k = secretRaw) => `v1,${crypto.createHmac('sha256', k).update(`${id}.${ts}.${b}`).digest('base64')}`;
  const now = 1_800_000_000_000, ts = String(now / 1000);
  const hdr = (over: Record<string, string> = {}) => ({ 'webhook-id': 'msg_1', 'webhook-timestamp': ts, 'webhook-signature': sig('msg_1', ts, body), ...over });
  it('valid signature (independent HMAC over id.timestamp.body, base64-decoded secret without whsec_) → ok', () => {
    expect(verifyHiggsfieldWebhook({ secret, headers: hdr(), rawBody: body, nowMs: now })).toEqual({ ok: true, id: 'msg_1' });
    expect(verifyHiggsfieldWebhook({ secret, headers: Object.fromEntries(Object.entries(hdr()).map(([k, v]) => [k.toUpperCase(), v])), rawBody: Buffer.from(body), nowMs: now }).ok).toBe(true);
  });
  it.each([
    ['tampered body', () => ({ rawBody: body.replace('completed', 'failed'), headers: hdr() }), 'no_matching_signature'],
    ['wrong secret', () => ({ rawBody: body, headers: hdr({ 'webhook-signature': sig('msg_1', ts, body, crypto.randomBytes(24)) }) }), 'no_matching_signature'],
    ['signature for another id', () => ({ rawBody: body, headers: hdr({ 'webhook-signature': sig('msg_2', ts, body) }) }), 'no_matching_signature'],
    ['unsupported version only', () => ({ rawBody: body, headers: hdr({ 'webhook-signature': sig('msg_1', ts, body).replace('v1,', 'v2,') }) }), 'no_matching_signature'],
    ['legacy secret header only', () => ({ rawBody: body, headers: { 'x-webhook-secret-key': 'whatever' } }), 'missing_headers'],
    ['missing signature', () => ({ rawBody: body, headers: { 'webhook-id': 'msg_1', 'webhook-timestamp': ts } }), 'missing_headers'],
    ['non-numeric timestamp', () => ({ rawBody: body, headers: hdr({ 'webhook-timestamp': 'abc' }) }), 'bad_timestamp'],
    ['timestamp 6 minutes old', () => ({ rawBody: body, headers: hdr(), nowMs: now + 6 * 60_000 }), 'stale_timestamp'],
    ['timestamp 6 minutes in the future', () => ({ rawBody: body, headers: hdr(), nowMs: now - 6 * 60_000 }), 'stale_timestamp'],
  ])('rejects: %s', (_n, f, reason) => { const x = f() as { rawBody: string; headers: Record<string, string>; nowMs?: number }; expect(verifyHiggsfieldWebhook({ secret, headers: x.headers, rawBody: x.rawBody, nowMs: x.nowMs ?? now })).toEqual({ ok: false, reason }); });
  it('multiple signatures: any valid v1 matches; 5 minutes is inside the tolerance; replay of the same webhook-id is a duplicate; malformed secret is rejected', () => {
    const multi = hdr({ 'webhook-signature': `v1,${Buffer.alloc(32).toString('base64')} ${sig('msg_1', ts, body)}` });
    const seen = new Set<string>(); expect(verifyHiggsfieldWebhook({ secret, headers: multi, rawBody: body, nowMs: now + 5 * 60_000, seen }).ok).toBe(true);
    expect(verifyHiggsfieldWebhook({ secret, headers: multi, rawBody: body, nowMs: now, seen })).toEqual({ ok: false, reason: 'duplicate' });
    expect(verifyHiggsfieldWebhook({ secret: 'whsec_!!!', headers: hdr(), rawBody: body, nowMs: now })).toEqual({ ok: false, reason: 'bad_secret' });
  });
});

describe('Higgsfield through the REAL planGeneration → submitGeneration → pollGeneration', () => {
  const B = () => ({ tenantId: S.tenantId, brandId: S.brandId });
  const reqm = { kind: 'image' as const, aspectRatio: '9:16', referenceImages: 0, maxCostMinor: 100 };
  const refs = () => Buffer.alloc(0);
  const reserved = async () => (await getAccount(pool, B(), leaf))!.reservedMinor;
  const jobRow = async (id: string) => (await withScope(pool, B(), c => c.query(`SELECT * FROM oge.generation_jobs WHERE id=$1`, [id]))).rows[0];
  const planned = async (a: HiggsfieldAdapter, q = img()) => { await a.primeEstimates([{ model: SOUL, request: q }]); return planGeneration(pool, B(), { adapter: a, requirement: reqm, request: q, leafAccountId: leaf, briefId: BRIEF }); };
  it('happy path: estimate → reserve → submit (Idempotency-Key = job idempotency key) → poll → CAS output → settled', async () => {
    const a = mk(); const p = await planned(a);
    expect(p).toMatchObject({ status: 'PLANNED', model: SOUL, estimatedMinor: 10 }); expect(await reserved()).toBeGreaterThanOrEqual(10);
    const before = (await getAccount(pool, B(), leaf))!.settledMinor;
    const sub = await submitGeneration(pool, B(), p.jobId!, a, refs); expect(sub.status).toBe('SUBMITTED');
    expect((await jobRow(p.jobId!)).idempotency_key).toBe(submits()[0]!.headers['idempotency-key']);
    expect((await pollGeneration(pool, B(), p.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) })).status).toBe('RUNNING');
    const done = await pollGeneration(pool, B(), p.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) }); expect(done.status).toBe('SUCCEEDED');
    const out = (done as { outputs: { sha256: string; mime: string }[] }).outputs[0]!; expect(out.mime).toBe('image/png');
    expect(readVerified(S.tenantId, S.brandId, out.sha256, cas).subarray(0, 4).toString('hex')).toBe('89504e47');
    expect((await withScope(pool, B(), c => c.query(`SELECT origin, synthetic FROM oge.media_assets WHERE sha256=$1`, [out.sha256]))).rows[0]).toEqual({ origin: 'ai_generated', synthetic: true });
    expect((await getAccount(pool, B(), leaf))!.settledMinor).toBe(before + 10);
  });
  it('unpriced model is not routable: NO_ROUTE when no estimate was primed', async () => {
    const r = await planGeneration(pool, B(), { adapter: mk(), requirement: reqm, request: img(), leafAccountId: leaf, briefId: BRIEF });
    expect(r.status).toBe('NO_ROUTE');
  });
  it('429 account_queue_full → RETRY_LATER honouring Retry-After; no remote job; expired key → terminal FAILED', async () => {
    const a = mk(); const p = await planned(a); Object.assign(fake.faults, { rateLimitNext: 1, retryAfterS: 120 });
    expect(await submitGeneration(pool, B(), p.jobId!, a, refs)).toMatchObject({ status: 'RETRY_LATER', code: 'rate_limited:account_queue_full' });
    expect(+(await jobRow(p.jobId!)).not_before - Date.now()).toBeGreaterThan(100_000); expect(fake.jobs.size).toBe(0);
    const q = await planned(a); fake.faults.authExpired = true; expect(await submitGeneration(pool, B(), q.jobId!, a, refs)).toMatchObject({ status: 'FAILED', code: 'auth' });
  });
  it('ambiguous submit → UNKNOWN_REMOTE; reconcile: default adapter STILL_UNKNOWN (no resubmit); opt-in replay adapter FOUND the single remote job → polled to SUCCEEDED', async () => {
    const subs = memorySubmissions(); const a = mk({ submissions: subs }, 400); const p = await planned(a); fake.faults.createThenHang = 1;
    expect((await submitGeneration(pool, B(), p.jobId!, a, refs)).status).toBe('UNKNOWN_REMOTE'); expect((await submitGeneration(pool, B(), p.jobId!, a, refs)).status).toBe('NOT_SUBMITTABLE');
    const n = submits().length; expect(await reconcileUnknown(pool, B(), p.jobId!, a)).toBe('STILL_UNKNOWN'); expect(submits().length).toBe(n); expect((await jobRow(p.jobId!)).status).toBe('UNKNOWN_REMOTE');
    const r = mk({ submissions: subs, replay: { windowMs: 3_600_000 } }, 400); expect(await reconcileUnknown(pool, B(), p.jobId!, r)).toBe('FOUND');
    const key = (await jobRow(p.jobId!)).idempotency_key; expect([...fake.jobs.values()].filter(j => j.key === key)).toHaveLength(1);
    await pollGeneration(pool, B(), p.jobId!, r, { casRoot: cas, guardian: generationGuardian(r) }); expect((await pollGeneration(pool, B(), p.jobId!, r, { casRoot: cas, guardian: generationGuardian(r) })).status).toBe('SUCCEEDED');
  });
  it('moderation (nsfw) → FAILED and the reservation is released (nothing charged)', async () => {
    const a = mk(); const base = await reserved(); const p = await planned(a); await submitGeneration(pool, B(), p.jobId!, a, refs); fake.faults.nsfwJobs = true;
    await pollGeneration(pool, B(), p.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) }); expect((await pollGeneration(pool, B(), p.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) })).status).toBe('FAILED');
    expect((await jobRow(p.jobId!)).error).toBe('nsfw'); expect(await reserved()).toBe(base);
  });
  it('expired outputs → explicit OutputExpiredError; the paid job is NOT failed/released; once readable it completes', async () => {
    const a = mk(); const p = await planned(a); const base = await reserved(); await submitGeneration(pool, B(), p.jobId!, a, refs);
    await pollGeneration(pool, B(), p.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) }); fake.faults.expiresAt = new Date(Date.now() - 1000).toISOString();
    await expect(pollGeneration(pool, B(), p.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) })).rejects.toBeInstanceOf(OutputExpiredError);
    expect((await jobRow(p.jobId!)).status).toBe('RUNNING'); expect(await reserved()).toBe(base);
    fake.faults.expiresAt = undefined; expect((await pollGeneration(pool, B(), p.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) })).status).toBe('SUCCEEDED');
  });
  it('cancellation: queued → provider 202 → CANCELLED + released; started → TOO_LATE', async () => {
    const a = mk(); const base = await reserved(); const p = await planned(a); await submitGeneration(pool, B(), p.jobId!, a, refs);
    expect(await cancelGeneration(pool, B(), p.jobId!, a)).toBe('REQUESTED'); expect((await pollGeneration(pool, B(), p.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) })).status).toBe('CANCELLED'); expect(await reserved()).toBe(base);
    const q = await planned(a); await submitGeneration(pool, B(), q.jobId!, a, refs); await pollGeneration(pool, B(), q.jobId!, a, { casRoot: cas, guardian: generationGuardian(a) });
    expect(await cancelGeneration(pool, B(), q.jobId!, a)).toBe('TOO_LATE');
  });
});
