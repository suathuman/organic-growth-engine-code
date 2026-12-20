/**
 * Five-brand simulation world (tests only): tenant, brands, budgets, per-brand provider fakes, routing adapters, onboarding
 * fakes, the post-onboarding account bridge and a signed-release builder. Everything here goes through PUBLIC functions or the
 * same SQL the existing integration tests use (tests/fixtures/fake-instagram-publication.ts, tests/integration/publishing.test.ts).
 * Nothing is live; every provider is a fake. What is simulated vs real is listed in docs/acceptance/e2e-simulation-2026-11-28.md.
 */
import { asApprover, asOperator, asReviewer, bootstrapTenant } from '../helpers/db.js';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { createAccount } from '../../guardian/budgets/ledger.js';
import { registerSigner, APPROVER, REVIEWER, factEvidence, withGuardian } from '../helpers/signers.js';
import { sign } from '../../guardian/permissions/approval.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import { canonicalize, sha256, type Manifest } from '../../engines/publishing-engine/manifest.js';
import { transitionAccount } from '../../engines/account-lifecycle/lifecycle.js';
import type { OnboardingDeps, Platform as ObPlatform } from '../../engines/account-lifecycle/onboarding.js';
import { keyFor } from '../../infrastructure/storage/cas.js';
import { provisionWorkspace } from '../../infrastructure/browser/workspace.js';
import type { PublishAdapter, Readback } from '../../engines/publishing-engine/delivery.js';
import { InstagramReelsAdapter } from '../../integrations/instagram/reels.js';
import { YouTubeUploadAdapter } from '../../integrations/youtube/upload.js';
import type { Http, HttpResponse } from '../../integrations/youtube/http.js';
import { startFakeInstagram, IG_TOKEN, type FakeInstagram } from './fake-instagram.js';
import { startFakeYouTube, YT_TOKEN, CHANNEL_ID, type FakeYouTube } from './fake-youtube.js';
import { PROFILES, type BrandProfile } from './sim-profiles.js';

export type SimPlatform = 'instagram' | 'youtube';
export const SIM_PLATFORMS: SimPlatform[] = ['instagram', 'youtube'];
export const PROVIDER_OF: Record<SimPlatform, string> = { instagram: 'meta', youtube: 'google' };
const HOUR = 3_600_000;

export interface AccountRef { accountId: string; subject: string; capabilityId: string; capabilityRevision: number; scopeId: string }
export interface BrandWorld {
  idx: number; profile: BrandProfile; brandId: string; productId: string; scope: { tenantId: string; brandId: string };
  leafApify: string; leafGen: string; genLimitMinor: number;
  /** explicit age of this brand's accounts at activation (WARM-01 reads account_registry.created_at) */
  accountAgeDays: number;
  ig: FakeInstagram; yt: FakeYouTube; igAdapter: InstagramReelsAdapter; ytAdapter: YouTubeUploadAdapter;
  accounts: Partial<Record<SimPlatform, AccountRef>>;
  remote: Record<SimPlatform, { channel: null | { subjectId: string; handle: string }; profile: Record<string, unknown> }>;
  publishCalls: Record<SimPlatform, number>;
}
export interface World { tenantId: string; tenant: { tenantId: string }; brands: BrandWorld[]; casRoot: string; profilesRoot: string; providerAccounts: { apify: string; fakegen: string } }

export const ytChannelFor = (p: BrandProfile) => 'UC' + (p.slug.replace(/[^a-z0-9]/gi, '') + 'x'.repeat(22)).slice(0, 22);
export const subjectOf = (p: BrandProfile, pl: SimPlatform) => (pl === 'instagram' ? p.igSubject : ytChannelFor(p));

/** YouTube fake serves ONE fixed channel id; each brand needs its own (UNIQUE tenant+platform+subject). Rewrites the id in responses only. */
function ytTransportFor(fake: FakeYouTube, channel: string): Http {
  const inner = fake.transport(5000);
  return { async request(r) {
    const res = await inner.request(r) as HttpResponse;
    if (res.json === null || res.json === undefined) return res;
    const json = JSON.parse(JSON.stringify(res.json).split(CHANNEL_ID).join(channel));
    return { ...res, json, body: Buffer.from(JSON.stringify(json)) };
  } };
}

