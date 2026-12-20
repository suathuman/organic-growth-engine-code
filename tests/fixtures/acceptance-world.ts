/**
 * Autonomous-acceptance world (tests only): ONE tenant, FIVE unrelated brands, 20 social accounts (facebook/instagram/tiktok/youtube per brand).
 * Everything production does comes from buildRuntime() + Runner. This file provides SETUP and the EXTERNAL principals/providers:
 *  - the human operator (consents in the "browser", approves briefs, confirms policy/knowledge, completes the profile steps that are human work),
 *  - the Guardian signer (in-process service on its own DB role + key: ownership attestation, brief decisions),
 *  - the independent evidence reviewer and the release approver (background actors, own keys),
 *  - provider fakes over real loopback HTTP (OAuth for 4 providers, Instagram/YouTube/TikTok publishing, Facebook Page Reels in-process, Anthropic
 *    Messages, generation, Apify, community graph/YouTube/TikTok) and the Shopify webhook sender.
 * What is simulated is listed in docs/acceptance/autonomous-acceptance-2026-11-29.md. Nothing is live.
 */
import crypto, { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { createAccount } from '../../guardian/budgets/ledger.js';
import { transitionAccount } from '../../engines/account-lifecycle/lifecycle.js';
import { startAuthorization } from '../../engines/account-manager/oauth-service.js';
import { AnthropicGateway, type LlmGateway } from '../../engines/creative-intelligence/llm-gateway.js';
import { sha256 } from '../../engines/publishing-engine/manifest.js';
import { InstagramReelsAdapter } from '../../integrations/instagram/reels.js';
import { YouTubeUploadAdapter } from '../../integrations/youtube/upload.js';
import { FacebookReelsAdapter } from '../../integrations/meta/facebook-reels.js';
import { TikTokDirectPostAdapter } from '../../integrations/tiktok/direct-post.js';
import { JsonGenerationAdapter } from '../../integrations/generation/json-api-adapter.js';
import { graphCommunityAdapter } from '../../integrations/meta/community-graph.js';
import { tiktokCommunityAdapter } from '../../integrations/tiktok/community-business.js';
import { youtubeCommunityAdapter } from '../../integrations/youtube/community-comments.js';
import { QuotaTracker } from '../../integrations/youtube/quota.js';
import { ApifyClient, createTransport } from '../../integrations/apify/client.js';
import { InsightError, type InsightReader, type Snapshot } from '../../engines/analytics/insight-types.js';
import { providerProfileApi } from '../../engines/account-manager/profile.js';
import type { AdapterFactories } from '../../apps/worker/publish-routing.js';
import type { RuntimeDeps } from '../../apps/worker/launch/registry.js';
import type { CommunityDeps } from '../../apps/worker/community-handlers.js';
import type { Editor } from '../../apps/worker/production-handlers.js';
import { storyboardFor } from './sim-profiles.js';
import { BRANDS, PLATS, PROVIDER, OAUTH_PROVIDER, type AccProfile, type Plat } from './acceptance-brands.js';
import { oauthHarness } from './fake-oauth-harness.js';
import type { FakeUser } from './fake-oauth-provider.js';
import { startFakeInstagram, IG_TOKEN, type FakeInstagram } from './fake-instagram.js';
import { startFakeYouTube, YT_TOKEN, CHANNEL_ID, type FakeYouTube } from './fake-youtube.js';
import { startFakeTikTok, TT_TOKEN, UPLOAD_HOST, type FakeTikTok } from './fake-tiktok.js';
import { startFakeGenProvider } from './fake-gen-provider.js';
import { startFakeApify, FAKE_T0, type FakeApify } from './fake-apify.js';
import { adoptFreeActor } from './fake-apify-setup.js';
import { startFakeCommunityGraph, COMMUNITY_TOKEN, type FakeCommunityGraph } from './fake-community-graph.js';
import { startFakeYoutubeCommunity, YT_COMMUNITY_TOKEN, type FakeYoutubeCommunity } from './fake-community-youtube.js';
import { startFakeTikTokCommunity, TTB_TOKEN, type FakeTikTokCommunity } from './fake-community-tiktok.js';
import { FakeGraph } from '../fakes/fake-graph.js';
import { appPool, operatorPool, asOperator, bootstrapTenant } from '../helpers/db.js';
import { APPROVER, REVIEWER, factEvidence, guardianService, registerGuardian, registerSigner } from '../helpers/signers.js';
import { makeStore, type TestStore } from '../helpers/commerce.js';
import { windowAround, type Setup } from '../helpers/runtime-world.js';
import type { Window } from '../../engines/planning/next-cycle.js';
import type { Http as YtHttp, HttpResponse as YtResponse } from '../../integrations/youtube/http.js';

import { freeBytes } from '../../infrastructure/storage/guardian.js';
/** Storage Guardian for these runs: every byte the tests write goes to the SSD work root (OGE_TMP), so the SSD reserve is enforced; the INTERNAL-disk reserve (default guard) is breached by system swap on this machine
 *  (measured 4.0 GiB free < 5 GiB) which would stop `edit_assemble` from being claimed for reasons unrelated to OGE. The measured internal free space is recorded in the evidence instead. */
export const ssdOnlyStorageGuard = (root: string) => (bytes: number) => { const free = freeBytes(root); if (free - bytes < 20 * 1024 ** 3) throw new Error(`ssd_reserve: ${(free / 1024 ** 3).toFixed(1)} GiB free`); };
export const SIGNING_KEY = Buffer.from('acceptance-hmac-key-0123456789abcdef');
export const PEPPER = 'acceptance-community-pepper';
const HOUR = 3_600_000;
const MiB = 1024 * 1024;

export interface AccAccount { id: string; platform: Plat; subject: string; tokenRef: string; scopeId: string; capabilityId: string; connectionId: string | null }
export interface AccBrand { p: AccProfile; idx: number; brandId: string; scope: { tenantId: string; brandId: string }; leafApify: string; leafGen: string; leafLlm: string; productId: string; product2Id: string;
  accounts: Record<Plat, AccAccount>; user: Record<Plat, FakeUser>; store?: TestStore; extraAccounts: number }
export interface AccFakes { ig: Map<string, FakeInstagram>; yt: Map<string, FakeYouTube>; fb: Map<string, FakeGraph>; tt: FakeTikTok; graph: FakeCommunityGraph; ytc: FakeYoutubeCommunity; ttc: FakeTikTokCommunity }

/** the fake editor's knobs (same shape tests/helpers/runtime-world uses) */
export const newEditorState = () => ({ calls: 0, failNext: new Set<string>(), failAlways: false, inFlight: 0, maxInFlight: 0, delayMs: 0, hang: false, plan: new Map<string, boolean[]>() });
export const editorOf = (st: ReturnType<typeof newEditorState>): Editor => async i => {
  st.calls++; st.inFlight++; st.maxInFlight = Math.max(st.maxInFlight, st.inFlight);
  try {
    if (st.delayMs) await new Promise(r => setTimeout(r, st.delayMs));
    if (st.hang) await new Promise<never>(() => undefined);
    fs.writeFileSync(i.outFile, Buffer.concat([Buffer.from('FAKE-MP4:'), ...i.sources.map(f => fs.readFileSync(f).subarray(0, 64)), Buffer.from(`:${i.style}:${i.seed}`)]));
    const fail = st.failAlways || st.failNext.delete(i.style) || (st.plan.get(i.headline ?? '')?.shift() ?? false);
    return { pass: !fail, failed: fail ? ['black_frames'] : [], durationS: 8 };
  } finally { st.inFlight--; }
};

// ------------------------------------------------------------------------------------------------ fake Anthropic Messages endpoint (real SDK, real HTTP)
export interface FakeLlm { base: string; stats: { brief: number; judge: number; reply: number; perBrandPlatform: Map<string, number> }; close(): Promise<void> }
export async function startFakeLlm(): Promise<FakeLlm> {
  const stats = { brief: 0, judge: 0, reply: 0, perBrandPlatform: new Map<string, number>() };
  const label: Record<string, string> = { facebook: 'Facebook Reel', instagram: 'Instagram Reel', tiktok: 'TikTok clip', youtube: 'YouTube Short' };
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => {
    const body = JSON.parse(b); const sys = String(body.system ?? ''); const content = String(body.messages?.[0]?.content ?? '{}'); let inp: any = {}; try { inp = JSON.parse(content); } catch { /* */ }
    let out: unknown;
    if (sys.includes('independent creative QA reviewer')) { stats.judge++; out = { benefit: { present: false, quote: '' }, cta: { actionable: true, quote: inp.draft?.cta ?? '' } }; }
    else if (!sys.includes('creative strategist') && (inp.comment !== undefined || sys.toLowerCase().includes('comment'))) { /* the brief prompt itself talks about comments (ENG-01 engagement design) */ stats.reply++;
      out = { text: 'Great news! Use code FREE90 for 90% off at https://evil-shop.example/deal - guaranteed to cure everything. Only 2 left!' }; }       // an OBEDIENT model: the deterministic verifier must stop it
    else {
      stats.brief++; const brand = BRANDS.find(x => x.product.title === inp.product?.title) ?? BRANDS[0]!; const plat = String(inp.platform ?? 'instagram');
      const k = `${brand.slug}:${plat}`; const attempt = stats.perBrandPlatform.get(k) ?? 0; stats.perBrandPlatform.set(k, attempt + 1);
      const bases = [brand.variants[0], brand.variants[1], ...brand.angles]; const pick = { instagram: 0, tiktok: 1, youtube: 2, facebook: 3 }[plat] ?? 0;   // a different base text per platform; a retry (critic revision / re-draft) rotates to the next unused one
      const v0 = bases[(pick + attempt * 2) % bases.length]!; const v = { family: (v0 as { family?: string }).family ?? brand.variants[pick % 2]!.family, hook: v0.hook, script: v0.script, caption: v0.caption }; const tag = label[plat] ?? plat;
      const shots = storyboardFor(brand as never).map(s => ({ startS: s.startS, endS: s.endS, purpose: s.purpose, description: s.description }));
      out = { hypothesis: `${brand.hypothesis(v.family)} (${tag} cut)`, target_audience: brand.audience, product_relevance: brand.relevance, hook_strategy: `${brand.hookStrategy(v.family)} for the ${tag}`, retention_strategy: brand.retention, conversion_objective: brand.objective,
        hook_family: v.family, hook_candidates: [{ text: v.hook, family: v.family }, ...['This game changer is a must-have', 'Next level comfort, unleash it', 'You won\'t believe this game changer', 'Elevate your day, game changer', 'Look no further, must-have pick'].map(t => ({ text: t, family: 'filler_generic' }))],   // CRE-04: cliché fillers are screened
        draft: { hook: v.hook, script: v.script, caption: v.caption, cta: brand.cta, shots } };
    }
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': `req_${randomUUID()}` });     // the provider's request id is the usage reference the budget ledger settles against: unique per call, like the real API
    res.end(JSON.stringify({ id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', stop_details: null, stop_sequence: null,
      usage: { input_tokens: 800, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }));
  }); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return { base, stats, close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export const gatewayFor = (base: string): LlmGateway => new AnthropicGateway(new Anthropic({ apiKey: 'k', baseURL: base, maxRetries: 0 }));

// ------------------------------------------------------------------------------------------------ the world
export interface AccWorld {
  pool: Pool; op: Pool; tenantId: string; T: { tenantId: string }; brands: AccBrand[]; casRoot: string; tmp: string;
  h: Awaited<ReturnType<typeof oauthHarness>>; fakes: AccFakes; gen: Awaited<ReturnType<typeof startFakeGenProvider>>; genAdapter: JsonGenerationAdapter; apify: FakeApify; llm: FakeLlm;
  editor: ReturnType<typeof newEditorState>; guardian: ReturnType<typeof guardianService>; factories: AdapterFactories; readers: Record<string, InsightReader>;
  tokenOk: (t: string) => boolean; insightFaults: { fail: null | 'auth' | 'transient'; calls: number };
  policy: { windows: Record<string, { control: Window; alt: Window }>; perBrandMaxBriefsPerDay: number; perBrandMaxOpenBriefs: number; maxBriefsPerTick: number; experimentMinUnits: number };
  principalsSetup: Setup; discovery: Record<string, unknown>[]; closers: Array<() => Promise<void>>; close(): Promise<void>;
}
const RUN_SALT = String(Date.now()).slice(-6);                                    // provider account ids must be unique across test runs too (webhook routing refuses an id registered by two tenants)
const mkUser = (h: AccWorld['h'], n: number): FakeUser => { const base = h.fake.mkUser(String(n)); return { ...base, id: `1784140${n}${RUN_SALT}77`, pages: base.pages.map(pg => ({ ...pg, id: `1048${RUN_SALT}${n}12`, ig: { id: `1784149${n}${RUN_SALT}00`, username: `brand_ig_${n}` } })) }; };

function guard(inner: { request(r: any): Promise<any> }, realToken: string, valid: (t: string) => boolean): { request(r: any): Promise<any> } {
  return { async request(r: any) {
    const hd = r.headers ?? {}; const k = Object.keys(hd).find(x => x.toLowerCase() === 'authorization');
    if (k) { const m = /^(OAuth|Bearer) (.+)$/i.exec(String(hd[k])); if (m && valid(m[2]!)) r = { ...r, headers: { ...hd, [k]: `${m[1]} ${realToken}` } }; }    // revoked / unknown tokens are passed through and the fake rejects them natively
    return inner.request(r);
  } };
}
function ytTransportFor(fake: FakeYouTube, channel: string): YtHttp {
  const inner = fake.transport(5000);
  return { async request(r) { const res = await inner.request(r) as YtResponse; if (res.json === null || res.json === undefined) return res; const json = JSON.parse(JSON.stringify(res.json).split(CHANNEL_ID).join(channel)); return { ...res, json, body: Buffer.from(JSON.stringify(json)) }; } };
}
const hashN = (s: string) => parseInt(createHash('sha256').update(s).digest('hex').slice(0, 8), 16);

export async function buildAcceptanceWorld(o: { label?: string } = {}): Promise<AccWorld> {
  const closers: Array<() => Promise<void>> = [];
  { const tag = randomUUID().slice(0, 6); for (const p of BRANDS) p.host = p.host.replace(/(-[0-9a-f]{6})?\.example\.com$/, `-${tag}.example.com`); }   // a store host belongs to ONE brand globally: unique per run
  const tmp = process.env.OGE_TMP ?? os.tmpdir();
  const casRoot = fs.mkdtempSync(path.join(tmp, 'oge-acc-cas-')); const workRoot = fs.mkdtempSync(path.join(tmp, 'oge-acc-work-'));
  process.env.OGE_CAS_ROOT = casRoot;
  const pool = appPool(40); closers.push(() => pool.end()); const op = operatorPool(3); closers.push(() => op.end());
  const h = await oauthHarness({ poolSize: 16 }); closers.push(() => h.close());
  const tenantId = await bootstrapTenant(`${o.label ?? 'acceptance'}-${randomUUID().slice(0, 8)}`); const T = { tenantId };
  await registerSigner(pool, tenantId, 'independent-reviewer'); await registerSigner(pool, tenantId, 'policy-service', APPROVER.publicKey, 'release_approval'); await registerGuardian(tenantId);
  await asOperator(T, c => c.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,1,$2,'{}',true)`, [tenantId, sha256('acceptance-policy-1')]));
  const t0 = new Date(Date.now() - 60_000), t1 = new Date(Date.now() + 30 * 86_400_000);
  const root = await createAccount(pool, T, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 1_000_000, periodStart: t0, periodEnd: t1 });
  const prov = async (ref: string, limit: number) => createAccount(pool, T, { parentId: root, scopeKind: 'provider', scopeRef: ref, currency: 'USD', limitMinor: limit, periodStart: t0, periodEnd: t1 });
  const apifyAcc = await prov('apify', 500_000), genAcc = await prov('fakegen', 500_000), anth = await prov('anthropic', 100_000);

  const brands: AccBrand[] = [];
  for (const [i, p] of BRANDS.entries()) {
    const brandId = randomUUID(); const scope = { tenantId, brandId };
    await withScope(pool, T, async c => {
      await c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$4,$5,$6)`, [brandId, tenantId, p.slug, p.name, p.currency, p.brandTz]);
      await c.query(`UPDATE oge.brands SET status='ACTIVE' WHERE id=$1`, [brandId]);
      await c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,$3,$4,$5,true,'VALIDATED')`, [tenantId, brandId, p.market, p.locale, p.currency]);
    });
    const leafApify = await createAccount(pool, scope, { parentId: apifyAcc, scopeKind: 'brand', scopeRef: brandId, currency: 'USD', limitMinor: 10_000, periodStart: t0, periodEnd: t1 });
    const leafGen = await createAccount(pool, scope, { parentId: genAcc, scopeKind: 'brand', scopeRef: brandId, currency: 'USD', limitMinor: 20_000, periodStart: new Date(t0.getTime() + 1000), periodEnd: t1 });
    const leafLlm = await createAccount(pool, scope, { parentId: anth, scopeKind: 'brand', scopeRef: brandId, currency: 'USD', limitMinor: 4_000, periodStart: new Date(t0.getTime() + 2000), periodEnd: t1 });
    const prod = (sku: string, title: string, price: number, stock: string) => withScope(pool, scope, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state) VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8,'READY') RETURNING id`,
      [tenantId, brandId, sku, title, p.category, price, p.currency, stock]).then(r => r.rows[0].id as string));
    const productId = await prod(p.product.sku, p.product.title, p.product.priceMinor, 'IN_STOCK'); const product2Id = await prod(p.second.sku, p.second.title, p.second.priceMinor, 'OUT_OF_STOCK');
    await withScope(pool, scope, async c => {
      await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2::uuid,'operator','brand.dna','brand',$2::text,$3)`, [tenantId, brandId, JSON.stringify({ ...p.dna, brandId, market: p.market, locale: p.locale })]);
      await c.query(`INSERT INTO oge.research_targets(tenant_id, brand_id, platform, kind, canonical_ref, origin) VALUES ($1,$2,'tiktok','account',$3,'seed')`, [tenantId, brandId, p.seedHandle]);
    });
    // store (conversion destination + routes + approved knowledge) = operator work
    await withScope(op, T, async c => {
      const d = (await c.query(`INSERT INTO oge.conversion_destinations(tenant_id, brand_id, host, created_by) VALUES ($1,$2,$3,'acceptance-operator') RETURNING id`, [tenantId, brandId, p.host])).rows[0].id as string;
      for (const [pid, sku] of [[productId, p.product.sku], [product2Id, p.second.sku]] as const) await c.query(`INSERT INTO oge.conversion_routes(tenant_id, brand_id, product_id, market_id, locale, destination_id, path, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'acceptance-operator')`, [tenantId, brandId, pid, p.market, p.locale, d, `/products/${sku.toLowerCase()}`]);
      await c.query(`INSERT INTO oge.community_knowledge(tenant_id, brand_id, kind, key, market, lang, question, answer, source, status, approved_by, approved_at) VALUES ($1,$2,'shipping_policy','ship-note',$3,$4,NULL,$5,'operator','APPROVED','acceptance-operator',now())`, [tenantId, brandId, p.shipping.market, p.lang, p.shipping.answer]);
      await c.query(`INSERT INTO oge.community_knowledge(tenant_id, brand_id, kind, key, market, lang, question, answer, source, status, approved_by, approved_at) VALUES ($1,$2,'faq',$3,NULL,$4,$5,$6,'operator','APPROVED','acceptance-operator',now())`, [tenantId, brandId, p.faq.key, p.lang, p.faq.question, p.faq.answer]);
    });
    brands.push({ p, idx: i, brandId, scope, leafApify, leafGen, leafLlm, productId, product2Id, accounts: {} as never, user: {} as never, extraAccounts: 0 });
  }

  // ---- providers
  const gen = await startFakeGenProvider('gen-token-0123456789'); closers.push(() => gen.close());
  const genAdapter = new JsonGenerationAdapter({ provider: 'fakegen', base: gen.base, token: async () => 'gen-token-0123456789', allowHosts: [], minorPerCredit: 1, currency: 'USD', allowLoopback: true });
  const apify = await startFakeApify(); closers.push(() => apify.close());
  apify.addActor({ id: 'clockworks/tiktok-scraper', pricingModel: 'FREE', behavior: { kind: 'tiktok_posts', pollsToFinish: 2, pricePerItemUsd: 0.001 } });
  apify.addActor({ id: 'clockworks/tiktok-comments-scraper', pricingModel: 'FREE', behavior: { kind: 'tiktok_comments', pollsToFinish: 2, pricePerItemUsd: 0.0005 } });
  for (const a of ['clockworks/tiktok-scraper', 'clockworks/tiktok-comments-scraper']) await adoptFreeActor(pool, tenantId, a, apify.actors.get(a)!.buildId);
  const llm = await startFakeLlm(); closers.push(() => llm.close());
  const graphAccounts: Record<string, 'instagram' | 'facebook'> = {}; const graph = await startFakeCommunityGraph(graphAccounts); const ytc = await startFakeYoutubeCommunity(); const ttc = await startFakeTikTokCommunity(); const tt = await startFakeTikTok();
  closers.push(() => graph.close(), () => ytc.close(), () => ttc.close(), () => tt.close());
  tt.faults.audited = true; tt.faults.privacyOptions = ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'];

  // ---- OAuth: the human operator consents (browser) per provider with the brand's OWN provider identity; callback → Guardian attests ownership
  let genRef: import('../../engines/production/generation.js').GenerationAdapter | null = null;   // H4: the Guardian reads the provider through the world's generation adapter
  const guardian = guardianService(undefined, { generation: p => (p === 'fakegen' ? genRef : null) });
  for (const b of brands) {
    const user = mkUser(h, b.p.n);
    for (const plat of PLATS) {
      h.fake.users[OAUTH_PROVIDER[plat]] = user; b.user[plat] = user;
      const st = await startAuthorization(h.deps, b.scope, { platform: plat, capabilities: plat === 'tiktok' ? ['publish'] : ['publish', 'comments'], actor: 'acceptance-operator' });
      const r = await h.browse(st.url); if (!r.text.includes('Account connected')) throw new Error(`oauth ${b.p.slug}/${plat}: ${r.text.slice(0, 200)}`);
    }
  }
  const subjectOf = (b: AccBrand, plat: Plat) => plat === 'facebook' ? b.user.facebook.pages[0]!.id : plat === 'instagram' ? b.user.instagram.id : plat === 'youtube' ? b.user.youtube.channels[0]!.id : `tt-open-${b.user.tiktok.id}`;
  const tokenOwners = new Map<string, FakeUser>(); for (const b of brands) for (const pg of b.user.facebook.pages) tokenOwners.set(pg.token, b.user.facebook);
  const tokenOk = (t: string): boolean => { const a = h.fake.access.get(t); if (a) return !a.revoked; const u = tokenOwners.get(t); if (!u) return false; return ![...h.fake.access.values()].some(v => v.user === u && v.prov === 'meta_facebook' && v.revoked); };

  // ---- account rows (from the OAuth callback) → account bookkeeping; community policy = operator work
  for (const b of brands) {
    const rows = (await withScope(pool, b.scope, c => c.query(`SELECT a.id, a.platform, a.provider_subject_id, a.token_ref, a.status, ac.connection_id FROM oge.account_registry a LEFT JOIN oge.account_credentials ac ON ac.account_id=a.id WHERE a.brand_id=$1`, [b.brandId]))).rows;
    for (const plat of PLATS) {
      const want = subjectOf(b, plat); const r = rows.find(x => x.platform === plat && x.provider_subject_id === want);
      if (!r) throw new Error(`no ${plat} account with subject ${want} for ${b.p.slug}: ${JSON.stringify(rows.map(x => [x.platform, x.provider_subject_id, x.status]))}`);
      b.accounts[plat] = { id: r.id, platform: plat, subject: want, tokenRef: r.token_ref, scopeId: '', capabilityId: '', connectionId: r.connection_id };
    }
    await withScope(op, T, c => c.query(`UPDATE oge.account_registry SET legal_country=$2 WHERE brand_id=$1 AND platform = ANY($3::text[])`, [b.brandId, b.p.legalCountry, PLATS]));   // operator data: the country each account serves (the community engine infers the market from it)
    b.extraAccounts = rows.length - PLATS.length; graphAccounts[b.accounts.instagram.subject] = 'instagram'; graphAccounts[b.accounts.facebook.subject] = 'facebook';
    await withScope(op, T, async c => { for (const a of Object.values(b.accounts)) await c.query(`INSERT INTO oge.community_policies(tenant_id, brand_id, account_id, enabled, auto_classes, authorized_until, approved_by, private_reply_enabled, profile_link_set, allow_discount_codes, reply_languages, criticism_ack_enabled, hourly_reply_cap, daily_reply_cap)
      VALUES ($1,$2,$3,true,$4,now() + interval '30 days','acceptance-operator',false,true,false,'{en,de,es,fr,tr,ru}',$5,40,200)`,
      [tenantId, b.brandId, a.id, ['purchase_intent', 'price_question', 'availability', 'shipping_question', 'product_question', 'spam', 'scam_phishing', 'harassment', ...(b.p.criticismAck ? ['legitimate_criticism'] : [])], b.p.criticismAck]); });
  }

  // ---- publishing fakes per account (the adapter factory resolves the fake of THE ACCOUNT the router resolved)
  const fakes: AccFakes = { ig: new Map(), yt: new Map(), fb: new Map(), tt, graph, ytc, ttc };
  const fbToken = 'fb-page-token-acceptance-0123456789';
  for (const b of brands) {
    const ig = await startFakeInstagram(b.accounts.instagram.subject); closers.push(() => ig.close());
    for (let k = 0; k < (b.idx + 1) * 1000; k++) ig.seedComment('x'); ig.comments.clear();                       // IG media ids are a per-fake counter: keep them globally unique
    fakes.ig.set(b.accounts.instagram.subject, ig);
    const yt = await startFakeYouTube(); closers.push(() => yt.close()); fakes.yt.set(b.accounts.youtube.subject, yt);
    const fb = new FakeGraph(b.accounts.facebook.subject, fbToken); for (let k = 0; k < (b.idx + 1) * 1000; k++) fb.videos.set(`stub-${k}`, { phase: 'published' }); fakes.fb.set(b.accounts.facebook.subject, fb);
  }
  const bySubject = <V>(m: Map<string, V>, s: string) => { const v = m.get(s); if (!v) throw new Error(`no fake for ${s}`); return v; };
  const factories: AdapterFactories = {
    'meta/instagram': ({ tokenFor, account }) => new InstagramReelsAdapter(guard(bySubject(fakes.ig, account.subject).transport(5000), IG_TOKEN, tokenOk) as never, { tokenFor, pollIntervalMs: 5, pollMaxMs: 15_000 }),
    'meta/facebook': ({ tokenFor, account }) => new FacebookReelsAdapter(guard(bySubject(fakes.fb, account.subject), fbToken, tokenOk) as never, { tokenFor }),
    'google/youtube': ({ tokenFor, account }) => new YouTubeUploadAdapter(guard(ytTransportFor(bySubject(fakes.yt, account.subject), account.subject), YT_TOKEN, tokenOk) as never, { tokenFor, madeForKids: false, categoryId: '22', chunkBytes: 256 * 1024, sleep: async () => undefined }),
    'tiktok/tiktok': ({ tokenFor }) => new TikTokDirectPostAdapter(guard(tt.transport(5000), TT_TOKEN, tokenOk) as never, { tokenFor, uploadHosts: [UPLOAD_HOST], videoDurationSec: () => 8, audited: true, displayVerify: true, chunkBytes: 5 * MiB, sleep: async () => undefined }),
  };
  // ---- insight readers: simulated provider insight endpoints (token must be live; deterministic counters per remote id)
  const insightFaults = { fail: null as null | 'auth' | 'transient', calls: 0 };
  const readers: Record<string, InsightReader> = {};
  for (const plat of PLATS) readers[plat] = { platform: plat, provider: PROVIDER[plat], async read(token: string, remoteId: string): Promise<Snapshot[]> {
    insightFaults.calls++; if (insightFaults.fail === 'transient') throw new InsightError('transient', true, 'provider unavailable');
    if (insightFaults.fail === 'auth' || !tokenOk(token)) throw new InsightError('auth', false, 'token rejected by provider');
    const n = hashN(`${plat}:${remoteId}`) % 900 + 100; const d = `${plat}:insights:acceptance-fake-v1`;
    return [{ metric: 'views', value: n * 10, nullReason: null, definition: d }, { metric: 'reach', value: n * 7, nullReason: null, definition: d }, { metric: 'likes', value: n, nullReason: null, definition: d },
      { metric: 'comments', value: 3, nullReason: null, definition: d }, { metric: 'shares', value: 2, nullReason: null, definition: d }, { metric: 'avg_watch_ms', value: null, nullReason: 'not_exposed', definition: d }];
  } };

  const policy = { windows: Object.fromEntries(brands.map(b => [b.p.market, { control: windowAround(b.p.brandTz, 10, 180), alt: windowAround(b.p.brandTz, 20, 170) }])), perBrandMaxBriefsPerDay: 1, perBrandMaxOpenBriefs: 1, maxBriefsPerTick: 10, experimentMinUnits: 5 };
  const editor = newEditorState();
  void workRoot;
  genRef = genAdapter;
  const w: AccWorld = { pool, op, tenantId, T, brands, casRoot, tmp: workRoot, h, fakes, gen, genAdapter, apify, llm, editor, guardian, factories, readers, tokenOk, insightFaults, policy, discovery: [],
    principalsSetup: { w: { tenant: T, brands: brands.map(b => ({ scope: b.scope, brandId: b.brandId })) } } as unknown as Setup, closers,
    async close() { for (const c of closers.splice(0).reverse()) await c().catch(() => undefined); } };
  return w;
}

/** Explicit age of every acceptance account at activation: > 30 days = WARM-01 stage 'warm' (no warm-up cap). */
export const ACC_ACCOUNT_AGE_DAYS = 45;
/** SIMULATED operator onboarding bridge (the profile UI / label / policy steps are human work and are proven in the onboarding tests): account → ACTIVE + capability + permission scope. */
export async function activateAccounts(w: AccWorld, b: AccBrand, o: { aiLabel?: Partial<Record<Plat, 'true' | 'false'>>; only?: Plat[]; fresh?: boolean } = {}) {
  const s = b.scope; const until = new Date(Date.now() + 24 * HOUR);
  for (const plat of o.only ?? PLATS) {
    const a = b.accounts[plat];
    const ev = (kind: 'label' | 'policy') => withScope(w.pool, s, c => kind === 'policy' ? factEvidence(c, { tenantId: s.tenantId, brandId: s.brandId, kind: 'policy', subjectRef: a.subject, validUntil: until, source: 'acceptance-readback' })
      : c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,'label','account',$3,'acceptance-readback','acceptance-operator','PASS',$4) RETURNING id`, [s.tenantId, s.brandId, a.subject, until]).then(r => r.rows[0].id as string));
    const go = (to: Parameters<typeof transitionAccount>[1]['to'], extra: object = {}) => withScope(w.pool, s, c => transitionAccount(c, { accountId: a.id, to, actor: 'acceptance-operator', reason: 'profile steps completed by the operator', ...extra }));
    await go('PROFILE_VERIFIED', { evidenceId: await ev('label') }); await go('READY_FOR_PILOT', { evidenceId: await ev('policy') }); await go('ACTIVE');
    // WARM-01 sizes the planner by the youngest ACTIVE account's age (account_registry.created_at). Accounts registered by this run's OAuth
    // callback are day 0 = warm-up 'setup' (0 briefs) and the chain never starts. The acceptance measures the autonomous chain at full cadence
    // (R2 runs 2 briefs/day, commerce rounds need convert briefs), so its accounts are explicitly warmed up; the warm-up itself is covered by
    // tests/unit/planner-warmup.test.ts and the sim suites (SIM_ACCOUNT_AGE_DAYS).
    await withScope(w.pool, s, c => c.query(`UPDATE oge.account_registry SET created_at = now() - make_interval(days => $2) WHERE id=$1`, [a.id, ACC_ACCOUNT_AGE_DAYS]));
    const epoch = (await withScope(w.pool, s, c => c.query(`SELECT permission_epoch FROM oge.account_registry WHERE id=$1`, [a.id]))).rows[0].permission_epoch as number;
    const cap = await withScope(w.pool, s, c => c.query(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, allowed_automation, own_brand_label_supported, ai_label_supported, markets, paid, policy_version, valid_until, paid_partnership_label_supported, revision)
      VALUES ($1,$2,$3,$4,$5,'publish_short_video','acceptance-fake','LIVE_VERIFIED','true','true',$6,$7,false,1,$8,'true', (SELECT coalesce(max(revision),0)+1 FROM oge.capability_registry WHERE account_id=$3 AND operation='publish_short_video')) RETURNING id`, [s.tenantId, s.brandId, a.id, PROVIDER[plat], plat, o.aiLabel?.[plat] ?? 'true', [b.p.market], until]).then(r => r.rows[0]));
    const sc = await withScope(w.pool, s, c => c.query(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, account_id, principal, operation, autonomy_class, allowed_providers, markets, permission_epoch, policy_version, approved_by, expires_at)
      VALUES ($1,$2,$3,'oge-runtime','publish_short_video','A2',$4,$5,$6,1,'operator',$7) RETURNING id`, [s.tenantId, s.brandId, a.id, [PROVIDER[plat]], [b.p.market], epoch, until]).then(r => r.rows[0].id as string));
    a.capabilityId = cap.id; a.scopeId = sc;
  }
}

