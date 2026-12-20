/**
 * Brand onboarding from a checked-in manifest (brands/<slug>/brand.json): the brand row, its markets, the Brand DNA the creative critic
 * enforces (audit action `brand.dna`), products with their Product Truth (claims), and research evidence + insights that briefs cite.
 * The engine stays brand-agnostic; a brand is DATA. Idempotent: re-running with the same manifest changes nothing; a changed DNA or
 * insight is written as a NEW version (history kept: DNA rows are append-only audit rows, insights supersede).
 * Honesty rules enforced here, not left to the manifest author:
 *  - a claim is registered as `unknown` (needs evidence), `rejected` (must never be said) or `owner_attested`: the owner's signed statement
 *    (who, when, what) becomes a product_claim evidence record with a finite expiry and the claim is verified on it (allowed_for_marketing);
 *    a bare `verified` without that record is refused here;
 *  - prices / stock may stay unknown: then no link is ever issued (router: availability_unknown) — nothing is invented;
 *  - research items are metadata-only references (rights_note: research only, never re-used as media).
 */
import { z } from 'zod/v4';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import { upsertInsight } from '../../engines/deep-research/insights.js';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
const cur = z.string().regex(/^[A-Z]{3}$/);
export const BrandManifest = z.object({
  brand: z.object({ slug, name: z.string().min(2).max(120), defaultCurrency: cur, timezone: z.string().min(3), legalCountry: z.string().regex(/^[A-Z]{2}$/).nullable().default(null) }),
  markets: z.array(z.object({ id: z.string().regex(/^[A-Z]{2}$/), locale: z.string().min(2), currency: cur, shipsTo: z.boolean(), status: z.enum(['PLANNED', 'VALIDATED', 'PAUSED']) })).min(1),
  dna: z.object({ category: z.string().min(3), voice: z.array(z.string()).min(1), bannedPhrases: z.array(z.string().min(2)), productTerms: z.array(z.string().min(2)).min(1), benefits: z.array(z.string().min(5)).min(1),
    approvedLines: z.array(z.string().min(10).max(200)).max(60).default([]),
    contentMix: z.object({ reach: z.number().min(0), consider: z.number().min(0), convert: z.number().min(0) }).refine(x => x.reach + x.consider + x.convert > 0, 'content mix needs a positive weight').optional(),   // planner objective shares   // human-approved compliance lines, masked from claim scans only verbatim
    market: z.string().regex(/^[A-Z]{2}$/), locale: z.string().min(2) }),
  products: z.array(z.object({
    sku: z.string().min(2).max(64), title: z.string().min(2), category: z.string().min(2),
    priceMinor: z.number().int().nonnegative().nullable().default(null), currency: cur.nullable().default(null),
    stockState: z.enum(['UNKNOWN', 'IN_STOCK', 'LOW', 'OUT_OF_STOCK', 'PREORDER']).default('UNKNOWN'), fulfillmentState: z.enum(['UNKNOWN', 'READY', 'HOLD_FULFILLMENT']).default('UNKNOWN'),
    claims: z.array(z.object({ claim: z.string().min(3).max(300), status: z.enum(['unknown', 'rejected', 'owner_attested']), requiresRealDemo: z.boolean().default(false), note: z.string().optional(),
      // owner_attested: the brand OWNER states the claim is true and substantiated (their legal responsibility). Recorded as a product_claim evidence record
      // (source + who + when, finite expiry) and the claim becomes verified → allowed_for_marketing. Never inferred: the attestation text is required.
      attestation: z.object({ by: z.string().min(2).max(120), at: z.iso.date(), statement: z.string().min(10).max(1000), validDays: z.number().int().min(1).max(365).default(180) }).optional() })
      .refine(c => (c.status === 'owner_attested') === !!c.attestation, 'owner_attested needs an attestation (and only it)')).default([]),
  }).refine(p => (p.priceMinor === null) === (p.currency === null), 'priceMinor and currency go together')).min(1),
  research: z.object({
    cutoff: z.iso.datetime(), source: z.string().min(3),
    items: z.array(z.object({ key: z.string().min(1), platform: z.string().min(2).max(32), externalId: z.string().min(1).max(256), sourceUrl: z.url().nullable().default(null),
      durationMs: z.number().int().positive().nullable().default(null), publishedAt: z.iso.datetime().nullable().default(null),
      coverage: z.enum(['DISCOVERED', 'METADATA_ONLY', 'TRANSCRIPT_ONLY']).default('METADATA_ONLY') })),
    insights: z.array(z.object({ patternKey: z.string().min(3).max(200), category: z.enum(['outlier_mechanism', 'content_comparison', 'comment_demand', 'sound_trend', 'geo', 'competitor']),
      pattern: z.string().min(20), evidence: z.array(z.string()).min(1), counterExamples: z.array(z.string()).default([]), confidence: z.number().min(0).max(1), ttlDays: z.number().int().min(1).max(365).default(90) })),
  }).optional(),
});
export type BrandManifest = z.infer<typeof BrandManifest>;

