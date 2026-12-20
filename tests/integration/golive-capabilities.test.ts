/**
 * Go-live capability command (blocker 2) against a real database: dry-run by default, refusal unless the ownership readback matches,
 * idempotent apply, audited, one transaction. NOT RUN in the authoring session (DB tests); run: npx vitest run tests/integration/golive-capabilities.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../infrastructure/database/db.js';
import { oauthHarness } from '../fixtures/fake-oauth-harness.js';
import { asOperator, operatorPool } from '../helpers/db.js';
import { startAuthorization } from '../../engines/account-manager/oauth-service.js';
import { CapabilityError, provisionCapabilities, type ProvisionInput } from '../../apps/operator/capabilities.js';
import { selfReadback } from '../../engines/account-manager/guardian-deps.js';

type H = Awaited<ReturnType<typeof oauthHarness>>;
let h: H; let op: ReturnType<typeof operatorPool>;
beforeAll(async () => { h = await oauthHarness(); op = operatorPool(2); });
afterAll(async () => { await op.end(); await h.close(); });

async function connected(label: string, platform: 'facebook' | 'instagram' | 'youtube', policy = true) {
  const s = await h.newBrand(label);
  if (policy) await asOperator({ tenantId: s.tenantId }, c => c.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,1,$2,'{}',true)`, [s.tenantId, 'a'.repeat(64)]));
  const st = await startAuthorization(h.deps, s, { platform, ...(platform === 'instagram' && { provider: 'meta_facebook' as const }), capabilities: ['publish'], actor: 'test' });
  expect((await h.browse(st.url)).status).toBe(200);
  const acct = (await withScope(h.pool, s, c => c.query(`SELECT * FROM oge.account_registry`))).rows[0];
  return { s, acct };
}
const input = (s: { tenantId: string }, accountId: string, o: Partial<ProvisionInput> = {}): ProvisionInput =>
  ({ tenantId: s.tenantId, accountId, operator: 'suat', apply: false, status: 'DOC_VERIFIED', markets: ['US'], labels: { ai: 'true', ownBrand: 'true' }, ...o });
const deps = () => ({ http: h.fake.transport(), secrets: h.secrets });
const count = (s: { tenantId: string; brandId: string }, t: 'capability_registry' | 'permission_scopes') => withScope(h.pool, s, c => c.query(`SELECT count(*)::int AS n FROM oge.${t}`)).then(r => r.rows[0].n as number);
const audits = (s: { tenantId: string; brandId: string }) => withScope(h.pool, s, c => c.query(`SELECT action, detail FROM oge.audit_events WHERE action LIKE 'golive.%' ORDER BY id`)).then(r => r.rows);
const refuse = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as CapabilityError; } throw new Error('expected a refusal'); };

describe('golive capabilities', () => {
  it('dry-run (the default) shows the plan and writes nothing, not even an audit row', async () => {
    const { s, acct } = await connected('gl-dry', 'facebook');
    const r = await provisionCapabilities(op, deps(), input(s, acct.id));
    expect(r.mode).toBe('dry-run'); expect(r.plan).toMatchObject({ route: { provider: 'meta', routeKey: 'meta/facebook' }, capability: { action: 'insert', revision: 1, status: 'DOC_VERIFIED' }, scope: { action: 'insert', autonomyClass: 'A2', allowedProviders: ['meta'] } });
    expect(r.plan.warnings.join(' ')).toContain('capability_not_live');
    expect(await count(s, 'capability_registry')).toBe(0); expect(await count(s, 'permission_scopes')).toBe(0); expect(await audits(s)).toEqual([]);
  });

  it('apply writes capability + scope + one audit row; the second apply is a no-op (no new revision)', async () => {
    const { s, acct } = await connected('gl-apply', 'facebook');
    const r = await provisionCapabilities(op, deps(), input(s, acct.id, { apply: true, note: 'first provisioning' }));
    expect(r.mode).toBe('applied'); expect(r.written?.capabilityId).toBeTruthy(); expect(r.written?.scopeId).toBeTruthy();
    const cap = (await withScope(h.pool, s, c => c.query(`SELECT * FROM oge.capability_registry`))).rows[0]; const sc = (await withScope(h.pool, s, c => c.query(`SELECT * FROM oge.permission_scopes`))).rows[0];
    expect(cap).toMatchObject({ provider: 'meta', platform: 'facebook', operation: 'publish_short_video', status: 'DOC_VERIFIED', allowed_automation: 'true', ai_label_supported: 'true', own_brand_label_supported: 'true', paid_partnership_label_supported: 'false', revision: 1, policy_version: 1, markets: ['US'] });
    expect(sc).toMatchObject({ account_id: acct.id, principal: 'oge-runtime', operation: 'publish_short_video', autonomy_class: 'A2', allowed_providers: ['meta'], markets: ['US'], permission_epoch: acct.permission_epoch, policy_version: 1, approved_by: 'suat' });
    const a1 = await audits(s); expect(a1).toHaveLength(1); expect(a1[0]).toMatchObject({ action: 'golive.capabilities_provisioned' });
    expect(a1[0].detail).toMatchObject({ ownershipEvidenceId: acct.ownership_evidence_id, note: 'first provisioning', capability: { labelSource: { ownBrand: 'operator flag' } } });
    const again = await provisionCapabilities(op, deps(), input(s, acct.id, { apply: true }));
    expect(again.plan.capability.action).toBe('noop'); expect(again.plan.scope.action).toBe('noop'); expect(again.written?.capabilityId).toBeUndefined();
    expect(await count(s, 'capability_registry')).toBe(1); expect(await count(s, 'permission_scopes')).toBe(1);
    expect((await audits(s)).map(a => a.action)).toEqual(['golive.capabilities_provisioned', 'golive.capabilities_noop']);
  });

  it('a changed decision inserts a NEW capability revision (never an in-place edit); LIVE_VERIFIED needs a basis', async () => {
    const { s, acct } = await connected('gl-rev', 'facebook');
    await provisionCapabilities(op, deps(), input(s, acct.id, { apply: true }));
    expect((await refuse(provisionCapabilities(op, deps(), input(s, acct.id, { apply: true, status: 'LIVE_VERIFIED' })))).code).toBe('basis_required');
    const r = await provisionCapabilities(op, deps(), input(s, acct.id, { apply: true, status: 'LIVE_VERIFIED', basis: 'owner accepted the private pilot post 2026-12-04' }));
    expect(r.plan.capability).toMatchObject({ action: 'insert', revision: 2 }); expect(r.plan.scope.action).toBe('noop');
    expect((await withScope(h.pool, s, c => c.query(`SELECT revision, status FROM oge.capability_registry ORDER BY revision`))).rows).toEqual([{ revision: 1, status: 'DOC_VERIFIED' }, { revision: 2, status: 'LIVE_VERIFIED' }]);
  });

  it('Instagram through Facebook Login (path B) and YouTube get provider meta / google', async () => {
    const ig = await connected('gl-ig', 'instagram'); const yt = await connected('gl-yt', 'youtube');
    expect((await provisionCapabilities(op, deps(), input(ig.s, ig.acct.id, { apply: true }))).plan.route.routeKey).toBe('meta/instagram');
    expect((await provisionCapabilities(op, deps(), input(yt.s, yt.acct.id, { apply: true }))).plan.route).toMatchObject({ provider: 'google', routeKey: 'google/youtube' });
    expect((await withScope(h.pool, yt.s, c => c.query(`SELECT provider, platform FROM oge.capability_registry`))).rows).toEqual([{ provider: 'google', platform: 'youtube' }]);
  });

  it('refuses unless the live provider readback matches the registered subject (and audits the refused apply)', async () => {
    const { s, acct } = await connected('gl-mismatch', 'facebook');
    const wrong = async (...a: Parameters<typeof selfReadback>) => { const r = await selfReadback(...a); return r ? { ...r, subjectId: '999999999999' } : r; };
    const e = await refuse(provisionCapabilities(op, { ...deps(), readback: wrong }, input(s, acct.id, { apply: true }))); expect(e.code).toBe('ownership_readback_mismatch');
    const gone = await refuse(provisionCapabilities(op, { ...deps(), readback: async () => null }, input(s, acct.id, { apply: true }))); expect(gone.code).toBe('ownership_readback_mismatch');
    expect(await count(s, 'capability_registry')).toBe(0); expect(await count(s, 'permission_scopes')).toBe(0);
    expect((await audits(s)).map(a => a.action)).toEqual(['golive.capabilities_refused', 'golive.capabilities_refused']);
  });

  it('refuses without an active policy and for a non-validated market (nothing is written)', async () => {
    const noPolicy = await connected('gl-nopol', 'facebook', false);
    expect((await refuse(provisionCapabilities(op, deps(), input(noPolicy.s, noPolicy.acct.id, { apply: true })))).code).toBe('no_active_policy');
    const ok = await connected('gl-mk', 'facebook');
    expect((await refuse(provisionCapabilities(op, deps(), input(ok.s, ok.acct.id, { markets: ['DE'] })))).code).toBe('market_not_validated');
    expect(await count(noPolicy.s, 'capability_registry')).toBe(0);
  });
});
