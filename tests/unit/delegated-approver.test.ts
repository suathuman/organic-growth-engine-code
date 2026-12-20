/** O9 delegated release approval — pure decision: every condition must hold; anything else stays with the owner. */
import { describe, expect, it } from 'vitest';
import { evaluateDelegatedRelease, type DelegationRow } from '../../apps/principals/delegated-approver.js';

const NOW = new Date('2026-12-02T12:00:00Z');
const del = (o: Partial<DelegationRow> = {}): DelegationRow => ({ id: 's', markets: ['GB'], allowed_providers: ['meta_graph'], autonomy_class: 'A2', expires_at: new Date('2026-12-10T00:00:00Z'), revoked_at: null, ...o });
const review = (decision = 'READY', synthetic = true) => ({ manifest: { marketId: 'GB', provider: 'meta_graph', disclosures: { own_brand: true, paid_partnership: false, synthetic } } as never, preflight: { decision, findings: [] } });
const draft = { brandId: 'b', platform: 'instagram' as const, hook: 'h', script: 's', caption: 'c', cta: 'Tell me', disclosure: { aiGenerated: true },
  shots: [{ startS: 0, endS: 1, purpose: 'hook' as const, description: 'x' }, { startS: 1, endS: 5, purpose: 'effect' as const, description: 'month 3', onScreenText: 'Month 3 · Dramatisation' }] };
const ev = (o: Partial<Parameters<typeof evaluateDelegatedRelease>[0]> = {}) => evaluateDelegatedRelease({ delegation: del(), review: review(), critic: { pass: true, draft }, rules: { noPrice: true, effectBeatEveryVideo: true }, now: NOW, labelRenderVerified: true, ...o });

describe('evaluateDelegatedRelease', () => {
  it('approves only when delegation, critic, gates, disclosure and preflight all hold', () => { expect(ev()).toEqual({ approve: true, reasons: [] }); });
  it('each missing condition is a recorded reason', () => {
    expect(ev({ delegation: null }).reasons).toEqual(['no_owner_delegation']);
    expect(ev({ delegation: del({ expires_at: new Date('2026-12-01T00:00:00Z') }) }).reasons).toContain('delegation_expired');
    expect(ev({ delegation: del({ revoked_at: NOW }) }).reasons).toContain('delegation_revoked');
    expect(ev({ delegation: del({ allowed_providers: ['google'] }) }).reasons).toContain('provider_outside_delegation');
    expect(ev({ review: review('HOLD') }).reasons).toEqual(['preflight_HOLD']); expect(ev({ review: review('ASSISTED') }).reasons).toEqual(['preflight_ASSISTED']);
    expect(ev({ review: review('READY', false) }).reasons).toEqual(['ai_disclosure_missing_in_manifest']);
    expect(ev({ critic: null }).reasons).toEqual(['no_critic_record']);
    expect(ev({ labelRenderVerified: false }).reasons).toEqual(['effect_label_render_unverified']);   // the label is not rendered by production yet → owner
    expect(ev({ critic: { pass: true, draft: { ...draft, script: 'only £20' } } }).reasons).toEqual(['gate:price_in_creative']);
  });
});
