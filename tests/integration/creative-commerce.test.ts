/** Extensions 002–004 on real PG: product asset truth rules, creative briefs, Prompt Learning Lab promotion rules, KPIs. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asReviewer, freshBrand, operatorPool } from '../helpers/db.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { activate, bootstrapBaseline, createVersion, decideActivation, decideCanary, promoteToCanary, recordRun, retireOrRollback, startBenchmark } from '../../engines/creative-intelligence/prompt-lab.js';
import { kpis } from '../../engines/sales-attribution/kpi.js';
import { createAccount, reserve, settle, newIdempotencyKey } from '../../guardian/budgets/ledger.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import { REVIEWER, registerSigner } from '../helpers/signers.js';
import { ingest } from '../../infrastructure/queues/inbox.js';
import type { SceneSpec } from '../../engines/creative-intelligence/prompt-compiler.js';

let pool: Pool; let S: { tenantId: string; brandId: string }; let product = '';
const T = () => ({ tenantId: S.tenantId });
const sha = () => crypto.randomBytes(32).toString('hex');
const media = (synthetic: boolean, origin: string) => withScope(pool, S, c => c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,10,'image/jpeg','k',$4,$5) RETURNING id, sha256`, [S.tenantId, S.brandId, sha(), origin, synthetic]).then(r => r.rows[0]));
const asset = (mediaId: string, role: string, view = 'front', derived: string[] = [], gen: string | null = null) => withScope(pool, S, c => c.query(`INSERT INTO oge.product_assets(tenant_id, brand_id, product_id, product_revision, media_asset_id, role, view, derived_from, generator) VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8) RETURNING id`, [S.tenantId, S.brandId, product, mediaId, role, view, derived, gen]).then(r => r.rows[0].id as string));
beforeAll(async () => {
  pool = appPool(3); S = await freshBrand(pool, 'cc');
  product = await withScope(pool, S, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category) VALUES ($1,$2,'SKU-CC','Jacket','apparel') RETURNING id`, [S.tenantId, S.brandId]).then(r => r.rows[0].id));
});
afterAll(async () => { await pool.end(); });

describe('Product Asset Factory truth rules', () => {
  it('original evidence must be real media; synthetic derivatives must be flagged synthetic and derived from same-product assets', async () => {
    const real = await media(false, 'owned_footage'); const gen = await media(true, 'ai_generated');
    const orig = await asset(real.id, 'original_evidence');
    await expect(asset(gen.id, 'original_evidence')).rejects.toThrow(/must be real/);
    await expect(asset(real.id, 'synthetic_derivative', 'ghost_front', [orig], 'nano-banana')).rejects.toThrow(/flagged synthetic/);
    await expect(asset(gen.id, 'synthetic_derivative', 'ghost_front', [], 'x')).rejects.toThrow(/check constraint/);
    await expect(asset(gen.id, 'synthetic_derivative', 'ghost_front', [randomUUID()], 'x')).rejects.toThrow(/same product/);
    await expect(asset(gen.id, 'synthetic_derivative', 'ghost_front', [orig], 'route:higgsfield-image')).resolves.toBeDefined();
  });
  it('generated product details can never become product-claim evidence', async () => {
    const gen = await media(true, 'ai_generated');
    await expect(withScope(pool, S, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,'product_claim','asset',$3,'x','y','PASS',now()+interval '1 day')`, [S.tenantId, S.brandId, gen.sha256]))).rejects.toThrow(/synthetic media cannot be evidence/);
  });
});

describe('creative briefs (Extension 004)', () => {
  const brief = (over: Record<string, unknown> = {}) => withScope(pool, S, c => c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
    VALUES ($1,$2,$3,$4,$5::jsonb,'buyers 18-30','hero product',$6,'macro first second','one reveal','product visit',$7,'t') RETURNING id`,
    [S.tenantId, S.brandId, product, over.h ?? 'A texture macro in the first second raises 3-second hold', JSON.stringify(over.ev ?? [{ kind: 'corpus_record', ref: 'ai-moda#779' }]), over.geo ?? ['US'], over.pl ?? ['instagram']]).then(r => r.rows[0].id));
  it('hypothesis, evidence and markets are mandatory and validated; approved briefs are immutable', async () => {
    await expect(brief({ h: 'short' })).rejects.toThrow(/check constraint/);
    await expect(brief({ ev: [] })).rejects.toThrow(/check constraint/);
    await expect(brief({ ev: [{ kind: 'vibes', ref: 'x' }] })).rejects.toThrow(/known kind/);
    await expect(brief({ geo: ['ZZ'] })).rejects.toThrow(/unknown market/);
    await expect(brief({ pl: ['myspace'] })).rejects.toThrow(/check constraint/);
    await expect(brief({ ev: [{ kind: 'evidence_record', ref: randomUUID() }] })).rejects.toThrow(/not found/);           // DB-backed refs must resolve
    await expect(brief({ ev: [{ kind: 'corpus_record', ref: 'free text' }] })).rejects.toThrow(/corpus>#<message id/);
    const id = await brief();
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [id]))).rejects.toThrow(/operator/); // no self-approval
    // a tenant session of oge_app is NOT the operator any more (security review C1, 0025) — only the oge_operator role approves
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [id]))).rejects.toThrow(/operator/);
    { const op = operatorPool(1); try { await humanApproveBrief(op, T(), id, 'operator'); } finally { await op.end(); } }
    await expect(withScope(pool, S, c => c.query(`UPDATE oge.creative_briefs SET hypothesis=$2 WHERE id=$1`, [id, 'a different but long enough hypothesis']))).rejects.toThrow(/immutable/);
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.creative_briefs SET status='draft' WHERE id=$1`, [id]))).rejects.toThrow(/illegal brief status transition/); // no approved→draft→edit loop
  });
});

describe('Prompt Learning Lab', () => {
  const spec: SceneSpec = { schema: 'oge.scene.v1', task: 'image', intent: { objective: 'clean catalog front view' }, productCategory: 'fashion', subject: { kind: 'product', description: 'a knit cardigan' }, output: { aspect: '4:5' } };
  it('versions are compiled at creation, immutable, and follow the status path', async () => {
    const v1 = await createVersion(pool, T(), { family: `fam-${randomUUID().slice(0, 6)}`, spec, routeId: 'dry-run', sourceKind: 'original', rightsNote: 'own' });
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.prompt_versions SET scene_spec='{}' WHERE id=$1`, [v1.id]))).rejects.toThrow(/immutable/);
    await expect(activate(pool, T(), v1.id, { metric: 'views_per_post', minPosts: 1, tolerance: 0 })).rejects.toThrow(/activation_refused/);
    await expect(createVersion(pool, T(), { family: 'derived-x', spec, routeId: 'dry-run', sourceKind: 'derived_from_research', rightsNote: 'r' })).rejects.toThrow(/check constraint/); // research-derived needs source refs
    await expect(createVersion(pool, S, { family: 'brand-x', spec, routeId: 'dry-run', sourceKind: 'original', rightsNote: 'r' })).rejects.toThrow(/tenant_session_required/);
  });
  it('promotion uses only VERIFIED runs (registered outputs / attested QA), ledger-settled costs, uncertainty; activation only on DB-measured outcomes', async () => {
    await registerSigner(pool, S.tenantId, 'qa-reviewer');
    const fam = `fam-${randomUUID().slice(0, 6)}`;
    const base = await createVersion(pool, T(), { family: fam, spec, routeId: 'dry-run', sourceKind: 'original', rightsNote: 'own' });
    await bootstrapBaseline(pool, T(), base.id);
    const cand = await createVersion(pool, T(), { family: fam, spec: { ...spec, intent: { objective: 'clean catalog front view, macro texture' } }, routeId: 'dry-run', sourceKind: 'derived_from_research', sourceRefs: [{ kind: 'corpus_record', ref: 'ai-moda#779' }], rightsNote: 'mechanism only', parentId: base.id });
    await startBenchmark(pool, T(), cand.id);
    await expect(bootstrapBaseline(pool, T(), cand.id)).rejects.toThrow(/baseline_exists/);
    const now = new Date(), end = new Date(Date.now() + 86_400_000);
    const root = await createAccount(pool, T(), { parentId: null, scopeKind: 'overall', scopeRef: `lab-${randomUUID()}`, currency: 'USD', limitMinor: 100_000, periodStart: now, periodEnd: end });
    const paid = async (cents: number) => { const r = (await reserve(pool, T(), { leafAccountId: root, idempotencyKey: newIdempotencyKey(), amountMinor: cents, currency: 'USD' })).reservationId!; await settle(pool, T(), r, cents, `gen-${randomUUID()}`); return r; };
    const output = async () => (await media(true, 'ai_generated')).sha256 as string;
    const machine = async (id: string, score: number) => recordRun(pool, T(), { promptVersionId: id, kind: 'benchmark', provider: 'dry_run', modelVersion: 'm1', success: true, scores: { fidelity: score }, scoreSource: 'machine_metric', outputSha256: await output(), budgetReservationId: await paid(10) });
    const human = async (id: string, score: number, ok = true) => {
      const out = await output(); const until = new Date(Date.now() + 86_400_000);
      const att = attest({ tenantId: S.tenantId, brandId: S.brandId, kind: 'quality_independent', subjectRef: out, verdict: ok ? 'PASS' : 'FAIL', validUntil: until.toISOString(), verifiedBy: 'qa-reviewer' }, REVIEWER.privateKey);
      const ev = await asReviewer(S, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until, attestation) VALUES ($1,$2,'quality_independent','asset',$3,'review','qa-reviewer',$4,$5,$6) RETURNING id`, [S.tenantId, S.brandId, out, ok ? 'PASS' : 'FAIL', until, att]).then(r => r.rows[0].id));
      return recordRun(pool, T(), { promptVersionId: id, kind: 'benchmark', provider: 'dry_run', modelVersion: 'm1', success: ok, failureCategory: ok ? null : 'anatomy', scores: { fidelity: score }, scoreSource: 'human_review', outputSha256: out, evidenceId: ev, budgetReservationId: await paid(10) });
    };
    for (const s of [0.60, 0.62, 0.58, 0.61, 0.59, 0.60]) await machine(base.id, s);
    // caller-supplied numbers without lineage are ignored
    for (let i = 0; i < 6; i++) await recordRun(pool, T(), { promptVersionId: cand.id, kind: 'benchmark', provider: 'dry_run', modelVersion: 'm1', success: true, scores: { fidelity: 0.99 }, scoreSource: 'human_review', costMinor: 1, currency: 'USD' });
    const rule = { metric: 'fidelity', minRuns: 5, minImprovement: 0.05, maxCostIncrease: 0.2 };
    expect((await decideCanary(pool, T(), cand.id, rule)).reasons.join()).toMatch(/insufficient_verified_runs:0<5 \(unverified ignored: 6\)/);
    for (const s of [0.86, 0.88, 0.85, 0.87, 0.86, 0.88]) await human(cand.id, s);
    const d = await decideCanary(pool, T(), cand.id, rule);
    expect(d.reasons).toEqual([]); expect(d.candidate.verifiedRuns).toBe(6); expect(d.candidate.costVerified).toBe(true);
    await promoteToCanary(pool, T(), cand.id, rule);
    // activation: measured views of verified publications tagged with each version (no caller numbers)
    // posts carry their stratum in the manifest (product/account/platform/market); views observed 48 h after verification
    const post = async (vid: string, views: number, account = 'acct-A') => withScope(pool, S, async c => {
      const canon = JSON.stringify({ productId: product, accountId: account, platform: 'instagram', marketId: 'US' });
      const man = await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`, [S.tenantId, S.brandId, crypto.randomBytes(32).toString('hex'), canon, crypto.randomBytes(32).toString('hex')]).then(r => r.rows[0].id);
      const rid = `ig-${randomUUID().slice(0, 8)}`;
      await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, remote_id, prompt_version_id, verified_at) VALUES ($1,$2,$3,'PUBLIC_VERIFIED',$4,$5, now() - interval '50 hours')`, [S.tenantId, S.brandId, man, rid, vid]);
      return rid;
    }).then(rid => withScope(pool, T(), c => c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value) VALUES ($1,'instagram',$2,now() - interval '2 hours','views','ig:views',$3), ($1,'instagram',$2,now(),'views','ig:views',$4)`, [S.tenantId, rid, views, views * 10])));
    const orule = { metric: 'views_per_post' as const, minPosts: 2, tolerance: 0.1 };
    expect((await decideActivation(pool, T(), cand.id, orule)).reasons).toContain('insufficient_comparable_posts:0<2');
    await post(base.id, 10_000); await post(base.id, 12_000); await post(base.id, 11_000);
    // confounder: candidate posts only on ANOTHER account → never compared with the baseline's account
    await post(cand.id, 90_000, 'acct-B'); await post(cand.id, 95_000, 'acct-B'); await post(cand.id, 93_000, 'acct-B');
    expect((await decideActivation(pool, T(), cand.id, orule)).reasons).toContain('no_comparable_strata');
    await post(cand.id, 6_000); await post(cand.id, 7_000); await post(cand.id, 6_500);
    expect((await decideActivation(pool, T(), cand.id, orule)).reasons).toContain('outcome_worse:views_per_post');
    await post(cand.id, 300_000);                     // ONE viral outlier must not flip the decision (median, not mean)
    expect((await decideActivation(pool, T(), cand.id, orule)).reasons).toContain('outcome_worse:views_per_post');
    await post(cand.id, 30_000); await post(cand.id, 28_000); await post(cand.id, 31_000);   // a consistent improvement does
    const a = await decideActivation(pool, T(), cand.id, orule);
    expect(a.activate).toBe(true); expect(a.causal).toBe(false); expect(a.pooledRatio).toBeGreaterThan(1);
    expect(a.strata.find(s => s.stratum.includes('acct-B'))!.baseline.posts).toBe(0);  // the other account never counted
    await activate(pool, T(), cand.id, orule);
    const st = await withScope(pool, T(), c => c.query(`SELECT status FROM oge.prompt_versions WHERE family=$1 ORDER BY version`, [fam]).then(r => r.rows.map(x => x.status)));
    expect(st).toEqual(['retired', 'active']);
    await retireOrRollback(pool, T(), cand.id, 'rolled_back');
  }, 120_000);
});

describe('commercial KPIs (Extension 003)', () => {
  it('only verified-webhook orders count; test/cancelled excluded; refunds reduce net; profit null when costs unknown', async () => {
    const k = await freshBrand(pool, 'kpi'); const KT = { tenantId: k.tenantId };
    // orders are written by the tenant-level webhook pipeline (brand sessions cannot see the inbox, 0007)
    await expect(withScope(pool, KT, c => c.query(`INSERT INTO oge.orders(tenant_id, brand_id, store_ref, external_order_id, ordered_at, financial_status, is_test, currency, total_minor, source_inbox_id) VALUES ($1,$2,'s','hand-1',now(),'paid',false,'USD',5900,999999999)`, [k.tenantId, k.brandId]))).rejects.toThrow(/verified inbox event/);
    const now = new Date();
    const add = async (id: string, status: string, total: number, o: { refunded?: number; test?: boolean; cancelled?: boolean; costs?: boolean; daysAgo?: number; attributed?: boolean } = {}) => {
      const ib = (await ingest(pool, KT, { provider: 'shopify', providerAccountRef: 'shop', eventId: `ev-${id}`, topic: 'orders/paid', body: Buffer.from(JSON.stringify({ id, nonce: randomUUID() })) })).inboxId; // valid JSON: a quarantined (unparseable) event must never become an order
      await withScope(pool, KT, c => c.query(`INSERT INTO oge.orders(tenant_id, brand_id, store_ref, external_order_id, ordered_at, financial_status, cancelled_at, is_test, currency, total_minor, refunded_minor, cogs_minor, shipping_cost_minor, fees_minor, attributed_publication_id, source_inbox_id)
        VALUES ($1,$2,'shop',$3,$4,$5,$6,$7,'USD',$8,$9,$10,$11,$12,$13,$14)`, [k.tenantId, k.brandId, id, new Date(now.getTime() - (o.daysAgo ?? 0.1) * 86_400_000), status, o.cancelled ? now : null, o.test ?? false, total, o.refunded ?? 0,
        o.costs === false ? null : 2000, o.costs === false ? null : 500, o.costs === false ? null : 200, o.attributed ? randomUUID() : null, ib]));
    };
    await add('a', 'paid', 5900, { attributed: true }); await add('b', 'partially_refunded', 5900, { refunded: 1000 }); await add('c', 'paid', 5900, { test: true });
    await add('d', 'paid', 5900, { cancelled: true }); await add('e', 'refunded', 5900, { refunded: 5900, daysAgo: 3 }); await add('f', 'pending', 5900);
    const r = await kpis(pool, KT, now);
    const d1 = r.windows.find(w => w.window === '1d')!, d7 = r.windows.find(w => w.window === '7d')!;
    expect(d1).toMatchObject({ genuinePaidOrders: 2, cancelledOrders: 1, grossRevenueMinor: '11800', refundedMinor: '1000', netRevenueMinor: '10800', attributedNetRevenueMinor: '5900', costsKnown: true, operatingProfitMinor: String(10800 - 2 * 2700) });
    expect(d7).toMatchObject({ genuinePaidOrders: 2, refundedOrders: 1, netRevenueMinor: '10800' }); // fully refunded order excluded from paid count
    expect(r.milestone100Daily).toEqual({ last1d: false, rolling7dAvg: false });
    await add('g', 'paid', 5900, { costs: false });
    const r2 = (await kpis(pool, KT, now)).windows.find(w => w.window === '1d')!;
    expect(r2).toMatchObject({ costsKnown: false, operatingProfitMinor: null });
  });
});
