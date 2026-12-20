/**
 * Harness for tests/integration/runtime-*.test.ts. Production wiring comes ONLY from buildRuntime(); this file provides
 *  - SETUP (tenant/brands/accounts/budgets/insights via sim-world + SQL) — the same bridge the e2e simulation uses,
 *  - FAKE providers behind the production seams (HTTP fakes for Instagram/YouTube/generation, in-memory secret store, fake editor, fake LLM gateway),
 *  - SEPARATE PRINCIPALS that production must never impersonate: the human operator (approves briefs), the evidence signer
 *    (answers `qa_review_request`), the release approver (answers `release_approval_request`). They run as background actors that only read
 *    the durable queue / DB and write through their own keys — exactly what the real principals will do.
 * Nothing in here calls an engine function to advance the pipeline.
 */
import { generationGuardian } from './signers.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { claim, transition, type Lease } from '../../engines/orchestrator/tasks.js';
import { createAccount } from '../../guardian/budgets/ledger.js';
import { sign } from '../../guardian/permissions/approval.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { listQaRequests, attestQaRequest } from '../../apps/principals/reviewer.js';
import { ApproverError, declineApprovalRequest, listApprovalRequests, reviewApprovalRequest, signApprovalRequest } from '../../apps/principals/approver.js';
import { parseCanonical } from '../../engines/publishing-engine/manifest.js';
import { InstagramReelsAdapter } from '../../integrations/instagram/reels.js';
import { YouTubeUploadAdapter } from '../../integrations/youtube/upload.js';
import { JsonGenerationAdapter } from '../../integrations/generation/json-api-adapter.js';
import type { LlmGateway, LlmTask } from '../../engines/creative-intelligence/llm-gateway.js';
import type { Editor } from '../../apps/worker/production-handlers.js';
import type { AdapterFactories, SecretStore } from '../../apps/worker/publish-routing.js';
import { startFakeGenProvider } from '../fixtures/fake-gen-provider.js';
import { IG_TOKEN } from '../fixtures/fake-instagram.js';
import { YT_TOKEN } from '../fixtures/fake-youtube.js';
import { createWorld, closeWorld, activateAccount, subjectOf, ytChannelFor, type BrandWorld, type World } from '../fixtures/sim-world.js';
import { storyboardFor } from '../fixtures/sim-profiles.js';
import { APPROVER, REVIEWER } from './signers.js';
import { approverPool, operatorPool, reviewerPool } from './db.js';
import { createHash } from 'node:crypto';
import type { Runtime } from '../../apps/worker/launch/registry.js';

export const SIGNING_KEY = Buffer.from('runtime-test-hmac-key-0123456789abcdef');
export interface Setup { w: World; gen: Awaited<ReturnType<typeof startFakeGenProvider>>; genAdapter: JsonGenerationAdapter; secrets: Map<string, string> & SecretStore; factories: AdapterFactories; tmp: string; llmLeaf: Map<string, string>;
  fakeEditor: { calls: number; failNext: Set<string>; failAlways: boolean; inFlight: number; maxInFlight: number; delayMs: number; hang: boolean; plan: Map<string, boolean[]> }; llm: LlmGateway & { calls: number }; close(): Promise<void> }

const secretStore = (): Map<string, string> & SecretStore => { const m = new Map<string, string>() as Map<string, string> & SecretStore; m.read = (ref: string) => { const v = m.get(ref); if (v === undefined) throw new Error('secret not found'); return v; }; return m; };

