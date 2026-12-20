/** Test world builder for community/conversion tests: tenant, brands with verified accounts, products, markets, destinations/routes (operator role), policy, knowledge. Tests only. */
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { factEvidence } from '../helpers/signers.js';
import { freshBrand } from '../helpers/db.js';

export interface WorldAccount { id: string; platform: string; subject: string }
export interface WorldProduct { id: string; sku: string; title: string }
export interface World { tenantId: string; brandId: string; scope: { tenantId: string; brandId: string }; accounts: Record<string, WorldAccount>; products: WorldProduct[]; host: string; destId: string; slug: string }
let n = 0;
export async function makeWorld(app: Pool, op: Pool, o: { label?: string; platforms?: Array<'instagram' | 'facebook' | 'youtube' | 'tiktok'>; legalCountry?: string; products?: Array<{ title: string; priceMinor?: number | null; currency?: string; stock?: string }>;
  markets?: Array<{ id: string; locale: string; currency: string; ships: boolean }>; host?: string; tenant?: { tenantId: string }; autoClasses?: string[]; policy?: boolean; privateReply?: boolean; profileLink?: boolean; discounts?: boolean }): Promise<World> {
  const b = o.tenant ? await (async () => { const brandId = randomUUID(); await withScope(app, o.tenant!, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$4,'USD','America/New_York')`, [brandId, o.tenant!.tenantId, `b-${brandId.slice(0, 8)}`, o.label ?? 'w'])); return { tenantId: o.tenant!.tenantId, brandId }; })() : await freshBrand(app, o.label ?? 'w');
  const scope = { tenantId: b.tenantId, brandId: b.brandId }; const slug = `${o.label ?? 'w'}-${++n}-${randomUUID().slice(0, 4)}`.toLowerCase().replace(/[^a-z0-9-]/g, '');
  const accounts: Record<string, WorldAccount> = {};
  for (const platform of o.platforms ?? ['instagram']) {
    const subject = platform === 'youtube' ? `UC${randomUUID().replace(/-/g, '').slice(0, 20)}` : `${platform === 'tiktok' ? 'ttb_' : '1784'}${String(Date.now()).slice(-8)}${++n}${Math.floor(Math.random() * 1e6)}`;
    const id = await withScope(app, scope, async c => { const ev = await factEvidence(c, { tenantId: b.tenantId, brandId: b.brandId, kind: 'owner', subjectRef: subject });
      return (await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, token_ref, ownership_verified_at, ownership_evidence_id, legal_country) VALUES ($1,$2,$3,$4,'ACTIVE','keychain:oge/community/test',now(),$5,$6) RETURNING id`, [b.tenantId, b.brandId, platform, subject, ev, o.legalCountry ?? null])).rows[0].id as string; });
    accounts[platform] = { id, platform, subject };
  }
  const products: WorldProduct[] = [];
  for (const p of o.products ?? [{ title: 'Alpine Merino Sweater', priceMinor: 18900, currency: 'USD', stock: 'IN_STOCK' }]) {
    const sku = `SKU-${randomUUID().slice(0, 6)}`;
    const id = await withScope(app, scope, async c => (await c.query(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, price_minor, currency, stock_state) VALUES ($1,$2,$3,$4,'apparel',$5,$6,$7) RETURNING id`, [b.tenantId, b.brandId, sku, p.title, p.priceMinor === undefined ? 18900 : p.priceMinor, p.priceMinor === null ? null : (p.currency ?? 'USD'), p.stock ?? 'IN_STOCK'])).rows[0].id as string);
    products.push({ id, sku, title: p.title });
  }
  const markets = o.markets ?? [{ id: 'US', locale: 'en-US', currency: 'USD', ships: true }, { id: 'DE', locale: 'de-DE', currency: 'EUR', ships: true }, { id: 'CA', locale: 'en-CA', currency: 'CAD', ships: false }];
  await withScope(app, scope, async c => { for (const m of markets) await c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,$3,$4,$5,$6,'VALIDATED')`, [b.tenantId, b.brandId, m.id, m.locale, m.currency, m.ships]); });
  const host = o.host ?? `shop-${slug}.example.com`;
  const destId = await withScope(op, { tenantId: b.tenantId }, async c => {
    const d = (await c.query(`INSERT INTO oge.conversion_destinations(tenant_id, brand_id, host, created_by) VALUES ($1,$2,$3,'test-operator') RETURNING id`, [b.tenantId, b.brandId, host])).rows[0].id as string;
    for (const p of products) for (const m of markets) await c.query(`INSERT INTO oge.conversion_routes(tenant_id, brand_id, product_id, market_id, locale, destination_id, path, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'test-operator')`, [b.tenantId, b.brandId, p.id, m.id, m.locale, d, `/products/${p.sku.toLowerCase()}`]);
    return d; });
  if (o.policy !== false) await withScope(op, { tenantId: b.tenantId }, async c => { for (const a of Object.values(accounts)) await c.query(`INSERT INTO oge.community_policies(tenant_id, brand_id, account_id, enabled, auto_classes, authorized_until, approved_by, private_reply_enabled, profile_link_set, allow_discount_codes, reply_languages)
    VALUES ($1,$2,$3,true,$4,now() + interval '30 days','test-operator',$5,$6,$7,'{en,de,es,fr,tr,ru}')`, [b.tenantId, b.brandId, a.id, o.autoClasses ?? ['purchase_intent', 'price_question', 'availability', 'shipping_question', 'product_question', 'spam', 'scam_phishing', 'harassment'], o.privateReply ?? false, o.profileLink ?? true, o.discounts ?? false]); });
  return { ...b, scope, accounts, products, host, destId, slug };
}
export const approveKnowledge = (op: Pool, w: World, k: { kind: string; key: string; question?: string; answer: string; market?: string | null; lang?: string | null }) =>
  withScope(op, { tenantId: w.tenantId }, c => c.query(`INSERT INTO oge.community_knowledge(tenant_id, brand_id, kind, key, market, lang, question, answer, source, status, approved_by, approved_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'operator','APPROVED','test-operator',now()) RETURNING id`, [w.tenantId, w.brandId, k.kind, k.key, k.market ?? null, k.lang ?? null, k.question ?? null, k.answer]).then(r => r.rows[0].id as string));
