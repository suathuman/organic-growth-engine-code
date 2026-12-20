/**
 * Brand onboarding from a manifest: brand + markets + DNA version + products + claims (never `verified`) + research items/insights;
 * idempotent re-run; dry run leaves nothing behind; a changed DNA writes a new version.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, bootstrapTenant } from '../helpers/db.js';
import { onboardBrand } from '../../apps/operator/brand-onboard.js';

let app: Pool;
beforeAll(() => { app = appPool(3); });
afterAll(async () => { await app.end(); });

const manifest = (slug: string, over: Record<string, unknown> = {}) => ({
  brand: { slug, name: 'Scalpriva Test', defaultCurrency: 'USD', timezone: 'America/New_York', legalCountry: null },
  markets: [{ id: 'US', locale: 'en-US', currency: 'USD', shipsTo: true, status: 'PLANNED' }, { id: 'GB', locale: 'en-GB', currency: 'GBP', shipsTo: true, status: 'PLANNED' }],
  dna: { category: 'scalp care', voice: ['calm', 'transparent'], bannedPhrases: ['regrow', 'clinically proven'], productTerms: ['scalp serum kit'], benefits: ['a simple nightly scalp routine'], market: 'US', locale: 'en-US' },
  products: [{ sku: 'SCP-KIT', title: 'Scalp Serum Kit', category: 'scalp care',
    claims: [{ claim: 'regrows hair', status: 'rejected' }, { claim: 'hair looks fuller', status: 'unknown', requiresRealDemo: true }] }],
  research: { cutoff: '2026-12-02T00:00:00Z', source: 'winninghunter', items: [{ key: 'a', platform: 'tiktok', externalId: `v-${slug}-1` }, { key: 'b', platform: 'tiktok', externalId: `v-${slug}-2` }],
    insights: [{ patternKey: 'hook.mirror_moment', category: 'outlier_mechanism', pattern: 'mirror-moment openers retain past 3s in this niche', evidence: ['a'], counterExamples: ['b'], confidence: 0.6 }] },
  ...over,
});

describe('onboardBrand', () => {
  it('creates everything once; re-run is a no-op; dry run leaves nothing; changed DNA writes a new version', async () => {
    const tenantId = await bootstrapTenant(`onb-${randomUUID().slice(0, 8)}`);
    const slug = `scp-${randomUUID().slice(0, 6)}`;
    const dry = await onboardBrand(app, tenantId, manifest(slug), { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, created: true });
    expect((await withScope(app, { tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.brands WHERE slug=$1`, [slug]))).rows[0].n).toBe(0);

    const r1 = await onboardBrand(app, tenantId, manifest(slug));
    expect(r1).toMatchObject({ created: true, markets: 2, dnaVersionWritten: true, products: [{ sku: 'SCP-KIT', created: true, claimsAdded: 2 }], research: { items: 2, insightsNew: 1 } });
    const S = { tenantId, brandId: r1.brandId };
    const claims = (await withScope(app, S, c => c.query(`SELECT claim, status FROM oge.product_claims ORDER BY claim`))).rows;
    expect(claims).toEqual([{ claim: 'hair looks fuller', status: 'unknown' }, { claim: 'regrows hair', status: 'rejected' }]);
    const ins = (await withScope(app, S, c => c.query(`SELECT pattern_key, jsonb_array_length(evidence_refs) n FROM oge.research_insights WHERE status='active'`))).rows;
    expect(ins).toEqual([{ pattern_key: 'hook.mirror_moment', n: 1 }]);

    const r2 = await onboardBrand(app, tenantId, manifest(slug));
    expect(r2).toMatchObject({ brandId: r1.brandId, created: false, dnaVersionWritten: false, products: [{ created: false, claimsAdded: 0, drift: [] }], research: { insightsNew: 0, insightsUnchanged: 1 } });

    const priced = manifest(slug); Object.assign(priced.products[0]!, { priceMinor: 4900, currency: 'USD' });
    expect((await onboardBrand(app, tenantId, priced)).products[0]!.drift).toEqual(['price_minor: db=null manifest=4900', 'currency: db=null manifest=USD']);
    const m3 = manifest(slug); m3.dna.bannedPhrases.push('miracle');
    expect(await onboardBrand(app, tenantId, m3)).toMatchObject({ dnaVersionWritten: true });
    expect((await withScope(app, S, c => c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE action='brand.dna'`))).rows[0].n).toBe(2);
  });
  it('owner_attested: a rejected claim becomes verified on an owner evidence record (allowed_for_marketing); re-run is a no-op; no attestation = refused', async () => {
    const tenantId = await bootstrapTenant(`onb-${randomUUID().slice(0, 8)}`);
    const slug = `scp-${randomUUID().slice(0, 6)}`;
    const r1 = await onboardBrand(app, tenantId, manifest(slug));
    const m2 = manifest(slug); m2.products[0]!.claims[0] = { claim: 'regrows hair', status: 'owner_attested', attestation: { by: 'brand owner', at: '2026-12-02', statement: 'Owner confirms the claim is substantiated and approved for marketing.' } } as never;
    const r2 = await onboardBrand(app, tenantId, m2);
    expect(r2.products[0]).toMatchObject({ claimsAttested: 1, claimsAdded: 0 });
    const S = { tenantId, brandId: r1.brandId };
    const row = (await withScope(app, S, c => c.query(`SELECT status, allowed_for_marketing, valid_until, evidence_ids FROM oge.product_claims WHERE claim='regrows hair'`))).rows;
    expect(row).toHaveLength(1); expect(row[0]).toMatchObject({ status: 'verified', allowed_for_marketing: true }); expect(row[0].valid_until).not.toBeNull();
    const ev = (await withScope(app, S, c => c.query(`SELECT kind, verified_by, verdict, source FROM oge.evidence_records WHERE id=$1`, [row[0].evidence_ids[0]]))).rows[0];
    expect(ev).toMatchObject({ kind: 'product_claim', verified_by: 'owner:brand owner', verdict: 'PASS' }); expect(ev.source).toMatch(/^owner_attestation: /);
    expect((await onboardBrand(app, tenantId, m2)).products[0]).toMatchObject({ claimsAttested: 0 });
    const bad = manifest('scp-bad4'); (bad.products[0]!.claims[0] as { status: string }).status = 'owner_attested';
    await expect(onboardBrand(app, tenantId, bad)).rejects.toThrow();
  });
  it('refuses verified claims, unknown evidence keys and a DNA market the brand does not have', async () => {
    const tenantId = await bootstrapTenant(`onb-${randomUUID().slice(0, 8)}`);
    const bad1 = manifest('scp-bad1'); (bad1.products[0]!.claims[0] as { status: string }).status = 'verified';
    await expect(onboardBrand(app, tenantId, bad1)).rejects.toThrow();
    const bad2 = manifest('scp-bad2'); bad2.research.insights[0]!.evidence = ['zzz'];
    await expect(onboardBrand(app, tenantId, bad2)).rejects.toThrow(/unknown research item key/);
    const bad3 = manifest('scp-bad3'); bad3.dna.market = 'DE';
    await expect(onboardBrand(app, tenantId, bad3)).rejects.toThrow(/dna.market/);
  });
});