export async function setupWorld(pool: Pool, o: { brandCount: number; label?: string; platforms?: ('instagram' | 'youtube')[]; accountAgeDays?: number }): Promise<Setup> {
  const tmp = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-rt-'));
  const w = await createWorld(pool, { label: o.label ?? 'rt', brandCount: o.brandCount, genLimitMinor: () => 2_000, ...(o.accountAgeDays !== undefined && { accountAgeDays: o.accountAgeDays }) });
  process.env.OGE_CAS_ROOT = w.casRoot;                                       // generation_tick ingests outputs through this CAS root
  const secrets = secretStore();
  const root = (await withScope(pool, w.tenant, c => c.query(`SELECT id FROM oge.budget_accounts WHERE scope_kind='overall'`))).rows[0].id as string;
  const t0 = new Date(Date.now() - 60_000), t1 = new Date(Date.now() + 30 * 86_400_000);
  const anth = await createAccount(pool, w.tenant, { parentId: root, scopeKind: 'provider', scopeRef: 'anthropic', currency: 'USD', limitMinor: 100_000, periodStart: t0, periodEnd: t1 });
  const llmLeaf = new Map<string, string>();
  for (const b of w.brands) {
    llmLeaf.set(b.brandId, await createAccount(pool, b.scope, { parentId: anth, scopeKind: 'brand', scopeRef: b.brandId, currency: 'USD', limitMinor: 2_000, periodStart: new Date(t0.getTime() + 1000), periodEnd: t1 }));
    // research insight + brand DNA (research itself is exercised by research-*.test.ts; here it is the planner's measured input)
    await withScope(pool, b.scope, async c => {
      const inv = (await c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, cutoff_at) VALUES ($1,$2,'tiktok',$3,now()) RETURNING id::text`, [b.scope.tenantId, b.brandId, `tt-${crypto.randomUUID().slice(0, 8)}`])).rows[0].id;
      await c.query(`INSERT INTO oge.research_insights(tenant_id, brand_id, pattern_key, category, pattern, evidence_refs, confidence, expires_at) VALUES ($1,$2,'rt-outlier','outlier_mechanism',$3,$4,0.7, now()+interval '30 days')`,
        [b.scope.tenantId, b.brandId, `Outliers in ${b.profile.category} open on the product detail in the first second`, JSON.stringify([{ kind: 'research_inventory', ref: inv }])]);
      await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2::uuid,'operator','brand.dna','brand',$2::text,$3)`, [b.scope.tenantId, b.brandId, JSON.stringify({ ...b.profile.dna, brandId: b.brandId, market: b.profile.market, locale: b.profile.locale })]);
    });
    for (const pl of o.platforms ?? ['instagram']) {
      const acct = await activateAccount(pool, b, pl, subjectOf(b.profile, pl));
      secrets.set(`keychain:oge/sim/${b.profile.slug}/${pl}`, pl === 'instagram' ? IG_TOKEN : YT_TOKEN); void acct;
    }
  }
  const gen = await startFakeGenProvider('gen-token-0123456789');
  const genAdapter = new JsonGenerationAdapter({ provider: 'fakegen', base: gen.base, token: async () => 'gen-token-0123456789', allowHosts: [], minorPerCredit: 1, currency: 'USD', allowLoopback: true });
  // per-account adapter factories: the transport is chosen by the ACCOUNT the router resolved (the fake server of that brand)
  const byIg = new Map(w.brands.map(b => [b.profile.igSubject, b])); const byYt = new Map(w.brands.map(b => [ytChannelFor(b.profile), b]));
  const factories: AdapterFactories = {
    'meta/instagram': ({ tokenFor, account }) => new InstagramReelsAdapter(byIg.get(account.subject.replace(/^ig-/, ''))!.ig.transport(5000), { tokenFor, pollIntervalMs: 5, pollMaxMs: 15_000 }),
    'google/youtube': ({ tokenFor, account }) => new YouTubeUploadAdapter(ytTransportFor(byYt.get(account.subject)!, account.subject), { tokenFor, madeForKids: false, categoryId: '22', chunkBytes: 256 * 1024, sleep: async () => undefined }),
  };
  const fakeEditor = { calls: 0, failNext: new Set<string>(), failAlways: false, inFlight: 0, maxInFlight: 0, delayMs: 0, hang: false, plan: new Map<string, boolean[]>() };
  const llm = { configured: true as const, calls: 0, async complete<T>(t: LlmTask<T>) {
    llm.calls++; const inp = t.input as { product: { title: string }; platform: string; markets: string[] }; const b = w.brands.find(x => x.profile.product.title === inp.product.title)!; const p = b.profile; const v = p.variants[0];
    const shots = storyboardFor(p).map(s => ({ startS: s.startS, endS: s.endS, purpose: s.purpose, description: s.description }));
    const output = { hypothesis: p.hypothesis(v.family), target_audience: p.audience, product_relevance: p.relevance, hook_strategy: p.hookStrategy(v.family), retention_strategy: p.retention, conversion_objective: p.objective,
      hook_family: v.family, hook_candidates: [{ text: v.hook, family: v.family }, ...['This game changer is a must-have', 'Next level comfort, unleash it', 'You won\'t believe this game changer', 'Elevate your day, game changer', 'Look no further, must-have pick'].map(t => ({ text: t, family: 'filler_generic' }))],   // CRE-04: cliché fillers are screened, so the drafter's hook wins
      draft: { hook: v.hook, script: v.script, caption: v.caption, cta: p.cta, shots } };
    return { output: t.schema.parse(output) as T, model: 'claude-opus-5-5', inputTokens: 100, outputTokens: 100, costMinor: 3, promptSha256: createHash('sha256').update(JSON.stringify(t.input)).digest('hex'), requestId: `req_${crypto.randomUUID()}` };
  } };
  return { w, gen, genAdapter, secrets, factories, tmp, llmLeaf, fakeEditor, llm, close: async () => { await closeWorld(w); await gen.close(); } };
}
import type { Http, HttpResponse } from '../../integrations/youtube/http.js';
import { CHANNEL_ID } from '../fixtures/fake-youtube.js';
function ytTransportFor(b: BrandWorld, channel: string): Http { const inner = b.yt.transport(5000); return { async request(r) { const res = await inner.request(r) as HttpResponse; if (res.json === null || res.json === undefined) return res; const json = JSON.parse(JSON.stringify(res.json).split(CHANNEL_ID).join(channel)); return { ...res, json, body: Buffer.from(JSON.stringify(json)) }; } }; }