/** Per-account routing: the shared registries (apps/worker/handlers.ts ADAPTERS) are keyed by PROVIDER only. */
export class RoutingAdapter implements PublishAdapter {
  calls = new Map<string, number>(); beforePublish?: (m: Manifest) => void | Promise<void>;
  constructor(readonly provider: string, private byAccount: Map<string, PublishAdapter>) {}
  private pick(m: Manifest) { const a = this.byAccount.get(m.accountExternalId.replace(/^ig-/, '')); if (!a) throw new Error(`no adapter for account ${m.accountExternalId}`); return a; }
  async publish(m: Manifest, media: { sha256: string; bytes: Buffer }, key: string, hooks: Parameters<PublishAdapter['publish']>[3]) {
    this.calls.set(m.brandId, (this.calls.get(m.brandId) ?? 0) + 1); await this.beforePublish?.(m); return this.pick(m).publish(m, media, key, hooks);
  }
  readback(m: Manifest, remoteId: string | null, handle?: string | null): Promise<Readback> { return this.pick(m).readback(m, remoteId, handle); }
}

export async function createWorld(pool: Pool, o: { label?: string; brandCount?: number; genLimitMinor?: (p: BrandProfile, i: number) => number; withFakes?: boolean; accountAgeDays?: number } = {}): Promise<World> {
  const tenantId = await bootstrapTenant(`${o.label ?? 'sim'}-${randomUUID().slice(0, 8)}`); const T = { tenantId };
  const tmp = process.env.OGE_TMP ?? os.tmpdir();
  const casRoot = fs.mkdtempSync(path.join(tmp, 'oge-sim-cas-')); const profilesRoot = fs.mkdtempSync(path.join(tmp, 'oge-sim-profiles-'));
  await registerSigner(pool, tenantId, 'independent-reviewer');                                             // evidence reviewer (Ed25519 public key)
  await registerSigner(pool, tenantId, 'policy-service', APPROVER.publicKey, 'release_approval');           // release approver
  await asOperator(T, c => c.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,1,$2,'{}',true)`, [tenantId, sha256('sim-policy-1')]));
  const t0 = new Date(Date.now() - 60_000), t1 = new Date(Date.now() + 30 * 86_400_000);
  const root = await createAccount(pool, T, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 1_000_000, periodStart: t0, periodEnd: t1 });
  const apify = await createAccount(pool, T, { parentId: root, scopeKind: 'provider', scopeRef: 'apify', currency: 'USD', limitMinor: 500_000, periodStart: t0, periodEnd: t1 });
  const fakegen = await createAccount(pool, T, { parentId: root, scopeKind: 'provider', scopeRef: 'fakegen', currency: 'USD', limitMinor: 500_000, periodStart: t0, periodEnd: t1 });
  const brands: BrandWorld[] = [];
  for (const [i, p] of PROFILES.slice(0, o.brandCount ?? PROFILES.length).entries()) {
    const brandId = randomUUID();
    await withScope(pool, T, async c => {
      await c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$4,$5,$6)`, [brandId, tenantId, p.slug, p.name, p.currency, p.brandTz]);
      await c.query(`UPDATE oge.brands SET status='ACTIVE' WHERE id=$1`, [brandId]);
      await c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,$3,$4,$5,true,'VALIDATED')`,
        [tenantId, brandId, p.market, p.locale, ({ US: 'USD', GB: 'GBP', DE: 'EUR', CA: 'CAD' })[p.market]]);
    });
    const scope = { tenantId, brandId };
    const genLimit = o.genLimitMinor?.(p, i) ?? 600;
    const leafApify = await createAccount(pool, scope, { parentId: apify, scopeKind: 'brand', scopeRef: brandId, currency: 'USD', limitMinor: 10_000, periodStart: t0, periodEnd: t1 });
    const leafGen = await createAccount(pool, scope, { parentId: fakegen, scopeKind: 'brand', scopeRef: brandId, currency: 'USD', limitMinor: genLimit, periodStart: new Date(t0.getTime() + 1000), periodEnd: t1 });
    const productId = await withScope(pool, scope, c => c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state) VALUES ($1,$2,$3,$4,$5,1,$6,$7,'IN_STOCK','READY') RETURNING id`,
      [tenantId, brandId, p.product.sku, p.product.title, p.category, p.product.priceMinor, p.shopCurrency]).then(r => r.rows[0].id as string));
    const bw = { idx: i, profile: p, brandId, productId, scope, leafApify, leafGen, genLimitMinor: genLimit, accountAgeDays: o.accountAgeDays ?? SIM_ACCOUNT_AGE_DAYS, accounts: {}, publishCalls: { instagram: 0, youtube: 0 },
      remote: { instagram: { channel: null, profile: {} }, youtube: { channel: null, profile: {} } } } as unknown as BrandWorld;
    if (o.withFakes !== false) {
      bw.ig = await startFakeInstagram(p.igSubject);
      // IG media ids are a per-fake counter; real ids are globally unique. Advance each fake's counter so brands never share a remote id.
      for (let k = 0; k < (i + 1) * 1000; k++) bw.ig.seedComment('x'); bw.ig.comments.clear();
      bw.yt = await startFakeYouTube();
      bw.igAdapter = new InstagramReelsAdapter(bw.ig.transport(5000), { tokenFor: async () => IG_TOKEN, pollIntervalMs: 5, pollMaxMs: 15_000 });
      bw.ytAdapter = new YouTubeUploadAdapter(ytTransportFor(bw.yt, ytChannelFor(p)), { tokenFor: async () => YT_TOKEN, madeForKids: false, categoryId: '22', chunkBytes: 256 * 1024, sleep: async () => undefined });
    }
    brands.push(bw);
  }
  return { tenantId, tenant: T, brands, casRoot, profilesRoot, providerAccounts: { apify, fakegen } };
}