export interface OnboardReport { brandId: string; created: boolean; markets: number; dnaVersionWritten: boolean; products: { sku: string; id: string; created: boolean; claimsAdded: number; claimsAttested: number; drift: string[] }[]; research: { items: number; insightsNew: number; insightsUnchanged: number } | null; dryRun: boolean }

export async function onboardBrand(app: Pool, tenantId: string, raw: unknown, o: { dryRun?: boolean; actor?: string; now?: Date } = {}): Promise<OnboardReport> {
  const m = BrandManifest.parse(raw); const now = o.now ?? new Date(); const actor = o.actor ?? 'operator:brand-onboard';
  const T = { tenantId };
  if (!m.markets.some(x => x.id === m.dna.market)) throw new Error(`dna.market ${m.dna.market} is not one of the brand's markets`);
  const keys = new Set(m.research?.items.map(i => i.key) ?? []);
  for (const ins of m.research?.insights ?? []) for (const k of [...ins.evidence, ...ins.counterExamples]) if (!keys.has(k)) throw new Error(`insight ${ins.patternKey}: unknown research item key ${k}`);
  // dry run: everything in ONE transaction that is rolled back at the end
  const run = async <T>(fn: (c: import('../../infrastructure/database/db.js').Client) => Promise<T>) => withScope(app, T, fn);
  if (o.dryRun) {
    const out = { v: null as OnboardReport | null };
    await run(async c => { await c.query('SAVEPOINT dry'); out.v = await apply(c); await c.query('ROLLBACK TO SAVEPOINT dry'); });
    return { ...out.v!, dryRun: true };
  }
  const rep = await run(apply);
  if (m.research) rep.research = await researchInsights(rep.brandId, rep.research!);
  return rep;

  async function apply(c: import('../../infrastructure/database/db.js').Client): Promise<OnboardReport> {
    const b = m.brand;
    let row = (await c.query(`SELECT id FROM oge.brands WHERE slug=$1`, [b.slug])).rows[0];
    const created = !row;
    if (!row) row = (await c.query(`INSERT INTO oge.brands(tenant_id, slug, name, default_currency, timezone, legal_country) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [tenantId, b.slug, b.name, b.defaultCurrency, b.timezone, b.legalCountry])).rows[0];
    const brandId = row.id as string;
    for (const mk of m.markets) await c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (tenant_id, brand_id, market_id) DO UPDATE SET content_locale=EXCLUDED.content_locale, display_currency=EXCLUDED.display_currency, ships_to=EXCLUDED.ships_to, status=EXCLUDED.status`,
      [tenantId, brandId, mk.id, mk.locale, mk.currency, mk.shipsTo, mk.status]);
    await c.query(`SELECT set_config('app.brand_id', $1, true)`, [brandId]);   // the rest of this transaction is a BRAND session (same GUC withScope sets)
    const dna = { brandId, ...m.dna };
    const last = (await c.query(`SELECT detail FROM oge.audit_events WHERE brand_id=$1 AND action='brand.dna' ORDER BY at DESC, id DESC LIMIT 1`, [brandId])).rows[0]?.detail;
    const dnaVersionWritten = !last || canonicalJson(last) !== canonicalJson(dna);
    if (dnaVersionWritten) await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2::uuid,$3,'brand.dna','brand',$2::text,$4::jsonb)`, [tenantId, brandId, actor, JSON.stringify(dna)]);
    const products: OnboardReport['products'] = [];
    for (const p of m.products) {
      let pr = (await c.query(`SELECT id, revision, title, price_minor, currency, stock_state, fulfillment_state FROM oge.products WHERE brand_id=$1 AND sku=$2`, [brandId, p.sku])).rows[0];
      const pc = !pr;
      if (!pr) pr = (await c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, price_minor, currency, stock_state, fulfillment_state) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, revision`,
        [tenantId, brandId, p.sku, p.title, p.category, p.priceMinor, p.currency, p.stockState, p.fulfillmentState])).rows[0];
      // an existing product is never rewritten from here (price/stock changes go through the product revision path); differences are REPORTED, not silently ignored
      const drift = pc ? [] : ([['title', pr.title, p.title], ['price_minor', pr.price_minor === null ? null : Number(pr.price_minor), p.priceMinor], ['currency', pr.currency, p.currency], ['stock_state', pr.stock_state, p.stockState], ['fulfillment_state', pr.fulfillment_state, p.fulfillmentState]] as [string, unknown, unknown][])
        .filter(([, a, b]) => a !== b).map(([k, a, b]) => `${k}: db=${String(a)} manifest=${String(b)}`);
      let added = 0, attested = 0;
      for (const cl of p.claims) {
        const ex = (await c.query(`SELECT id, status, allowed_for_marketing FROM oge.product_claims WHERE product_id=$1 AND claim=$2 ORDER BY created_at DESC LIMIT 1`, [pr.id, cl.claim])).rows[0];
        if (cl.status === 'owner_attested' && cl.attestation) {
          if (ex?.allowed_for_marketing) continue;                                   // already verified with evidence: idempotent
          const a = cl.attestation; const from = new Date(`${a.at}T00:00:00Z`); const until = new Date(Math.max(from.getTime(), Date.now()) + a.validDays * 86_400_000);
          const ev = (await c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_from, valid_until)
              VALUES ($1,$2,'product_claim','product_claim',$3,$4,$5,'PASS',$6,$7) RETURNING id`,
            [tenantId, brandId, `${pr.id}@${pr.revision}: ${cl.claim}`, `owner_attestation: ${a.statement}`, `owner:${a.by}`, from, until])).rows[0].id as string;
          if (ex) await c.query(`UPDATE oge.product_claims SET status='verified', evidence_ids=ARRAY[$2::uuid], valid_until=$3 WHERE id=$1`, [ex.id, ev, until]);
          else await c.query(`INSERT INTO oge.product_claims(tenant_id, brand_id, product_id, product_revision, claim, status, requires_real_demo, evidence_ids, valid_until) VALUES ($1,$2,$3,$4,$5,'verified',$6,ARRAY[$7::uuid],$8)`,
            [tenantId, brandId, pr.id, pr.revision, cl.claim, cl.requiresRealDemo, ev, until]);
          attested++; continue;
        }
        if (ex) continue;
        await c.query(`INSERT INTO oge.product_claims(tenant_id, brand_id, product_id, product_revision, claim, status, requires_real_demo) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [tenantId, brandId, pr.id, pr.revision, cl.claim, cl.status, cl.requiresRealDemo]); added++;
      }
      products.push({ sku: p.sku, id: pr.id, created: pc, claimsAdded: added, claimsAttested: attested, drift });
    }
    let research: OnboardReport['research'] = null;
    if (m.research) {
      for (const it of m.research.items) await c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, source_url, cutoff_at, coverage_status, duration_ms, published_at, rights_note)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (tenant_id, platform, external_id, cutoff_at) DO NOTHING`,
        [tenantId, brandId, it.platform, it.externalId, it.sourceUrl, m.research.cutoff, it.coverage, it.durationMs, it.publishedAt, `research only (${m.research.source}); never re-used as media`]);
      research = { items: m.research.items.length, insightsNew: 0, insightsUnchanged: 0 };
    }
    return { brandId, created, markets: m.markets.length, dnaVersionWritten, products, research, dryRun: false };
  }
  async function researchInsights(brandId: string, r: NonNullable<OnboardReport['research']>) {
    const S = { tenantId, brandId }; const ids = new Map<string, string>();
    for (const it of m.research!.items) {
      const id = (await withScope(app, S, c => c.query(`SELECT id FROM oge.research_inventory WHERE platform=$1 AND external_id=$2 AND cutoff_at=$3`, [it.platform, it.externalId, m.research!.cutoff]))).rows[0]?.id;
      if (!id) throw new Error(`research item ${it.key} (${it.platform}:${it.externalId}) is already registered to another brand of this tenant — research_inventory is unique per tenant; cite it from that brand or record a brand-specific observation`); ids.set(it.key, id);
    }
    for (const ins of m.research!.insights) {
      const res = await upsertInsight(app, S, { patternKey: ins.patternKey, category: ins.category, pattern: ins.pattern, confidence: ins.confidence,
        evidence: ins.evidence.map(k => ({ kind: 'research_inventory' as const, ref: ids.get(k)! })), counterExamples: ins.counterExamples.map(k => ({ kind: 'research_inventory' as const, ref: ids.get(k)! })),
        ttlDays: ins.ttlDays, now });
      if (res.unchanged) r.insightsUnchanged++; else r.insightsNew++;
    }
    return r;
  }
}