/** Fake editor behind the production `Editor` seam: deterministic small "video" bytes; QC verdict injectable per brief attempt. */
export const makeEditor = (s: Setup): Editor => async i => {
  const e = s.fakeEditor; e.calls++; e.inFlight++; e.maxInFlight = Math.max(e.maxInFlight, e.inFlight);
  try {
    if (e.delayMs) await new Promise(r => setTimeout(r, e.delayMs));
    if (e.hang) await new Promise<never>(() => undefined);                           // the process "died" while editing: this call never returns
    const bytes = Buffer.concat([Buffer.from('FAKE-MP4:'), ...i.sources.map(f => fs.readFileSync(f).subarray(0, 64)), Buffer.from(`:${i.style}:${i.seed}`)]);
    fs.writeFileSync(i.outFile, bytes); const fail = e.failAlways || e.failNext.delete(i.style) || (e.plan.get(i.headline ?? '')?.shift() ?? false);   // plan: per brand slug, true = QC fails on that call
    return { pass: !fail, failed: fail ? ['black_frames'] : [], durationS: 8 };
  } finally { e.inFlight--; }
};

// ------------------------------------------------------------------------------------------------ separate principals
export interface Principals { stop(): Promise<void>; stats: { briefsApproved: number; qaAnswered: number; approvalsSigned: number; approvalsDeclined: number }; paused: { operator: boolean; reviewer: boolean; approver: boolean } }
export function startPrincipals(pool: Pool, s: Setup): Principals {
  const op = operatorPool(2); const ap = approverPool(2); const rv = reviewerPool(2); const stats = { briefsApproved: 0, qaAnswered: 0, approvalsSigned: 0, approvalsDeclined: 0 }; const paused = { operator: false, reviewer: false, approver: false }; let stopping = false; const T = s.w.tenant;
  const loop = (async () => { while (!stopping) {
    try {
      if (!paused.operator) for (const b of s.w.brands) {   // human operator: approves DRAFT briefs written by the autonomous drafter
        const rows = (await withScope(pool, b.scope, c => c.query(`SELECT id FROM oge.creative_briefs WHERE status='draft' AND created_by='llm:brief_draft'`))).rows;
        for (const r of rows) { await humanApproveBrief(op, T, r.id, 'operator').then(() => { stats.briefsApproved++; }, () => undefined); }
      }
      // WP-2: the reviewer and approver act through the SAME production principal tools as scripts/reviewer.ts / scripts/approver.ts, on their own DB roles (0038)
      if (!paused.reviewer) for (const r of await listQaRequests(rv, T)) {   // evidence signer: attests PASS for the exact bytes
        try { await attestQaRequest(rv, T, r.jobId, { principal: 'independent-reviewer', privateKey: REVIEWER.privateKey, verdicts: { quality_independent: 'PASS', quality_technical: 'PASS', rights: 'PASS' } }); stats.qaAnswered++; }
        catch (e) { process.stderr.write(`[principals] qa ${r.jobId}: ${String((e as Error).message).slice(0, 160)}\n`); }   // one refused request never blocks the others
      }
      if (!paused.approver) for (const r of await listApprovalRequests(ap, T)) {   // release approver: reviews (manifest + preflight), then signs that digest
        try { const review = await reviewApprovalRequest(ap, T, r.jobId);
          await signApprovalRequest(ap, T, r.jobId, { principal: 'policy-service', privateKey: APPROVER.privateKey, expectDigest: review.digest }); stats.approvalsSigned++; }
        catch (e) {
          // a manifest that cannot ship (e.g. the account went to RECONNECT, epoch bumped) is DECLINED with the preflight codes — never
          // signed, never left open; a reconnect later prepares a NEW revision with its own request (release_prepare)
          if (e instanceof ApproverError && e.code === 'preflight_denied') {
            await declineApprovalRequest(ap, T, r.jobId, { principal: 'policy-service', reason: `preflight denies: ${e.message}` }).then(() => { stats.approvalsDeclined++; }, () => undefined);
          } else process.stderr.write(`[principals] approval ${r.jobId}: ${String((e as Error).message).slice(0, 160)}\n`);
        }
      }
    } catch (e) { process.stderr.write(`[principals] ${String((e as Error).message).slice(0, 160)}\n`); }
    await new Promise(r => setTimeout(r, 120));
  } })();
  return { stats, paused, stop: async () => { stopping = true; await loop; await op.end(); await ap.end(); await rv.end(); } };
}