export async function closeWorld(w: World) { for (const b of w.brands) { await b.ig?.close(); await b.yt?.close(); } }

export function routers(w: World): { meta: RoutingAdapter; google: RoutingAdapter } {
  return {
    meta: new RoutingAdapter('meta', new Map(w.brands.map(b => [b.profile.igSubject, b.igAdapter as PublishAdapter]))),
    google: new RoutingAdapter('google', new Map(w.brands.map(b => [ytChannelFor(b.profile), b.ytAdapter as PublishAdapter]))),
  };
}

// ---------------------------------------------------------------- onboarding fakes (provider readback is a fake; operator steps are simulated humans)
const UI_FIELDS: Record<SimPlatform, string[]> = { instagram: ['biography', 'website', 'avatar', 'username'], youtube: ['avatar', 'banner'] };
export function onboardingDeps(w: World, b: BrandWorld, platform: SimPlatform): OnboardingDeps {
  const r = b.remote[platform]; const p = b.profile;
  const assets = { description: `${p.name}: ${p.category}`, keywords: p.category, country: p.market, biography: `${p.name} ${p.product.title}`, website: `https://${p.slug}.example.test`, avatar: `sha:${p.slug}:avatar`, banner: `sha:${p.slug}:banner`, username: p.slug };
  return withGuardian({
    validateBrandAssets: async () => ({ ok: true, problems: [], assets }),
    marketConfig: async () => ({ locale: p.locale, timezone: p.brandTz, country: p.market }),
    provisionWorkspace: async (sc, pl, m) => ({ profileDir: provisionWorkspace({ tenantId: sc.tenantId, brandId: sc.brandId!, platform: pl, ...m }, w.profilesRoot).profileDir }),
    readbackAccount: async () => r.channel,
    applyProfile: async (_s, _p, _id, f) => { Object.assign(r.profile, f); return r.profile; },
    readProfile: async () => r.profile,
    health: async () => ({ ok: true, problems: [] }),
  });   // fact steps (ownership_readback, health_check) are completed by the in-process Guardian signer (ADR-022)
}
/** The simulated human: performs the assisted step at the provider (never OGE) so the next readback can see it. */
export function humanPerforms(b: BrandWorld, platform: SimPlatform, step: string) {
  const r = b.remote[platform]; const p = b.profile;
  if (step === 'account_created') r.channel = { subjectId: subjectOf(p, platform), handle: p.slug };
  if (step === 'profile_ui') for (const f of UI_FIELDS[platform]) r.profile[f] = ({ avatar: `sha:${p.slug}:avatar`, banner: `sha:${p.slug}:banner`, biography: `${p.name} ${p.product.title}`, website: `https://${p.slug}.example.test`, username: p.slug } as Record<string, string>)[f];
}
export const obPlatform = (pl: SimPlatform): ObPlatform => pl;

