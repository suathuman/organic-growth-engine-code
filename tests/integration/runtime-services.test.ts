/**
 * Runtime services through the production Runner / buildRuntime: commerce_reconcile (Shopify admin sync, per-store isolation, auth → human task),
 * the closed-loop planner on 5 brands (3 eligible, slots < eligible) (fair slot allocation, per-brand budgets, decisions from MEASURED outcomes), the insight readers' null≠0 contract,
 * the LaunchAgent template (rendered, never installed), health file + graceful shutdown, and the registration invariants.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { Runner } from '../../apps/worker/runner.js';
import { buildRuntime } from '../../apps/worker/launch/registry.js';
import { FakeShopifyAdmin } from '../fakes/fake-shopify-admin.js';
import { ShopifyAdminClient, type AdminOrderFull } from '../../integrations/shopify/admin-client.js';
import { makeStore } from '../helpers/commerce.js';
import { setupWorld, runtimeDeps, seedPublish, until, jobCounts } from '../helpers/runtime-world.js';
import { designExperiment, startExperiment } from '../../engines/learning/experiments.js';
import { createAccount } from '../../guardian/budgets/ledger.js';
import { normalizeIgInsights } from '../../engines/analytics/instagram-insights.js';
import { youtubeInsightReader, normalizeYtStatistics } from '../../engines/analytics/youtube-insights.js';
import { tiktokInsightReader } from '../../engines/analytics/tiktok-insights.js';
import { InsightError } from '../../engines/analytics/insight-types.js';
import { renderLaunchAgent, writeLaunchAgent } from '../../apps/worker/launch/launchagent.js';
import { readHealth } from '../../apps/worker/launch/health.js';
import { EXTERNAL_KINDS } from '../../apps/worker/diagnosis.js';

const pools: Pool[] = []; const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c().catch(() => undefined); });
afterAll(async () => { for (const p of pools) await p.end(); });
const off = { 'generation-1m': 3_600_000, 'production-tick': 3_600_000, 'analytics-15m': 3_600_000, 'storage-15m': 3_600_000, 'diagnose-5m': 3_600_000, 'reconcile-15m': 3_600_000 };
const money = (a: string) => ({ shopMoney: { amount: a, currencyCode: 'USD' } });
const order = (num: number): AdminOrderFull => ({ id: `gid://shopify/Order/${num}`, name: `#${num}`, createdAt: '2026-11-20T09:00:00Z', updatedAt: '2026-11-20T10:00:00Z', cancelledAt: null, test: false, displayFinancialStatus: 'PAID', currencyCode: 'USD', presentmentCurrencyCode: 'USD',
  totalPriceSet: money('100.00'), totalRefundedSet: money('0.00'), totalTaxSet: money('8.00'), totalShippingPriceSet: money('5.00'), discountCodes: [], customerJourneySummary: null,
  lineItems: { nodes: [{ id: `gid://shopify/LineItem/${num}1`, quantity: 2, originalUnitPriceSet: money('46.00'), variant: { id: 'gid://shopify/ProductVariant/777', sku: 'S', product: { id: 'gid://shopify/Product/55' } } }] }, refunds: [], transactions: [] } as unknown as AdminOrderFull);

describe('commerce_reconcile', () => {
  it('syncs each store with ITS Keychain token; one store with a bad token opens a human task and does not block the other; second run is idempotent', async () => {
    const pool = appPool(8); pools.push(pool); const s = await setupWorld(pool, { brandCount: 2, label: 'rt-shop' }); closers.push(() => s.close());
    const fake = new FakeShopifyAdmin('shpat_good_' + randomUUID().replace(/-/g, '')); await fake.start(); closers.push(() => fake.stop());
    const [A, B] = s.w.brands as [typeof s.w.brands[0], typeof s.w.brands[0]]; const stA = await makeStore(pool, A.scope, 'USD', 'ra'); const stB = await makeStore(pool, B.scope, 'USD', 'rb');
    fake.orders = [order(8_100_001), order(8_100_002), order(8_100_003)];
    const TOK = fake.token;
    s.secrets.set(`keychain:oge/shopify/${stA.shop}/admin`, TOK); s.secrets.set(`keychain:oge/shopify/${stB.shop}/admin`, 'shpat_wrong_token_value_xxxxxxxx');
    const rt = await buildRuntime(pool, runtimeDeps(s, { planner: { everyMs: 3_600_000, policy: { maxBriefsPerTick: 0 } }, scheduleOverrides: { ...off, 'planner-30m': 3_600_000, 'commerce-30m': 1000 },
      commerce: { clientFor: st => new ShopifyAdminClient({ shopDomain: st.shopDomain, apiVersion: st.apiVersion, token: () => st.token, loopbackEndpointForTests: fake.url, sleep: async () => undefined }) } }));
    const r = new Runner(pool, rt.runnerOptions); const run = r.run(); closers.push(async () => { r.stop(); await run; });
    const cnt = (b: typeof A) => withScope(pool, b.scope, c => c.query(`SELECT count(*)::int n FROM oge.orders`)).then(x => x.rows[0].n as number);
    await until(async () => (await cnt(A)) === 3, 30_000, async () => ({ jobs: await jobCounts(pool, s.w.tenantId) }));
    await until(async () => (await withScope(pool, s.w.tenant, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='shopify_token_invalid'`))).rows[0].n === 1, 20_000);
    expect(await cnt(B)).toBe(0); await new Promise(x => setTimeout(x, 2500)); expect(await cnt(A)).toBe(3);              // later ticks do not duplicate
    expect((await withScope(pool, s.w.tenant, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='commerce_reconcile' AND state='SUCCEEDED'`))).rows[0].n).toBeGreaterThanOrEqual(2);
  }, 90_000);
});

describe('closed-loop planner on 5 brands (3 eligible, slots < eligible) (planner_tick via the Runner; brief_draft is not registered, so enqueued briefs stay visible)', () => {
  it('deals slots round-robin within per-brand budgets, records blocked reasons, enqueues research once, and decides from measured outcomes', async () => {
    const pool = appPool(10); pools.push(pool); const s = await setupWorld(pool, { brandCount: 5, label: 'rt-plan', platforms: ['instagram', 'youtube'], accountAgeDays: 45 }); closers.push(() => s.close()); const T = s.w.tenant;   // slot dealing needs 2 briefs/day: warmed-up (45-day) accounts; WARM-01 caps younger ones at 1/day
    // setup: 5 brands + a sixth brand with a poor budget handled by limits below; brand 4 has no insight; brand 3 has a tiny generation budget
    const [b0, b1, b2, b3, b4] = s.w.brands as [typeof s.w.brands[0], typeof s.w.brands[0], typeof s.w.brands[0], typeof s.w.brands[0], typeof s.w.brands[0]];
    await withScope(pool, b4.scope, c => c.query(`UPDATE oge.research_insights SET status='retracted'`));
    await withScope(pool, T, c => c.query(`UPDATE oge.budget_accounts SET limit_minor=reserved_minor+settled_minor+10 WHERE id=$1`, [b3.leafGen]));
    // measured outcomes for brand 0: YouTube beats Instagram on 48h views; a concluded posting-window experiment where the ALT window won
    const mk = async (platform: 'instagram' | 'youtube', views: number[]) => { for (const [i, v] of views.entries()) { const r = await seedPublish(pool, s, b0, { tag: `m-${platform}-${i}`, enqueueJob: false, ...(platform === 'youtube' && { platform }) });
      const remote = `m${platform}${i}${randomUUID().slice(0, 6)}`.replace(/[^A-Za-z0-9]/g, '');
      await withScope(pool, T, c => c.query(`UPDATE oge.publications SET state='PUBLIC_VERIFIED', remote_id=$2, verified_at=now() - interval '5 days' WHERE id=$1`, [r.publicationId, remote]));
      await withScope(pool, T, c => c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value) VALUES ($1,$2,$3,now() - interval '3 days','views',$4,$5)`, [T.tenantId, platform, remote, `${platform}:test@age=48h`, v])); } };
    await mk('instagram', [100, 120]); await mk('youtube', [900, 1100]);
    const exp = await designExperiment(pool, b0.scope, { hypothesis: 'Posting window alt vs control changes 48h views', variable: 'posting_window', arms: ['w1830d180', 'w1215d180'], controlArm: 'w1830d180', primaryMetric: 'views_48h', minUnitsPerArm: 5, createdBy: 'seed' });
    await startExperiment(pool, b0.scope, exp); await withScope(pool, b0.scope, c => c.query(`UPDATE oge.experiments SET status='concluded', decision='treatment_better', concluded_at=now() WHERE id=$1`, [exp]));
    const rt = await buildRuntime(pool, runtimeDeps(s, { cycle: undefined, planner: { everyMs: 1500, policy: { maxBriefsPerTick: 2, perBrandMaxBriefsPerDay: 10, perBrandMaxOpenBriefs: 2 } }, scheduleOverrides: { ...off, 'planner-30m': 1500, 'commerce-30m': 3_600_000 } }));
    expect(rt.handlers.brief_draft).toBeUndefined();
    const r = new Runner(pool, rt.runnerOptions); const run = r.run(); closers.push(async () => { r.stop(); await run; });
    const queued = (b: typeof b0) => withScope(pool, b.scope, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='brief_draft'`)).then(x => x.rows[0].n as number);
    const samples: number[][] = [];
    await until(async () => { const c = await Promise.all([b0, b1, b2].map(queued)); samples.push(c); return c.every(n => n >= 1); }, 30_000, async () => ({ counts: await Promise.all([b0, b1, b2, b3, b4].map(queued)), plans: await Promise.all([b0, b1, b2, b3, b4].map(async b => (await withScope(pool, b.scope, c => c.query(`SELECT detail->'blockedBy' AS bl, detail->'slots' AS sl FROM oge.audit_events WHERE action='plan.next_cycle' ORDER BY id DESC LIMIT 1`))).rows[0])) }));
    await until(async () => (await Promise.all([b0, b1, b2].map(queued))).every(n => n === 2), 30_000);        // 2 slots per tick for 3 eligible brands
    for (const c of samples) if (c.every(n => n < 2)) expect(Math.max(...c) - Math.min(...c)).toBeLessThanOrEqual(1);   // fairness: nobody is served twice while another eligible brand has none
    const counts = await Promise.all([b0, b1, b2, b3, b4].map(queued)); expect(counts).toEqual([2, 2, 2, 0, 0]);
    const reasons = async (b: typeof b0) => (await withScope(pool, b.scope, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='plan.next_cycle' ORDER BY id DESC LIMIT 1`))).rows[0].detail;
    expect((await reasons(b3)).blockedBy.some((x: string) => x.startsWith('generation_budget_low'))).toBe(true); expect((await reasons(b4)).blockedBy).toContain('needs_research');
    expect((await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='research_plan'`))).rows[0].n).toBe(1);        // one research job per period for the brand without insights
    const p0 = await reasons(b0); expect(p0.platform.platform).toBe('youtube'); expect(p0.platform.basis).toMatch(/exploit/); expect(p0.platform.scores.youtube).toBeGreaterThan(p0.platform.scores.instagram);
    expect(p0.windows.US ?? Object.values(p0.windows)[0]).toMatchObject({ hh: 12, mm: 15 }); expect(JSON.stringify(p0.windows)).toContain(exp);                // the winning ALT arm is now the brand's window, citing the experiment
    expect(p0.evidence.snapshotIds.length).toBeGreaterThan(0);
    // per-brand budget isolation: rich brands' spending never changed the poor brand's account
    expect((await withScope(pool, T, c => c.query(`SELECT reserved_minor::int r FROM oge.budget_accounts WHERE id=$1`, [b3.leafGen]))).rows[0].r).toBeLessThanOrEqual(0 + 0);
  }, 90_000);
});

describe('insight readers: null is never 0', () => {
  it('Instagram / YouTube / TikTok normalisers and errors', async () => {
    expect(normalizeIgInsights([{ name: 'views', values: [{ value: 50 }] }], 'v27.0').map(x => [x.metric, x.value, x.nullReason]).filter(x => ['views', 'likes'].includes(x[0] as string))).toEqual([['views', 50, null], ['likes', null, 'not_exposed']]);
    expect(normalizeYtStatistics({ viewCount: '1200', commentCount: '0' }).map(x => [x.metric, x.value, x.nullReason])).toEqual([['views', 1200, null], ['likes', null, 'not_exposed_or_hidden'], ['comments', 0, null]]);   // hidden likes ≠ 0, real 0 stays 0
    const http = (status: number, json: unknown) => ({ request: async () => ({ status, headers: {}, body: Buffer.alloc(0), json }) });
    await expect(youtubeInsightReader(http(401, { error: { errors: [{ reason: 'authError' }] } })).read('t', 'abcdefghijk')).rejects.toMatchObject({ klass: 'auth', retryable: false });
    await expect(youtubeInsightReader(http(200, { items: [] })).read('t', 'abcdefghijk')).rejects.toBeInstanceOf(InsightError);
    expect((await tiktokInsightReader(http(200, { data: { videos: [{ id: 'other', view_count: 5 }], has_more: false }, error: { code: 'ok' } })).read('t', 'pub:1')).every(x => x.value === null && x.nullReason === 'not_in_public_list')).toBe(true);
    expect((await tiktokInsightReader(http(200, { data: { videos: [{ id: 'pub~1', view_count: 7, like_count: 1, comment_count: 0, share_count: 2 }], has_more: false }, error: { code: 'ok' } })).read('t', 'pub:1')).map(x => x.value)).toEqual([7, 1, 0, 2]);
    await expect(tiktokInsightReader(http(429, { error: { code: 'rate_limit_exceeded' } })).read('t', 'x')).rejects.toMatchObject({ klass: 'rate_limit', retryable: true });
  });
});

describe('supervision: LaunchAgent template, health file, graceful shutdown, registration invariants', () => {
  it('renders a plist without secrets, writes it only where told (never installs, never overwrites)', () => {
    const o = { tenantId: randomUUID(), codeDir: '/opt/oge/code', nodeBin: '/usr/local/bin/node', runDir: '/opt/oge/run', logDir: '/opt/oge/logs', casRoot: '/opt/oge/media' };
    const x = renderLaunchAgent(o); expect(x).toContain('<key>KeepAlive</key>'); expect(x).toContain('<key>SuccessfulExit</key><false/>'); expect(x).toContain('<key>ExitTimeOut</key><integer>60</integer>'); expect(x).toContain(o.tenantId); expect(x).not.toMatch(/token|secret|password/i);
    expect(() => renderLaunchAgent({ ...o, extraEnv: { ANTHROPIC_API_KEY: 'x' } })).toThrow(/secret/); expect(() => renderLaunchAgent({ ...o, codeDir: 'relative' })).toThrow(/absolute/);
    const dir = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-la-')); const a = writeLaunchAgent(o, dir); const b = writeLaunchAgent(o, dir);
    expect(a.file).not.toBe(b.file); expect(fs.existsSync(a.file) && fs.existsSync(b.file)).toBe(true); expect(a.installHint).toMatch(/NOT INSTALLED/);
    expect(fs.existsSync(path.join(os.homedir(), 'Library/LaunchAgents', path.basename(a.file)))).toBe(false);
  });

  it('registers ALL handlers + schedules, no handler for external-principal kinds; Runner drains in-flight work on stop and writes health', async () => {
    const pool = appPool(6); pools.push(pool); const s = await setupWorld(pool, { brandCount: 1, label: 'rt-launch' }); closers.push(() => s.close()); const b = s.w.brands[0]!;
    const healthFile = path.join(s.tmp, 'worker.json'); const inner = s.factories['meta/instagram']!; let started = false;
    s.factories['meta/instagram'] = o => { const ad = inner(o); return { provider: ad.provider, readback: (...x: Parameters<typeof ad.readback>) => ad.readback(...x), async publish(...x: Parameters<typeof ad.publish>) { started = true; await new Promise(r => setTimeout(r, 800)); return ad.publish(...x); } }; };
    const rt = await buildRuntime(pool, runtimeDeps(s, { healthFile, planner: { everyMs: 3_600_000, policy: { maxBriefsPerTick: 0 } }, optionalDeps: { 'account-handlers': { oauth: {}, profileApi: {} } }, scheduleOverrides: { ...off, 'planner-30m': 3_600_000, 'commerce-30m': 3_600_000, 'oauth-refresh-due': 3_600_000 } }));
    for (const k of ['publish', 'reconcile_publications', 'generation_tick', 'prompt_compile', 'generation_plan', 'edit_assemble', 'qa_independent', 'release_prepare', 'production_tick', 'analytics_collect', 'commerce_reconcile', 'planner_tick', 'diagnose_failures', 'kpi_snapshot', 'storage_health', 'brief_draft', 'learning_evaluate', 'oauth_refresh_due']) expect(rt.handlers[k], k).toBeTypeOf('function');
    for (const k of EXTERNAL_KINDS) expect(rt.handlers[k]).toBeUndefined();
    const kinds = new Set(rt.schedules.map(x => x.kind)); for (const k of ['kpi_snapshot', 'generation_tick', 'reconcile_publications', 'production_tick', 'analytics_collect', 'commerce_reconcile', 'planner_tick', 'diagnose_failures', 'learning_evaluate', 'oauth_refresh_due']) expect(kinds.has(k), k).toBe(true);
    expect(rt.info.optionalLoaded).toContain('account-handlers'); expect(rt.info.optionalAbsent).toContain('community-handlers');            // community needs its own deps from the composition root
    const rel = await seedPublish(pool, s, b, { tag: 'drain' });
    const r = new Runner(pool, rt.runnerOptions); const run = r.run();
    await until(async () => started, 30_000); r.stop(); await run;                                                                             // graceful: waits for the in-flight publish
    const job = (await withScope(pool, b.scope, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [rel.jobId]))).rows[0].state;
    expect(['WAIT_REMOTE', 'SUCCEEDED']).toContain(job); expect(b.ig.medias.size).toBe(1);                                                     // the effect completed AND was recorded
    const h = JSON.parse(fs.readFileSync(healthFile, 'utf8')); expect(h.stopping).toBe(true); expect(h.inFlight).toBe(0);
    expect(readHealth(healthFile, 60_000, Date.now() + 120_000).ok).toBe(false);                                                               // stale heartbeat is detected
  }, 60_000);
});