export const until = async (cond: () => Promise<boolean>, ms = 90_000, diag?: () => Promise<unknown>) => {
  const t = Date.now(); while (!(await cond())) { if (Date.now() - t > ms) throw new Error(`timeout after ${ms} ms${diag ? `: ${JSON.stringify(await diag())}` : ''}`); await new Promise(r => setTimeout(r, 150)); }
};
export const jobCounts = (pool: Pool, tenantId: string) => withScope(pool, { tenantId }, c => c.query(`SELECT kind, state, count(*)::int n FROM oge.jobs GROUP BY 1,2 ORDER BY 1,2`).then(r => r.rows.map(x => `${x.kind}:${x.state}=${x.n}`)));
export type { Runtime };

// ------------------------------------------------------------------------------------------------ runtime deps for tests
import { instagramInsightReader } from '../../engines/analytics/instagram-insights.js';
import type { GraphHttp } from '../../integrations/meta/graph.js';
import type { RuntimeDeps } from '../../apps/worker/launch/registry.js';
import type { Window } from '../../engines/planning/next-cycle.js';

/** Fake Graph host for media insights (deterministic counters per media id; token checked like the real API). */
export const fakeIgInsights = (state: { calls: number; fail?: 'auth' | 'transient' | null } = { calls: 0 }): GraphHttp & { state: typeof state } => ({ state, async request(r) {
  state.calls++; const m = /\/(\d+)\/insights/.exec(r.url); const tok = (r.headers?.authorization ?? '').replace(/^OAuth /, '');
  if (state.fail === 'transient') return { status: 503, json: { error: { code: 2, message: 'temporarily unavailable', is_transient: true } }, headers: {} };
  if (tok !== IG_TOKEN || state.fail === 'auth') return { status: 400, json: { error: { code: 190, message: 'Error validating access token' } }, headers: {} };
  const n = Number(BigInt(m![1]!) % 1000n) + 100; const row = (name: string, value: number) => ({ name, period: 'lifetime', values: [{ value }] });
  return { status: 200, json: { data: [row('views', n * 10), row('reach', n * 7), row('likes', n), row('comments', 3), row('shares', 2), row('saved', 1), row('total_interactions', n + 6)] }, headers: {} };   // avg watch time absent → NULL
} });

/** Window whose start is `minutesAgo` before now in the zone (so "now" is inside it → due immediately). */
export const windowAround = (tz: string, minutesAgo = 10, durationMin = 180): Window => {
  const t = new Date(Date.now() - minutesAgo * 60_000); const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t);
  return { hh: Number(f.find(x => x.type === 'hour')!.value), mm: Number(f.find(x => x.type === 'minute')!.value), durationMin };
};
export const nowWindows = (s: Setup): Record<string, { control: Window; alt: Window }> => Object.fromEntries(s.w.brands.map(b => [b.profile.market, { control: windowAround(b.profile.brandTz, 10, 180), alt: windowAround(b.profile.brandTz, 20, 170) }]));

