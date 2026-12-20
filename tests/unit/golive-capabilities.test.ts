/** DB-free parts of the go-live capability command: routing, explicit-decision validation, label provenance, idempotency predicates. */
import { describe, expect, it } from 'vitest';
import { CapabilityError, capabilityUnchanged, labelDefaults, routeFor, scopeUnchanged, validateInput, type ProvisionInput } from '../../apps/operator/capabilities.js';

const base: ProvisionInput = { tenantId: 't', accountId: 'a', operator: 'suat', apply: false, status: 'DOC_VERIFIED', markets: ['US'] };
const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as CapabilityError).code; } return 'no-throw'; };
const now = new Date('2026-12-03T12:00:00Z'); const day = 86_400_000;

describe('routeFor (owner decisions K1 path B, K2)', () => {
  it('Facebook Page and Instagram go through meta; YouTube through google (the registered adapter route key)', () => {
    expect(routeFor('facebook', 'meta_facebook')).toMatchObject({ provider: 'meta', routeKey: 'meta/facebook' });
    expect(routeFor('instagram', 'meta_facebook')).toMatchObject({ provider: 'meta', routeKey: 'meta/instagram' });
    expect(routeFor('youtube', 'google')).toMatchObject({ provider: 'google', routeKey: 'google/youtube' });
  });
  it('refuses Instagram-Login (path A), TikTok and mismatched connections', () => {
    expect(code(() => routeFor('instagram', 'meta_instagram'))).toBe('instagram_login_not_supported');
    expect(code(() => routeFor('tiktok', 'tiktok'))).toBe('platform_not_supported');
    expect(code(() => routeFor('youtube', 'meta_facebook'))).toBe('no_route');
    expect(code(() => routeFor('facebook', null))).toBe('no_route');
  });
});

describe('validateInput: explicit operator decisions, no LIVE default', () => {
  it('accepts DOC_VERIFIED without a basis; LIVE_VERIFIED / OPERATIONAL need one', () => {
    expect(code(() => validateInput(base))).toBe('no-throw');
    expect(code(() => validateInput({ ...base, status: 'LIVE_VERIFIED' }))).toBe('basis_required');
    expect(code(() => validateInput({ ...base, status: 'OPERATIONAL', basis: 'short' }))).toBe('basis_required');
    expect(code(() => validateInput({ ...base, status: 'LIVE_VERIFIED', basis: 'evidence/runs/2026-12-04-fb-private-1' }))).toBe('no-throw');
  });
  it('refuses missing operator, unknown status, bad markets, bad flags and ranges', () => {
    expect(code(() => validateInput({ ...base, operator: ' ' }))).toBe('operator_required');
    expect(code(() => validateInput({ ...base, status: '' as never }))).toBe('bad_status');
    expect(code(() => validateInput({ ...base, markets: [] }))).toBe('markets_required');
    expect(code(() => validateInput({ ...base, markets: ['usa'] }))).toBe('markets_required');
    expect(code(() => validateInput({ ...base, labels: { ai: 'yes' as never } }))).toBe('bad_flag');
    expect(code(() => validateInput({ ...base, validDays: 0 }))).toBe('bad_flag');
    expect(code(() => validateInput({ ...base, scopeDays: 91 }))).toBe('bad_flag');
    expect(code(() => validateInput({ ...base, rateLimitPerDay: -1 }))).toBe('bad_flag');
  });
});

describe('labelDefaults carry their provenance', () => {
  it('Facebook: AI label is an API field (true), paid partnership is not available (false); own-brand is never assumed', () => {
    const f = labelDefaults('facebook'); expect(f.labels).toEqual({ ai: 'true', ownBrand: 'unknown', paid: 'false' }); expect(f.source.ai).toContain('facebook.disclosure.ai_label=api');
  });
  it('Instagram / YouTube: PLATFORM_SPECS still says unknown → unknown (operator must pass the flag)', () => {
    expect(labelDefaults('instagram').labels).toEqual({ ai: 'unknown', ownBrand: 'unknown', paid: 'unknown' });
    expect(labelDefaults('youtube').labels.ai).toBe('unknown');
  });
});

