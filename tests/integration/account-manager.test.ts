/**
 * Autonomous account manager: username suggestions (availability always 'unknown'), asset validation, profile sync with readback, health monitoring →
 * lifecycle transitions, eligibility-gated Page creation, and the worker handlers. Provider HTTP = fake servers over real HTTP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../infrastructure/database/db.js';
import { oauthHarness, png } from '../fixtures/fake-oauth-harness.js';
import { refreshConnection, startAuthorization, tokenForAccount } from '../../engines/account-manager/oauth-service.js';
import { suggestUsernames, validateUsername } from '../../engines/account-manager/usernames.js';
import { imageInfo, validateProfileAssets } from '../../engines/account-manager/assets.js';
import { desiredProfile, providerProfileApi, syncProfile } from '../../engines/account-manager/profile.js';
import { checkAccountHealth } from '../../engines/account-manager/health.js';
import { createFacebookPage } from '../../engines/account-manager/page-create.js';
import { accountHandlers, accountSchedules } from '../../apps/worker/account-handlers.js';
import { transitionAccount } from '../../engines/account-lifecycle/lifecycle.js';
import { factEvidence } from '../helpers/signers.js';
import type { AccountPlatform, Capability } from '../../integrations/oauth/types.js';
import type { Lease } from '../../engines/orchestrator/tasks.js';

type H = Awaited<ReturnType<typeof oauthHarness>>;
let h: H; const brands: { tenantId: string; brandId: string }[] = [];
beforeAll(async () => { h = await oauthHarness({ poolSize: 20 }); });
afterAll(async () => { await h.close(); });
const reset = () => { h.setOffset(0); for (const k of Object.keys(h.fake.faults)) delete (h.fake.faults as Record<string, unknown>)[k]; };
async function connect(platform: AccountPlatform, caps: Capability[] = ['publish', 'profile']) {
  const s = await h.newBrand(`am-${platform}`); brands.push(s);
  await h.browse((await startAuthorization(h.deps, s, { platform, capabilities: caps, actor: 't' })).url);
  const a = (await withScope(h.pool, s, c => c.query(`SELECT * FROM oge.account_registry`))).rows[0]; expect(a.status).toBe('OAUTH_CONNECTED');
  const connId = (await withScope(h.pool, s, c => c.query(`SELECT id FROM oge.oauth_connections`))).rows[0].id as string;
  return { s, a, connId };
}
const acct = (s: { tenantId: string; brandId: string }, id: string) => withScope(h.pool, s, c => c.query(`SELECT * FROM oge.account_registry WHERE id=$1`, [id])).then(r => r.rows[0]);
const papi = () => providerProfileApi(h.fake.transport());
const tok = (s: { tenantId: string; brandId: string }) => (id: string) => tokenForAccount(h.base(), s, id);

describe('usernames + assets (pure)', () => {
  it('suggestions follow platform rules, are brand-derived, deduplicated, and availability is ALWAYS unknown with an assisted check', () => {
    for (const p of ['instagram', 'tiktok', 'youtube', 'facebook'] as AccountPlatform[]) {
      const c = suggestUsernames({ name: 'Müller & Söhne Streetwear', slug: 'muller-sohne', market: 'DE', category: 'Fashion' }, p, { limit: 10 });
      expect(c.length).toBeGreaterThanOrEqual(5); expect(new Set(c.map(x => x.username)).size).toBe(c.length);
      for (const x of c) { expect(validateUsername(p, x.username)).toEqual({ ok: true, problems: [] }); expect(x.availability).toBe('unknown'); expect(x.assistedCheck).toContain('No official availability API'); }
      expect(c[0]!.username).toBe('mullersohnestreetwear'.slice(0, 30).replace(/[._-]+$/, '') === c[0]!.username ? c[0]!.username : 'mullersohnestreetwear'.slice(0, USERNAME_MAX[p]));
    }
    expect(validateUsername('facebook', 'abcd').ok).toBe(false);                                        // below the Page-username minimum
    expect(validateUsername('instagram', 'a..b').ok).toBe(false); expect(validateUsername('tiktok', 'name.').ok).toBe(false); expect(validateUsername('youtube', 'ab').ok).toBe(false); expect(validateUsername('instagram', '12345').ok).toBe(false);
    expect(suggestUsernames({ name: 'Acme Goods' }, 'instagram', { taken: new Set(['acmegoods']) }).map(x => x.username)).not.toContain('acmegoods');
  });
  it('asset rules: square ≥ min, cover geometry, bio length per platform, https + SSRF + same-brand domain links', () => {
    const base = { brandDomains: ['brand.example'] };
    expect(imageInfo(png(400, 300))).toEqual({ type: 'png', width: 400, height: 300 }); expect(imageInfo(Buffer.from('nope'))).toBeNull();
    expect(validateProfileAssets('instagram', { ...base, avatar: png(320, 320), bio: 'x'.repeat(150), link: 'https://shop.brand.example/p' })).toMatchObject({ ok: true, link: 'https://shop.brand.example/p' });
    const bad = validateProfileAssets('instagram', { ...base, avatar: png(300, 300), bio: 'x'.repeat(151), link: 'https://evil.example/' });
    expect(bad.ok).toBe(false); expect(bad.problems.join('|')).toMatch(/at least 320.*max 150.*host_not_allowlisted/);
    expect(validateProfileAssets('tiktok', { ...base, avatar: png(400, 300) }).problems.join()).toContain('square');
    for (const l of ['http://brand.example/', 'https://127.0.0.1/', 'https://brand.example.evil.com/', 'https://user:pw@brand.example/', 'https://localhost/']) expect(validateProfileAssets('facebook', { ...base, avatar: png(400, 400), link: l }).ok).toBe(false);
    expect(validateProfileAssets('youtube', { ...base, avatar: png(800, 800), cover: png(2560, 1440) }).ok).toBe(true);
    expect(validateProfileAssets('youtube', { ...base, avatar: png(800, 800), cover: png(1280, 720) }).problems.join()).toContain('at least 2048x1152');
    expect(validateProfileAssets('instagram', { ...base, avatar: png(400, 400), cover: png(1000, 400) }).problems.join()).toContain('no cover');
    expect(desiredProfile('instagram', { bio: 'b' })).toEqual({ api: {}, ui: { biography: 'b' } });         // no Instagram profile API → assisted
    expect(desiredProfile('youtube', { bio: 'b', keywords: 'k', country: 'DE', language: 'de' }).api).toEqual({ description: 'b', keywords: 'k', country: 'DE', defaultLanguage: 'de' });
  });
});
const USERNAME_MAX: Record<AccountPlatform, number> = { instagram: 30, tiktok: 24, youtube: 30, facebook: 50 };

describe('profile sync with readback', () => {
  it('Facebook Page: about/website applied through the API and verified by readback; avatar/cover remain assisted until a human confirms; then PROFILE_VERIFIED with label evidence', async () => {
    reset(); const { s, a } = await connect('facebook');
    const d = { pool: h.pool, api: papi(), token: tok(s) };
    const r = await syncProfile(d, s, a.id, { bio: 'Reactive streetwear', website: 'https://shop.brand.example/', avatarUrl: 'https://cdn.brand.example/a.png' });
    expect(r).toMatchObject({ status: 'synced', applied: ['about', 'website'], drift: [], uiRequired: ['cover'] });
    expect(h.fake.pageProfile.get(a.provider_subject_id)).toMatchObject({ about: 'Reactive streetwear', website: 'https://shop.brand.example/' });
    expect((await acct(s, a.id)).status).toBe('OAUTH_CONNECTED');                                        // UI part outstanding → not verified yet
    const r2 = await syncProfile(d, s, a.id, { bio: 'Reactive streetwear', website: 'https://shop.brand.example/', avatarUrl: 'https://cdn.brand.example/a.png' }, { markVerified: true, uiConfirmed: ['cover'] });
    expect(r2).toMatchObject({ status: 'synced', uiRequired: [], verifiedState: 'PROFILE_VERIFIED' });
    expect((await acct(s, a.id)).status).toBe('PROFILE_VERIFIED');
    const row = (await withScope(h.pool, s, c => c.query(`SELECT status, verified_at, drift FROM oge.account_profiles`))).rows[0]; expect(row.status).toBe('synced'); expect(row.verified_at).not.toBeNull();
  });
  it('a provider that ignores the write is detected by readback (drift), never reported as synced', async () => {
    reset(); const { s, a } = await connect('facebook'); h.fake.pageProfile.delete(a.provider_subject_id); h.fake.faults.profileApplyIgnored = true;
    const r = await syncProfile({ pool: h.pool, api: papi(), token: tok(s) }, s, a.id, { bio: 'Hello world', website: 'https://shop.brand.example/' }, { markVerified: true, uiConfirmed: ['avatar', 'cover'] });
    expect(r.status).toBe('drift'); expect(r.drift).toEqual(['about', 'website']); expect((await acct(s, a.id)).status).toBe('OAUTH_CONNECTED'); reset();
  });
  it('YouTube brandingSettings: description/keywords/country updated WITHOUT wiping sibling fields (full part is sent); Instagram/TikTok have no API → assisted', async () => {
    reset(); const { s, a } = await connect('youtube'); h.fake.ytProfile.set(a.provider_subject_id, { channel: { unsubscribedTrailer: 'trailer123', title: 'T' }, image: { bannerExternalUrl: 'https://yt.example/old' } });
    const r = await syncProfile({ pool: h.pool, api: papi(), token: tok(s) }, s, a.id, { bio: 'Streetwear', keywords: 'street wear', country: 'DE', language: 'de' });
    expect(r).toMatchObject({ status: 'synced', applied: ['description', 'keywords', 'country', 'defaultLanguage'], uiRequired: ['avatar', 'banner'] });
    expect(h.fake.ytProfile.get(a.provider_subject_id)).toMatchObject({ channel: { unsubscribedTrailer: 'trailer123', description: 'Streetwear', country: 'DE' }, image: { bannerExternalUrl: 'https://yt.example/old' } });
    const t = await connect('tiktok'); const tr = await syncProfile({ pool: h.pool, api: papi(), token: tok(t.s) }, t.s, t.a.id, { bio: 'Hi' });
    expect(tr).toMatchObject({ status: 'synced', applied: [] }); expect(tr.uiRequired).toEqual(expect.arrayContaining(['bio', 'avatar']));
  });
});

describe('health monitoring', () => {
  it('scope drift (a granted permission was removed at the provider) → RECONNECT, epoch bump, connection reconnect_required', async () => {
    reset(); const { s, a } = await connect('facebook'); const epoch = a.permission_epoch;
    expect((await checkAccountHealth(h.base(), s, a.id))).toMatchObject({ state: 'healthy', problems: [] });
    for (const t of h.fake.access.values()) t.scopes = t.scopes.filter(x => x !== 'pages_manage_posts');
    const r = await checkAccountHealth(h.base(), s, a.id);
    expect(r).toMatchObject({ state: 'lost', scopeDrift: ['pages_manage_posts'], transitioned: 'RECONNECT' });
    expect(await acct(s, a.id)).toMatchObject({ status: 'RECONNECT', permission_epoch: epoch + 1 });
    expect((await withScope(h.pool, s, c => c.query(`SELECT status, reason FROM oge.oauth_connections`))).rows[0]).toMatchObject({ status: 'reconnect_required' });
    expect((await withScope(h.pool, s, c => c.query(`SELECT state, scope_drift FROM oge.account_health`))).rows[0]).toEqual({ state: 'lost', scope_drift: ['pages_manage_posts'] });
  });
  it('scope drift on Google/TikTok/Instagram-Login is detected from the grant kept current by refresh (narrower scope on refresh → RECONNECT)', async () => {
    reset(); const { s, a, connId } = await connect('youtube'); const epoch = a.permission_epoch;
    expect(await checkAccountHealth(h.base(), s, a.id)).toMatchObject({ state: 'healthy' });
    h.fake.faults.refreshScope = ['https://www.googleapis.com/auth/youtube.readonly']; h.setOffset(3_500_000); await refreshConnection(h.base(), s, connId);
    const r = await checkAccountHealth(h.base(), s, a.id);
    expect(r).toMatchObject({ state: 'lost', transitioned: 'RECONNECT' }); expect(r.scopeDrift).toContain('https://www.googleapis.com/auth/youtube.upload');
    expect(await acct(s, a.id)).toMatchObject({ status: 'RECONNECT', permission_epoch: epoch + 1 }); reset();
  });
  it('token revoked at the provider behind our back → detected by the probe → REVOKED/RECONNECT; refresh horizon makes an unrefreshable token "degraded" first', async () => {
    reset(); const { s, a } = await connect('youtube');
    for (const t of h.fake.access.values()) if (t.prov === 'google') t.revoked = true;
    const r = await checkAccountHealth(h.base(), s, a.id); expect(r.state).toBe('lost'); expect(r.transitioned).toBe('RECONNECT'); expect((await acct(s, a.id)).status).toBe('RECONNECT');
    const t = await connect('tiktok'); const d = await checkAccountHealth(h.base(), t.s, t.a.id, { horizonMs: 200 * 86_400_000 });      // refresh token (180 d) inside a 200 d horizon
    expect(d).toMatchObject({ state: 'degraded' }); expect(d.problems.join()).toMatch(/refresh token expires within horizon/); expect((await acct(t.s, t.a.id)).status).toBe('OAUTH_CONNECTED');
  });
  it('provider-reported restriction on an ACTIVE account → SUSPENDED (epoch bump); recovery path is RECONNECT → reauthorization', async () => {
    reset(); const { s, a } = await connect('tiktok'); const go = (to: never, extra: object = {}) => withScope(h.pool, s, c => transitionAccount(c, { accountId: a.id, to, actor: 'test', reason: 't', ...extra }));
    const lab = await withScope(h.pool, s, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,'label','account',$3,'t','t','PASS', now()+interval '1 day') RETURNING id`, [s.tenantId, s.brandId, a.provider_subject_id]));
    await go('PROFILE_VERIFIED' as never, { evidenceId: lab.rows[0].id });
    const pol = await withScope(h.pool, s, c => factEvidence(c, { tenantId: s.tenantId, brandId: s.brandId, kind: 'policy', subjectRef: a.provider_subject_id }));
    await go('READY_FOR_PILOT' as never, { evidenceId: pol }); await go('ACTIVE' as never); const epoch = (await acct(s, a.id)).permission_epoch;
    const r = await checkAccountHealth(h.base(), s, a.id, { restricted: async () => 'spam_risk_user_banned_from_posting' });
    expect(r).toMatchObject({ state: 'lost', transitioned: 'SUSPENDED' }); expect(await acct(s, a.id)).toMatchObject({ status: 'SUSPENDED', permission_epoch: epoch + 1 });
    const re = await startAuthorization(h.deps, s, { platform: 'tiktok', capabilities: ['publish', 'profile'], accountId: a.id, actor: 't' }); expect((await h.browse(re.url)).text).toContain('reconnected');
    expect((await acct(s, a.id)).status).toBe('OAUTH_CONNECTED');                                        // SUSPENDED → RECONNECT → OAUTH_CONNECTED (fresh attested readback)
  });
});

describe('Facebook Page creation (eligibility-gated)', () => {
  const op = (s: { tenantId: string }) => h.op;
  it('default route is ASSISTED; only the operator role can record "allowlisted"; with a capability record the API route runs once; never again after success/unknown', async () => {
    reset(); const s = await h.newBrand('am-pagecreate'); brands.push(s); const before = h.fake.counts.create;
    const input = { name: 'Brand Page', category: 'CLOTHING_STORE', userId: '1000000012345', userToken: async () => 'EAAFAKEuser-token-for-create-0000' };
    const dd = { pool: h.pool, http: h.fake.transport() };
    expect(await createFacebookPage(dd, s, input)).toMatchObject({ route: 'assisted', reason: expect.stringContaining('no capability record') });
    expect(h.fake.counts.create).toBe(before);
    const ev = (await withScope(h.pool, s, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,'other','route','facebook_page_create','meta-rep-email','operator','PASS', now()+interval '30 days') RETURNING id`, [s.tenantId, s.brandId]))).rows[0].id;
    const ins = (pool: typeof h.pool, scope: { tenantId: string; brandId?: string | null }, allow: boolean, valid = '30 days') => withScope(pool, scope, c => c.query(`INSERT INTO oge.account_route_capabilities(tenant_id, brand_id, platform, route, allowlisted, evidence_id, valid_until, recorded_by) VALUES ($1,$2,'facebook','facebook_page_create',$3,$4, now()+$5::interval,'t')`, [s.tenantId, s.brandId, allow, allow ? ev : null, valid]));
    await expect(ins(h.pool, s, true)).rejects.toThrow(/oge_operator|insufficient|row-level|requires/);              // an agent cannot self-declare eligibility
    await ins(h.pool, s, false); expect(await createFacebookPage(dd, s, input)).toMatchObject({ route: 'assisted', reason: expect.stringContaining('NOT allowlisted') });
    await ins(op(s), { tenantId: s.tenantId }, true, '-1 hour'); expect(await createFacebookPage(dd, s, input)).toMatchObject({ route: 'assisted', reason: expect.stringContaining('expired') });
    await ins(op(s), { tenantId: s.tenantId }, true);
    expect(await createFacebookPage(dd, s, input)).toMatchObject({ route: 'api', status: 'created', pageId: expect.stringMatching(/^55500/) }); expect(h.fake.counts.create).toBe(before + 1);
    expect(await createFacebookPage(dd, s, input)).toMatchObject({ route: 'assisted', reason: expect.stringContaining('attempt already exists') }); expect(h.fake.counts.create).toBe(before + 1);
  });
  it('ambiguous outcome (connection dropped after the request) → status unknown, recorded, NEVER retried blindly', async () => {
    reset(); const s = await h.newBrand('am-pageunk'); brands.push(s); const c0 = h.fake.counts.create;
    const ev = (await withScope(h.pool, s, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,$2,'other','route','x','e','operator','PASS', now()+interval '30 days') RETURNING id`, [s.tenantId, s.brandId]))).rows[0].id;
    await withScope(h.op, { tenantId: s.tenantId }, c => c.query(`INSERT INTO oge.account_route_capabilities(tenant_id, brand_id, platform, route, allowlisted, evidence_id, valid_until, recorded_by) VALUES ($1,$2,'facebook','facebook_page_create',true,$3, now()+interval '1 day','op')`, [s.tenantId, s.brandId, ev]));
    h.fake.faults.pageCreateTimeout = true; const dd = { pool: h.pool, http: h.fake.transport() }; const input = { name: 'P', category: 'CLOTHING_STORE', userId: '1000000012345', userToken: async () => 'EAAFAKEuser-token-for-create-0000' };
    expect(await createFacebookPage(dd, s, input)).toMatchObject({ route: 'api', status: 'unknown' });
    expect((await withScope(h.pool, s, c => c.query(`SELECT status FROM oge.account_creation_attempts`))).rows[0].status).toBe('unknown');
    reset(); expect(await createFacebookPage(dd, s, input)).toMatchObject({ route: 'assisted' }); expect(h.fake.counts.create).toBe(c0 + 1); reset();
  });
});

describe('worker handlers', () => {
  const lease = (s: { tenantId: string; brandId?: string | null }, kind: string, payload: unknown): Lease => ({ jobId: 'j', tenantId: s.tenantId, brandId: s.brandId ?? null, campaignId: null, token: 't', workerId: 'w', attempt: 1, kind, payload });
  const call = (hs: ReturnType<typeof accountHandlers>, kind: string, l: Lease) => hs[kind]!({ pool: h.pool, lease: l, scope: { tenantId: l.tenantId, brandId: l.brandId }, signal: new AbortController().signal });
  it('oauth_refresh_due (tenant job): refreshes every expiring connection of every brand once; scope flags; schedule', async () => {
    reset(); h.fake.faults.expiresIn = 3600; const a = await connect('youtube'); const b = { s: await h.siblingBrand(a.s, 'am-h-b') }; brands.push(b.s);
    await h.browse((await startAuthorization(h.deps, b.s, { platform: 'tiktok', capabilities: ['publish'], actor: 't' })).url);
    const hs = accountHandlers({ oauth: h.base(), profileApi: papi(), horizonMs: 1_000_000 });
    expect(hs.oauth_refresh_due!.tenantOnly).toBe(true); expect(hs.account_health!.brandOnly).toBe(true);
    const n = h.fake.counts.refresh; h.setOffset(3_000_000);
    const r = await call(hs, 'oauth_refresh_due', lease({ tenantId: a.s.tenantId }, 'oauth_refresh_due', {}));
    expect(r).toMatchObject({ ok: true, result: { refreshed: 2, due: 2 } }); expect(h.fake.counts.refresh - n).toBe(2);
    expect(await call(hs, 'oauth_refresh_due', lease({ tenantId: a.s.tenantId }, 'oauth_refresh_due', {}))).toMatchObject({ ok: true, result: { due: 0 } });   // idempotent
    expect(accountSchedules()).toEqual([expect.objectContaining({ kind: 'oauth_refresh_due', everyMs: 1_800_000 })]); reset();
  });
  it('account_health / profile_sync / account_discovery', async () => {
    reset(); const { s, a, connId } = await connect('facebook'); const hs = accountHandlers({ oauth: h.base(), profileApi: papi() });
    expect(await call(hs, 'account_health', lease(s, 'account_health', { accountId: a.id }))).toMatchObject({ ok: true, result: { state: 'healthy', transitioned: null } });
    expect(await call(hs, 'account_health', lease(s, 'account_health', { accountId: 'nope' }))).toMatchObject({ ok: false, retryable: false });
    expect(await call(hs, 'profile_sync', lease(s, 'profile_sync', { accountId: a.id, config: { bio: 'Hello brand', website: 'https://shop.brand.example/' } }))).toMatchObject({ ok: true, result: { status: 'synced' } });
    expect(await call(hs, 'profile_sync', lease(s, 'profile_sync', { accountId: a.id }))).toMatchObject({ ok: false, retryable: false });
    // a new Page appears at the provider; discovery lists it (unregistered) and rotates the known Page's derived token to a new versioned ref
    const u = h.fake.users.meta_facebook; const oldRef = (await acct(s, a.id)).token_ref;
    u.pages.push({ id: '104857600129999', name: 'New Page', username: 'newpage', token: 'EAAPAGE-new-page-token-1234567890', ig: undefined } as never);
    try {
      expect(await call(hs, 'account_discovery', lease(s, 'account_discovery', { connectionId: connId }))).toMatchObject({ ok: true, result: { connections: 1, accounts: 3 } });
      const ref = (await acct(s, a.id)).token_ref; expect(ref).not.toBe(oldRef); expect(h.secrets.has(oldRef)).toBe(true);
    } finally { u.pages.pop(); }
    expect(await call(hs, 'account_discovery', lease({ tenantId: s.tenantId }, 'account_discovery', {}))).toMatchObject({ ok: false });   // brandOnly in the runner; handler also refuses
    await refreshConnection(h.base(), s, connId);
  });
  it('secret hygiene (whole file)', async () => {
    reset(); const r = await h.scan(brands); expect(r.hits).toEqual([]); expect(r.needles).toBeGreaterThan(20);
  });
});