export function runtimeDeps(s: Setup, over: Partial<RuntimeDeps> = {}): RuntimeDeps {
  const brand = (id: string) => s.w.brands.find(b => b.brandId === id)!;
  return { tenantId: s.w.tenantId, adapterFactories: s.factories, signingKey: () => SIGNING_KEY, casRoot: s.w.casRoot, secrets: s.secrets,
    insightReaders: { instagram: instagramInsightReader(fakeIgInsights()) }, genAdapters: { fakegen: s.genAdapter }, generationCompleter: generationGuardian(s.genAdapter), genLeaf: async b => brand(b).leafGen,
    production: { editor: makeEditor(s), allowUnverifiedRoutes: true, workRoot: s.tmp }, cycle: { llm: () => s.llm, llmBudgetLeaf: async b => s.llmLeaf.get(b) ?? null },
    planner: { everyMs: 2000, policy: { windows: nowWindows(s), perBrandMaxBriefsPerDay: 1, perBrandMaxOpenBriefs: 1, maxBriefsPerTick: 10, experimentMinUnits: 5 } },
    breaker: { threshold: 3, cooldownMs: 1500, probeTimeoutMs: 5000 },
    scheduleOverrides: { 'generation-1m': 700, 'reconcile-15m': 1200, 'production-tick': 900, 'analytics-15m': 1500, 'planner-30m': 2000, 'diagnose-5m': 1500, 'commerce-30m': 3000, 'storage-15m': 3000 },
    runner: { pollMs: 80, concurrency: 4 }, ...over };
}

// ------------------------------------------------------------------------------------------------ setup helper: a signed, scheduled release (setup only)
import { enqueue } from '../../engines/orchestrator/tasks.js';
import { put as casPut } from '../../infrastructure/storage/cas.js';
import { registerAssetWithEvidence, releasePublication, type AccountRef } from '../fixtures/sim-world.js';
/** Seeds brief(approved by the operator role) + asset bytes + attested evidence + manifest + approval + publication and enqueues the `publish` job (A2). `account` overrides the account the manifest names (wrong-account tests). */
export async function seedPublish(pool: Pool, s: Setup, b: BrandWorld, o: { tag: string; account?: AccountRef; enqueueJob?: boolean; maxAttempts?: number; platform?: 'instagram' | 'youtube' } ) {
  const op = operatorPool(1);
  try {
    const inv = (await withScope(pool, b.scope, c => c.query(`SELECT id::text FROM oge.research_inventory LIMIT 1`))).rows[0].id as string;
    const briefId = (await withScope(pool, b.scope, c => c.query(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, created_by)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,'{instagram,youtube}','rt-seed') RETURNING id`, [b.scope.tenantId, b.brandId, b.productId, `Seeded release ${o.tag}: open on the product detail`, JSON.stringify([{ kind: 'research_inventory', ref: inv }]), 'seed audience', 'seed relevance', [b.profile.market], 'seed hook strategy', 'seed retention', 'seed objective']))).rows[0].id as string;
    await humanApproveBrief(op, s.w.tenant, briefId, 'operator');
    const stored = casPut(b.scope.tenantId, b.brandId, Buffer.from(`seed-asset:${b.profile.slug}:${o.tag}:${crypto.randomUUID()}`), s.w.casRoot);
    const asset = await registerAssetWithEvidence(pool, b, stored.sha256, stored.byteSize, true);
    const pl = o.platform ?? 'instagram'; const saved = b.accounts[pl]; if (o.account) b.accounts[pl] = { ...o.account, scopeId: saved!.scopeId };   // names ANOTHER account but is signed under this brand's scope
    const rel = await releasePublication(pool, b, pl, { asset, caption: `Seed ${o.tag} ${b.profile.slug}`, briefId }).finally(() => { b.accounts[pl] = saved; });
    const payload = { publicationId: rel.publicationId, manifestId: rel.manifestId, approvalId: rel.approvalId };
    const job = o.enqueueJob === false ? null : await enqueue(pool, b.scope, { kind: 'publish', operation: 'publish_short_video', logicalId: rel.logicalEffectKey, revision: 1, payload, autonomyClass: 'A2', maxAttempts: o.maxAttempts ?? 8 });
    return { ...rel, briefId, jobId: job?.job.id ?? null, payload };
  } finally { await op.end(); }
}
export const pubState = (pool: Pool, b: BrandWorld, id: string) => withScope(pool, b.scope, c => c.query(`SELECT state FROM oge.publications WHERE id=$1`, [id])).then(r => r.rows[0]?.state as string);
export const jobOf = (pool: Pool, b: BrandWorld, id: string) => withScope(pool, b.scope, c => c.query(`SELECT state, last_error, attempts FROM oge.jobs WHERE id=$1`, [id])).then(r => r.rows[0] as { state: string; last_error: string | null; attempts: number });