describe('idempotency predicates', () => {
  const want = { status: 'LIVE_VERIFIED' as const, allowedAutomation: 'true' as const, labels: { ai: 'true' as const, ownBrand: 'true' as const, paid: 'false' as const }, markets: ['US'], policyVersion: 3, apiVersion: 'graph-v27.0', validDays: 14 };
  const row = { status: 'LIVE_VERIFIED', allowed_automation: 'true', ai_label_supported: 'true', own_brand_label_supported: 'true', paid_partnership_label_supported: 'false', policy_version: 3, api_version: 'graph-v27.0', markets: ['US'], valid_until: new Date(now.getTime() + 10 * day) };
  it('capability: identical + still fresh → unchanged; any difference or near expiry → new revision', () => {
    expect(capabilityUnchanged(row, want, now)).toBe(true);
    expect(capabilityUnchanged(undefined, want, now)).toBe(false);
    expect(capabilityUnchanged({ ...row, status: 'DOC_VERIFIED' }, want, now)).toBe(false);
    expect(capabilityUnchanged({ ...row, policy_version: 2 }, want, now)).toBe(false);
    expect(capabilityUnchanged({ ...row, markets: ['US', 'DE'] }, want, now)).toBe(false);
    expect(capabilityUnchanged({ ...row, ai_label_supported: 'unknown' }, want, now)).toBe(false);
    expect(capabilityUnchanged({ ...row, valid_until: new Date(now.getTime() + 3600_000) }, want, now)).toBe(false);
  });
  it('a 2-day pilot row never makes the 30-day request (runbook step 12) a silent no-op; a long-lived row does satisfy a repeat', () => {
    const pilot = { ...row, valid_until: new Date(now.getTime() + 2 * day) };
    expect(capabilityUnchanged(pilot, { ...want, validDays: 2 }, now)).toBe(true);
    expect(capabilityUnchanged(pilot, { ...want, validDays: 30 }, now)).toBe(false);
    expect(capabilityUnchanged({ ...row, valid_until: new Date(now.getTime() + 29 * day) }, { ...want, validDays: 30 }, now)).toBe(true);
  });
  const sw = { provider: 'meta', markets: ['US'], epoch: 4, policyVersion: 3, rateLimit: null, approvedBy: 'suat', scopeDays: 30 };
  const sc = { revoked_at: null, autonomy_class: 'A2', principal: 'oge-runtime', allowed_providers: ['meta'], markets: ['US'], permission_epoch: 4, policy_version: 3, rate_limit_per_day: null, approved_by: 'suat', expires_at: new Date(now.getTime() + 20 * day) };
  it('scope: matching unrevoked scope → unchanged; stale epoch / revoked / other provider / near expiry → insert', () => {
    expect(scopeUnchanged([sc], sw, now)).toBe(true);
    expect(scopeUnchanged([], sw, now)).toBe(false);
    expect(scopeUnchanged([{ ...sc, permission_epoch: 3 }], sw, now)).toBe(false);
    expect(scopeUnchanged([{ ...sc, revoked_at: now }], sw, now)).toBe(false);
    expect(scopeUnchanged([{ ...sc, allowed_providers: ['google'] }], sw, now)).toBe(false);
    expect(scopeUnchanged([{ ...sc, expires_at: new Date(now.getTime() + 3600_000) }], sw, now)).toBe(false);
    expect(scopeUnchanged([{ ...sc, permission_epoch: 3 }, sc], sw, now)).toBe(true);
    expect(scopeUnchanged([{ ...sc, expires_at: new Date(now.getTime() + 2 * day) }], sw, now)).toBe(false);   // 2-day pilot scope vs 30-day request
  });
});