// ---------------------------------------------------------------- bridge: completed onboarding -> ACTIVE account + capability + scope (SIMULATED: no module does this)
/** Explicit age of every sim account (≥ 4: past the warm-up setup days; < 15: still in warm-up, 1 brief/day). */
export const SIM_ACCOUNT_AGE_DAYS = 10;
export async function activateAccount(pool: Pool, b: BrandWorld, platform: SimPlatform, subject: string): Promise<AccountRef> {
  const s = b.scope; const now = new Date(); const until = new Date(now.getTime() + 24 * HOUR);
  const ev = (kind: string) => withScope(pool, s, c => kind === 'owner' || kind === 'policy' ? factEvidence(c, { tenantId: s.tenantId, brandId: s.brandId, kind, subjectRef: subject, validUntil: until, source: 'sim-readback' })
    : c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,$3,'account',$4,'sim-readback','sim-onboarding','PASS',$5) RETURNING id`, [s.tenantId, s.brandId, kind, subject, until]).then(r => r.rows[0].id as string));
  // onboarding's readback step registers the observed account itself (gap 5 fixed): reuse it, only attach the token ref
  const accountId = await withScope(pool, s, async c => {
    const reg = (await c.query(`UPDATE oge.account_registry SET token_ref=$3, display_handle=coalesce(display_handle,$4) WHERE platform=$1 AND provider_subject_id=$2 AND status='OWNERSHIP_READBACK' RETURNING id`, [platform, subject, `keychain:oge/sim/${b.profile.slug}/${platform}`, b.profile.slug])).rows[0];
    if (reg) return reg.id as string;
    return (await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, token_ref, display_handle) VALUES ($1,$2,$3,$4,'OWNERSHIP_READBACK',$5,$6) RETURNING id`,
      [s.tenantId, s.brandId, platform, subject, `keychain:oge/sim/${b.profile.slug}/${platform}`, b.profile.slug])).rows[0].id as string;
  });
  const go = (to: Parameters<typeof transitionAccount>[1]['to'], extra: object = {}) => withScope(pool, s, c => transitionAccount(c, { accountId, to, actor: 'sim-bridge', reason: 'onboarding completed', ...extra }));
  await go('OAUTH_CONNECTED', { evidenceId: await ev('owner'), observedSubjectId: subject, observedBusinessId: null, grantedPermissions: [], requiredPermissions: [] });
  await go('PROFILE_VERIFIED', { evidenceId: await ev('label') }); await go('READY_FOR_PILOT', { evidenceId: await ev('policy') }); await go('ACTIVE');
  // WARM-01: the planner sizes output by the youngest ACTIVE account's age (account_registry.created_at). Sim accounts are explicitly
  // b.accountAgeDays old (default SIM_ACCOUNT_AGE_DAYS = warm-up stage 'building': 1 brief/day per platform), so cycle suites run WITH the warm-up on,
  // past its day 0-2 setup stop; a capacity test that needs more than the warm-up allows asks for a warmed-up (> 30 days) account explicitly.
  await withScope(pool, s, c => c.query(`UPDATE oge.account_registry SET created_at = now() - make_interval(days => $2) WHERE id=$1`, [accountId, b.accountAgeDays]));
  const cap = await withScope(pool, s, c => c.query(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, allowed_automation, own_brand_label_supported, ai_label_supported, markets, paid, policy_version, valid_until, paid_partnership_label_supported)
      VALUES ($1,$2,$3,$4,$5,'publish_short_video','sim','LIVE_VERIFIED','true','true','true',$6,false,1,$7,'true') RETURNING id, revision`, [s.tenantId, s.brandId, accountId, PROVIDER_OF[platform], platform, [b.profile.market], until]).then(r => r.rows[0]));
  const scopeId = await withScope(pool, s, c => c.query(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, account_id, principal, operation, autonomy_class, allowed_providers, markets, permission_epoch, policy_version, approved_by, expires_at)
      VALUES ($1,$2,$3,'oge-runtime','publish_short_video','A2',$4,$5,1,1,'operator',$6) RETURNING id`, [s.tenantId, s.brandId, accountId, [PROVIDER_OF[platform]], [b.profile.market], until]).then(r => r.rows[0].id as string));
  const ref = { accountId, subject, capabilityId: cap.id as string, capabilityRevision: cap.revision as number, scopeId };
  b.accounts[platform] = ref; return ref;
}