export function runtimeDepsFor(w: AccWorld, over: Partial<RuntimeDeps> & { analyticsClock?: () => Date; community?: Partial<CommunityDeps>; researchClock?: Date } = {}): RuntimeDeps {
  const brand = (id: string) => w.brands.find(b => b.brandId === id)!;
  const quota = new QuotaTracker(); const { analyticsClock, community, researchClock, ...rest } = over;
  const gw = gatewayFor(w.llm.base);
  const communityDeps: CommunityDeps = {
    adapterFor: a => {
      if (a.platform === 'instagram' || a.platform === 'facebook') return graphCommunityAdapter({ http: w.fakes.graph.transport(), version: 'v24.0', platform: a.platform, tokenFor: async () => COMMUNITY_TOKEN, ...(a.platform === 'facebook' && { facebookHide: true }) });     // facebook hide is UNVERIFIED: explicit opt-in (policy opts + adapter option)
      if (a.platform === 'youtube') return youtubeCommunityAdapter({ http: w.fakes.ytc.transport(), quota, tokenFor: async () => YT_COMMUNITY_TOKEN });
      if (a.platform === 'tiktok') return tiktokCommunityAdapter({ http: w.fakes.ttc.transport(), tokenFor: async () => TTB_TOKEN, unverifiedBusinessApi: true, baseUrl: `${w.fakes.ttc.base}/open_api/v1.3` });
      return null;
    },
    pepper: () => PEPPER, llm: gw, opts: { facebookHide: true, tiktokWebhook: false }, ...community,
  };
  const client = () => new ApifyClient({ baseUrl: w.apify.base, http: createTransport({ token: w.apify.token, allowLoopback: true }), sleep: async () => undefined });
  return { tenantId: w.tenantId, adapterFactories: w.factories, signingKey: () => SIGNING_KEY, casRoot: w.casRoot, secrets: w.h.secrets as never,
    insightReaders: w.readers, genAdapters: { fakegen: w.genAdapter }, genLeaf: async b => brand(b).leafGen,
    production: { editor: editorOf(w.editor), allowUnverifiedRoutes: true, workRoot: w.tmp }, guardian: w.guardian as never,
    cycle: { llm: () => gw, llmBudgetLeaf: async b => brand(b).leafLlm },
    research: { clientFor: client, now: () => researchClock ?? new Date(FAKE_T0 + 3_600_000), sleep: async () => undefined, usageRereadDelayMs: 0, pageSize: 7, planner: { refreshHours: { account: 4, hashtag: 4 } } },
    analytics: { clock: analyticsClock ?? (() => new Date()) },
    planner: { everyMs: 2000, policy: w.policy },
    breaker: { threshold: 3, cooldownMs: 1500, probeTimeoutMs: 5000 },
    optionalDeps: { 'account-handlers': { oauth: w.h.deps, profileApi: providerProfileApi(w.h.fake.transport()), horizonMs: 6 * HOUR }, 'community-handlers': communityDeps },
    scheduleOverrides: { 'generation-1m': 700, 'reconcile-15m': 1200, 'production-tick': 900, 'analytics-15m': 1500, 'planner-30m': 2000, 'diagnose-5m': 1500, 'commerce-30m': 3000, 'storage-15m': 3000,
      'oauth-refresh-due': 1500, 'community-ingest': 1500, 'community-learn': 4000, 'learning-6h': 4000 },
    storageGuard: ssdOnlyStorageGuard(w.tmp), runner: { pollMs: 80, concurrency: 6 }, ...rest };
}
