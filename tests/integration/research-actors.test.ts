/** Actor discovery, evaluation harness and operator-gated adoption (fake Apify over HTTP, real PG incl. the 0023 adoption triggers). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { getAccount } from '../../guardian/budgets/ledger.js';
import { startFakeApify, type FakeApify } from '../fixtures/fake-apify.js';
import { setupTenant } from '../fixtures/fake-apify-setup.js';
import { ApifyClient, createTransport } from '../../integrations/apify/client.js';
import type { RunDeps } from '../../integrations/apify/research-run.js';
import { FIELD_SPECS, normalizeTikTokVideo } from '../../integrations/apify/mappings.js';
import { analyzeInputSchema, discoverActors } from '../../engines/deep-research/actor-discovery.js';
import { approveDecision, computeMetrics, decide, DEFAULT_THRESHOLDS, evaluateCandidate } from '../../engines/deep-research/actor-evaluation.js';

let pool: Pool; let fake: FakeApify;
beforeAll(async () => {
  pool = appPool(8); fake = await startFakeApify();
  const b = { kind: 'tiktok_posts' as const, pollsToFinish: 2, pricePerItemUsd: 0.001 };
  fake.addActor({ id: 'clockworks/tiktok-scraper', title: 'TikTok Scraper', pricingModel: 'FREE', behavior: b });
  fake.addActor({ id: 'paidco/tiktok-pro-scraper', title: 'TikTok Pro Scraper', pricingModel: 'PAY_PER_EVENT', pricePerUnitUsd: 0.001, behavior: b });
  fake.addActor({ id: 'badco/tiktok-zero-scraper', title: 'TikTok zero-fill scraper', pricingModel: 'FREE', behavior: { ...b, zeroFillMissing: true } });
  fake.addActor({ id: 'badco/tiktok-renamed-scraper', title: 'TikTok renamed scraper', pricingModel: 'FREE', behavior: { ...b, renameFields: { playCount: 'plays', diggCount: 'likes' } } });
  fake.addActor({ id: 'badco/tiktok-broken-scraper', title: 'TikTok broken scraper', pricingModel: 'FREE', behavior: { ...b, outcome: 'FAILED' }, stats: { total: 100, failed: 60 } });
  fake.addActor({ id: 'badco/tiktok-pricey-scraper', title: 'TikTok pricey scraper', pricingModel: 'FREE', behavior: { ...b, pricePerItemUsd: 0.5 } });
  fake.addActor({ id: 'badco/tiktok-cookie-scraper', title: 'TikTok cookie scraper', pricingModel: 'FREE', behavior: b, inputSchema: { type: 'object', properties: { profiles: { type: 'array' }, cookies: { type: 'array' } }, required: ['profiles', 'cookies'] } });
  fake.addActor({ id: 'streamers/youtube-scraper', title: 'YouTube Scraper', pricingModel: 'FREE', behavior: { kind: 'youtube_posts', pollsToFinish: 2, pricePerItemUsd: 0.001 }, inputSchema: { type: 'object', properties: { channels: { type: 'array' } }, required: ['channels'] } });
});
afterAll(async () => { await fake.close(); await pool.end(); });
const client = () => new ApifyClient({ baseUrl: fake.base, http: createTransport({ token: fake.token, allowLoopback: true }), sleep: async () => undefined });
const deps = (): RunDeps => ({ pool, client: client(), usageRereadDelayMs: 0, sleep: async () => undefined });
const tt = { normalize: normalizeTikTokVideo, spec: FIELD_SPECS['clockworks/tiktok-scraper']! };
async function discover(t: { tenantId: string }, search: string) { return (await discoverActors(pool, t.tenantId, client(), { search })).candidates; }

describe('discovery', () => {
  it('searches the store, reads detail + build input schema, records pricing/platform/flags in the candidate registry (no runs)', async () => {
    const t = await setupTenant(pool, 'disc'); const starts = fake.runStarts.length;
    const c = await discover(t, 'tiktok'); const by = Object.fromEntries(c.map(x => [x.actorId, x]));
    expect(Object.keys(by)).toEqual(expect.arrayContaining(['clockworks/tiktok-scraper', 'paidco/tiktok-pro-scraper', 'badco/tiktok-cookie-scraper']));
    expect(by['clockworks/tiktok-scraper']).toMatchObject({ storePricingModel: 'FREE', mappedPricingModel: 'COMPUTE', platforms: ['tiktok'], inputFlags: { loginRequired: false } });
    expect(by['paidco/tiktok-pro-scraper']).toMatchObject({ storePricingModel: 'PAY_PER_EVENT', mappedPricingModel: 'PAY_PER_EVENT', pricePerUnitUsd: 0.001 });
    expect(by['badco/tiktok-cookie-scraper']!.inputFlags).toMatchObject({ loginRequired: true, requiresCookies: true });
    expect(by['clockworks/tiktok-scraper']!.latestBuildId).toMatch(/^b_/);
    const row = (await withScope(pool, t, c2 => c2.query(`SELECT input_schema, stats FROM oge.actor_candidates WHERE actor_id='clockworks/tiktok-scraper'`))).rows[0];
    expect(row.input_schema.required).toEqual(['profiles']); expect(row.stats.runs30d).toBe(100);
    expect(fake.runStarts.length).toBe(starts);
    expect((await discover(t, 'tiktok')).length).toBe(c.length);                             // re-discovery upserts, no duplicates
    expect((await withScope(pool, t, c2 => c2.query(`SELECT count(*)::int n FROM oge.actor_candidates`))).rows[0].n).toBe(c.length);
    expect(analyzeInputSchema({ properties: { sessionId: {}, startUrls: {} } }).loginRequired).toBe(false);   // optional session is not "required login"
  });
});

describe('pure metrics + decision rule', () => {
  const good = { storePricingModel: 'FREE', platforms: ['tiktok'], inputFlags: { loginRequired: false } };
  const m = (o: Partial<ReturnType<typeof computeMetrics>> = {}) => ({ items: 17, valid: 17, quarantined: 0, coverage: 1, missingFields: [], nullZero: { ok: true, impossibleZeros: 0, fieldsAllZero: [], sentinelNegatives: 0, stringNumbers: 0 }, duplicateRate: 0.05, costUsd: 0.02, costPerValidUsd: 0.001, latencyMs: 5000, failureRate: 0.02, runOutcome: 'ok', ...o });
  it('free + authorized + passing -> adopt; every failed threshold rejects with its reason', () => {
    expect(decide(good, m(), DEFAULT_THRESHOLDS, ['tiktok']).outcome).toBe('adopt');
    const cases: Array<[Partial<ReturnType<typeof m>>, RegExp]> = [[{ coverage: 0.6 }, /schema_coverage/], [{ missingFields: ['views'] }, /missing_required_fields/], [{ nullZero: { ok: false, impossibleZeros: 3, fieldsAllZero: [], sentinelNegatives: 0, stringNumbers: 0 } }, /null_vs_zero/],
      [{ duplicateRate: 0.5 }, /duplicate_rate/], [{ costPerValidUsd: 0.5 }, /cost_per_valid/], [{ costPerValidUsd: null }, /cost_not_measurable/], [{ failureRate: 0.9 }, /failure_rate/], [{ latencyMs: 9e9 }, /latency/], [{ valid: 2 }, /valid_records/], [{ runOutcome: 'timed_out', failureRate: 1 }, /run_timed_out/]];
    for (const [o, rx] of cases) { const d = decide(good, m(o), DEFAULT_THRESHOLDS, ['tiktok']); expect(d.outcome).toBe('reject'); expect(d.failures.join(' ')).toMatch(rx); }
  });
  it('paid / unknown pricing / scope-expanding can never be "adopt"', () => {
    expect(decide({ ...good, storePricingModel: 'PAY_PER_EVENT' }, m(), DEFAULT_THRESHOLDS, ['tiktok'])).toMatchObject({ outcome: 'needs_approval', paid: true });
    expect(decide({ ...good, storePricingModel: 'unknown' }, m(), DEFAULT_THRESHOLDS, ['tiktok']).outcome).toBe('needs_approval');
    expect(decide(good, m(), DEFAULT_THRESHOLDS, ['instagram'])).toMatchObject({ outcome: 'needs_approval', scopeExpanding: true });
    expect(decide({ ...good, platforms: [] }, m(), DEFAULT_THRESHOLDS, ['tiktok']).scopeExpanding).toBe(true);
    expect(decide({ ...good, inputFlags: { loginRequired: true } }, null, DEFAULT_THRESHOLDS, ['tiktok']).outcome).toBe('reject');
  });
  it('computeMetrics: duplicate rate, cost per valid, null-vs-zero on a zero-filling sample', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: `73000000000${i % 8}`, text: 'x', createTimeISO: '2026-11-27T00:00:00Z', webVideoUrl: 'https://www.tiktok.com/@a/video/1', authorMeta: { name: 'a' }, playCount: 0, diggCount: 5, commentCount: 1, musicMeta: { musicId: 's' }, hashtags: [] }));
    const r = computeMetrics({ items, ...tt, costUsd: 0.08, latencyMs: 1, runOutcome: 'ok', stats30d: { runs: 10, failed: 1 } });
    expect(r.duplicateRate).toBeCloseTo(0.2, 6); expect(r.costPerValidUsd).toBeCloseTo(0.08 / 8, 6); expect(r.nullZero.ok).toBe(false); expect(r.nullZero.impossibleZeros).toBe(10); expect(r.failureRate).toBeCloseTo(0.1, 6);
  });
});

describe('evaluation on a bounded sample against the fake', () => {
  async function setup(label: string) { const t = await setupTenant(pool, label); return { t, leaf: t.brands[0]!.leaf }; }
  const ev = async (s: Awaited<ReturnType<typeof setup>>, actor: string, extra: Partial<Parameters<typeof evaluateCandidate>[2]> = {}, search = 'tiktok') => {
    const c = (await discover(s.t, search)).find(x => x.actorId === actor)!;
    return evaluateCandidate(deps(), s.t.tenantId, { candidateId: c.id, sampleInput: { profiles: [`ev${Math.random().toString(36).slice(2, 7)}`] }, leafAccountId: s.leaf, authorizedPlatforms: ['tiktok'], ...tt, ...extra });
  };
  const status = async (s: Awaited<ReturnType<typeof setup>>, actor: string) => (await withScope(pool, s.t, c => c.query(`SELECT status FROM oge.actor_registry WHERE actor_id=$1`, [actor]))).rows[0]?.status;

  it('good free actor in authorized scope is auto-adopted with measured metrics + settled sample cost', async () => {
    const s = await setup('e1'); const r = await ev(s, 'clockworks/tiktok-scraper');
    expect(r.decision).toMatchObject({ outcome: 'adopt', paid: false, scopeExpanding: false });
    expect(r.metrics).toMatchObject({ items: 17, valid: 17, coverage: 1, runOutcome: 'ok' }); expect(r.metrics!.nullZero.ok).toBe(true);
    expect(r.metrics!.duplicateRate).toBeCloseTo(1 / 17, 6); expect(r.metrics!.costPerValidUsd!).toBeGreaterThan(0); expect(r.metrics!.latencyMs).not.toBeNull();
    expect(await status(s, 'clockworks/tiktok-scraper')).toBe('ADOPTED');
    expect((await getAccount(pool, { tenantId: s.t.tenantId }, s.leaf))!.reservedMinor).toBe(0);
    const stored = (await withScope(pool, s.t, c => c.query(`SELECT passed, metrics->>'coverage' cov FROM oge.actor_evaluations WHERE id=$1`, [r.evaluationId]))).rows[0]; expect(stored).toEqual({ passed: true, cov: '1' });
  });
  it('bad actors are rejected with the measured reason: zero-filled counts, renamed fields, failing runs, cost per valid record', async () => {
    const s = await setup('e2');
    const z = await ev(s, 'badco/tiktok-zero-scraper', tt); expect(z.decision.outcome).toBe('reject'); expect(z.decision.failures.join()).toMatch(/null_vs_zero_violation/); expect(z.metrics!.nullZero.impossibleZeros).toBeGreaterThan(0);
    const rn = await ev(s, 'badco/tiktok-renamed-scraper', tt); expect(rn.decision.outcome).toBe('reject'); expect(rn.decision.failures.join()).toMatch(/missing_required_fields:.*views/); expect(rn.metrics!.coverage).toBeLessThan(1);
    const br = await ev(s, 'badco/tiktok-broken-scraper', tt); expect(br.decision.failures.join()).toMatch(/run_actor_failed/); expect(br.metrics!.failureRate).toBe(1);
    const pr = await ev(s, 'badco/tiktok-pricey-scraper', tt); expect(pr.decision.failures.join()).toMatch(/cost_per_valid/);
    for (const a of ['badco/tiktok-zero-scraper', 'badco/tiktok-renamed-scraper', 'badco/tiktok-broken-scraper', 'badco/tiktok-pricey-scraper']) expect(await status(s, a)).toBe('REJECTED');
    expect((await getAccount(pool, { tenantId: s.t.tenantId }, s.leaf))!.reservedMinor).toBe(0);     // every evaluation settled its reservation
  });
  it('credentialed actors are rejected WITHOUT any run or spend', async () => {
    const s = await setup('e3'); const starts = fake.runStarts.length; const settledBefore = (await getAccount(pool, { tenantId: s.t.tenantId }, s.leaf))!.settledMinor;
    const r = await ev(s, 'badco/tiktok-cookie-scraper', tt); expect(r.decision.failures).toContain('requires_credentials_or_login'); expect(r.actorRunId).toBeNull();
    expect(fake.runStarts.length).toBe(starts); expect((await getAccount(pool, { tenantId: s.t.tenantId }, s.leaf))!.settledMinor).toBe(settledBefore);
  });
  it('PAID adoption always needs operator approval: not adoptable by any write path until approved; brand sessions cannot approve', async () => {
    const s = await setup('e4'); const r = await ev(s, 'paidco/tiktok-pro-scraper', tt);
    expect(r.decision).toMatchObject({ outcome: 'needs_approval', paid: true }); expect(await status(s, 'paidco/tiktok-pro-scraper')).toBe('EVALUATING');
    await expect(withScope(pool, s.t, c => c.query(`UPDATE oge.actor_registry SET status='ADOPTED' WHERE id=$1`, [r.registryId]))).rejects.toThrow(/adoption requires/);   // even a tenant session
    const brand = { tenantId: s.t.tenantId, brandId: s.t.brands[0]!.brandId };
    const n = await withScope(pool, brand, c => c.query(`UPDATE oge.actor_decisions SET status='APPROVED', approved_by='sneaky', approved_at=now() WHERE id=$1`, [r.decisionId])); expect(n.rowCount).toBe(0);
    await expect(withScope(pool, s.t, c => c.query(`INSERT INTO oge.actor_decisions(tenant_id, candidate_id, evaluation_id, registry_id, outcome, paid, scope_expanding, reasons, decided_by)
      SELECT tenant_id, candidate_id, evaluation_id, registry_id, 'adopt', false, false, '["forged"]', 'x' FROM oge.actor_decisions WHERE id=$1`, [r.decisionId]))).rejects.toThrow(/cannot be adopted without operator approval/);   // a forged "free" decision for a paid actor
    expect(await status(s, 'paidco/tiktok-pro-scraper')).toBe('EVALUATING');
    // the worker's own tenant session (oge_app) can no longer approve a paid Actor (re-audit C1 residual, 0027)
    await expect(approveDecision(pool, s.t.tenantId, r.decisionId, 'worker')).rejects.toThrow(/oge_operator/);
    const op = operatorPool(1);
    try {
      expect(await approveDecision(op, s.t.tenantId, r.decisionId, 'operator:suat')).toEqual({ status: 'APPROVED' });
      expect(await status(s, 'paidco/tiktok-pro-scraper')).toBe('ADOPTED');
      await expect(approveDecision(op, s.t.tenantId, r.decisionId, 'operator:suat')).rejects.toThrow(/not pending/);   // not re-approvable
    } finally { await op.end(); }
  });
  it('scope-expanding (unauthorized platform) is needs_approval even when free; a denied decision stays unadopted', async () => {
    const s = await setup('e5'); const yt = { normalize: (await import('../../integrations/apify/mappings.js')).normalizeYouTubeShort, spec: FIELD_SPECS['streamers/youtube-scraper']!, sampleInput: { channels: ['chanA'] } };
    const r = await ev(s, 'streamers/youtube-scraper', yt, 'youtube');
    expect(r.decision).toMatchObject({ outcome: 'needs_approval', paid: false, scopeExpanding: true }); expect(r.metrics).toMatchObject({ valid: 8, runOutcome: 'ok' });
    { const op = operatorPool(1); try { await approveDecision(op, s.t.tenantId, r.decisionId, 'operator:suat', 'deny'); } finally { await op.end(); } }   // deny is an operator act too
    expect(await status(s, 'streamers/youtube-scraper')).toBe('REJECTED');
  });
});