// ---------------------------------------------------------------- signed release builder
export interface AssetEvidence { sha256: string; qaIndependent: string; qaTechnical: string; rights: string }
export async function registerAssetWithEvidence(pool: Pool, b: BrandWorld, sha: string, byteSize: number, qcPass: boolean): Promise<AssetEvidence> {
  const s = b.scope; const now = new Date(); const until = new Date(now.getTime() + 24 * HOUR);
  // H4 / 0037: what the sim really produces is an EDIT of corpus clips (sim_edit / editVideo), not a provider output. It is registered
  // as such: an 'edited' synthetic asset whose lineage leaf is an explicit test-fixture source — no fabricated generation job or brief
  // (those would enter the production pipeline and change what the e2e suites measure).
  const src = crypto.createHash('sha256').update(`sim-source:${sha}`).digest('hex');
  await withScope(pool, s, async c => {
    const fresh = await c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,$4,'video/mp4',$5,'edited',true) ON CONFLICT (tenant_id, brand_id, sha256) DO NOTHING`,
      [s.tenantId, s.brandId, sha, byteSize, keyFor(s.tenantId, s.brandId, sha)]);
    if (fresh.rowCount !== 1) return;
    await c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,1,'video/mp4',$4,'fixture',false) ON CONFLICT (tenant_id, brand_id, sha256) DO NOTHING`,
      [s.tenantId, s.brandId, src, keyFor(s.tenantId, s.brandId, src)]);
    await c.query(`INSERT INTO oge.asset_lineage(tenant_id, brand_id, derived_sha256, source_sha256) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [s.tenantId, s.brandId, sha, src]);
  });
  const ev = (kind: string, verdict: 'PASS' | 'FAIL') => asReviewer(s, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_from, valid_until, attestation)
      VALUES ($1,$2,$3,'asset',$4,'sim','independent-reviewer',$5,$6,$7,$8) RETURNING id`, [s.tenantId, s.brandId, kind, sha, verdict, new Date(now.getTime() - 2 * HOUR), until,
      attest({ tenantId: s.tenantId, brandId: s.brandId, kind, subjectRef: sha, verdict, validUntil: until.toISOString(), verifiedBy: 'independent-reviewer' }, REVIEWER.privateKey)]).then(r => r.rows[0].id as string));
  return { sha256: sha, qaTechnical: await ev('quality_technical', qcPass ? 'PASS' : 'FAIL'), qaIndependent: await ev('quality_independent', 'PASS'), rights: await ev('rights', 'PASS') };
}

export async function releasePublication(pool: Pool, b: BrandWorld, platform: SimPlatform, a: { asset: AssetEvidence; caption: string; briefId: string; dueAt?: Date; now?: Date }) {
  const s = b.scope; const acct = b.accounts[platform]!; const now = a.now ?? new Date(); const p = b.profile;
  const m: Manifest = { schema: 'oge.publication.v1', logicalEffectKey: sha256(`sim-pub-${randomUUID()}`), tenantId: s.tenantId, brandId: s.brandId, marketId: p.market, platform, provider: PROVIDER_OF[platform],
    operation: 'publish_short_video', capabilityId: acct.capabilityId, capabilityRevision: acct.capabilityRevision, accountId: acct.accountId, accountExternalId: acct.subject, assetSha256: a.asset.sha256,
    caption: a.caption, captionSha256: sha256(a.caption), productId: b.productId, productRevision: 1, qaEvidenceIds: [a.asset.qaIndependent, a.asset.qaTechnical], rightsEvidenceIds: [a.asset.rights],
    disclosures: { own_brand: true, paid_partnership: false, synthetic: true }, visibility: 'public', dueAtUtc: (a.dueAt ?? new Date(now.getTime() - 60_000)).toISOString(), timezone: p.brandTz,
    permissionEpoch: 1, policyVersion: 1, revision: 1 };
  const { canonical, digest } = canonicalize(m); const expiresAt = new Date(now.getTime() + 12 * HOUR);
  const man = await withScope(pool, s, async c => (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`, [s.tenantId, s.brandId, m.logicalEffectKey, canonical, digest])).rows[0].id as string);
  // 0038: the signed approval is written by the approver role, after the manifest committed
  const ap = await asApprover(s, async c => {
    const sig = sign({ manifestDigest: digest, tenantId: s.tenantId, brandId: s.brandId, accountId: acct.accountId, provider: m.provider, platform, operation: 'publish_short_video', scopeId: acct.scopeId, permissionEpoch: 1, policyVersion: 1, expiresAt: expiresAt.toISOString() }, APPROVER.privateKey, now);
    return (await c.query(`INSERT INTO oge.approvals(tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at) VALUES ($1,$2,$3,$4,$5,1,1,$6,'policy-service',$7) RETURNING id`, [s.tenantId, s.brandId, man, digest, acct.scopeId, sig, expiresAt])).rows[0].id as string;
  });
  return withScope(pool, s, async c => {
    const pub = (await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, creative_brief_id) VALUES ($1,$2,$3,'RELEASED',$4) RETURNING id`, [s.tenantId, s.brandId, man, a.briefId])).rows[0].id as string;
    return { manifestId: man, approvalId: ap, publicationId: pub, logicalEffectKey: m.logicalEffectKey, digest };
  });
}

export const until = async (cond: () => Promise<boolean>, ms = 120_000, diag?: () => Promise<unknown>) => {
  const t = Date.now(); while (!(await cond())) { if (Date.now() - t > ms) throw new Error(`timeout after ${ms} ms${diag ? `: ${JSON.stringify(await diag())}` : ''}`); await new Promise(r => setTimeout(r, 150)); }
};
