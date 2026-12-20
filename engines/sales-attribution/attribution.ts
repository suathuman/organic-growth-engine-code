/**
 * Order → publication attribution (master §14.2). Signals, strongest first:
 *   utm_content = oge-<publication uuid>      DIRECT_VERIFIED  (OGE-minted tracked link; already brand-checked when the order was applied)
 *   registered discount code                  ASSISTED_SIGNAL
 *   registered landing path                   ASSISTED_SIGNAL
 * Outcome per order: exactly one of
 *   attributed   — all signals agree on one publication; the strongest signal row is `credited` (a DB unique index forbids a 2nd credit)
 *   ambiguous    — signals point at DIFFERENT publications: every row AMBIGUOUS, nothing credited (no fake / double credit)
 *   unattributed — no signal: one UNATTRIBUTED row
 * Confidence is in basis points (not money, not float). Re-computation supersedes stale rows instead of deleting them.
 */
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';

export type AttributionOutcome = { outcome: 'attributed'; publicationId: string; method: string; class: string } | { outcome: 'ambiguous'; publicationIds: string[] } | { outcome: 'unattributed' };
const RANK: Record<string, number> = { utm_content: 3, discount_code: 2, landing_path: 1 };
const CONF: Record<string, number> = { utm_content: 9000, discount_code: 6000, landing_path: 4000 };

export const normalizeCode = (s: string) => s.trim().toUpperCase();
export function landingPath(url: string | null | undefined): string | null {
  if (!url) return null;
  try { const p = new URL(url, 'https://shop.invalid').pathname.replace(/\/+$/, ''); return p === '' ? '/' : p; } catch { return null; }
}

export async function registerAttributionCode(pool: Pool, scope: Scope, i: { brandId: string; kind: 'discount_code' | 'landing_path'; value: string; publicationId: string; createdBy: string }): Promise<void> {
  const v = i.kind === 'discount_code' ? normalizeCode(i.value) : (landingPath(i.value) ?? '');
  if (!v) throw new Error('empty attribution value');
  await withScope(pool, scope, c => c.query(`INSERT INTO oge.attribution_codes(tenant_id, brand_id, kind, value, publication_id, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [scope.tenantId, i.brandId, i.kind, v, i.publicationId, i.createdBy]));
}

interface Signal { method: string; publicationId: string; cls: 'DIRECT_VERIFIED' | 'ASSISTED_SIGNAL'; evidence: Record<string, unknown> }

/** Recomputes attribution for one order inside the caller's transaction. */
export async function attributeOrder(c: Client, orderId: string): Promise<AttributionOutcome> {
  const o = (await c.query(`SELECT o.id, o.tenant_id, o.brand_id, o.attributed_publication_id, o.attribution_source, o.source_inbox_id, x.discount_codes, x.landing_site
    FROM oge.orders o LEFT JOIN oge.order_extras x ON x.order_id = o.id WHERE o.id = $1`, [orderId])).rows[0];
  if (!o) throw new Error('order not found');
  const sig: Signal[] = [];
  if (o.attributed_publication_id) sig.push({ method: 'utm_content', publicationId: o.attributed_publication_id, cls: 'DIRECT_VERIFIED', evidence: { source: o.attribution_source } });
  const codes: string[] = (o.discount_codes ?? []).map(normalizeCode);
  if (codes.length) for (const r of (await c.query(`SELECT value, publication_id FROM oge.attribution_codes WHERE brand_id=$1 AND kind='discount_code' AND value = ANY($2::text[])`, [o.brand_id, codes])).rows)
    sig.push({ method: 'discount_code', publicationId: r.publication_id, cls: 'ASSISTED_SIGNAL', evidence: { code: r.value } });
  const lp = landingPath(o.landing_site);
  if (lp) for (const r of (await c.query(`SELECT value, publication_id FROM oge.attribution_codes WHERE brand_id=$1 AND kind='landing_path' AND value=$2`, [o.brand_id, lp])).rows)
    sig.push({ method: 'landing_path', publicationId: r.publication_id, cls: 'ASSISTED_SIGNAL', evidence: { path: r.value } });

  const pubs = [...new Set(sig.map(s => s.publicationId))];
  // existing rows are first un-credited so the single-credit unique index never trips while re-crediting
  await c.query(`UPDATE oge.attribution_links SET credited=false WHERE order_id=$1 AND credited`, [orderId]);
  const upsert = (s: { method: string; pub: string | null; cls: string; conf: number; credited: boolean; evidence: unknown }) => c.query(
    `INSERT INTO oge.attribution_links(tenant_id, brand_id, order_id, publication_id, method, attribution_class, confidence_bp, credited, evidence, source_inbox_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
     ON CONFLICT (tenant_id, order_id, method, (coalesce(publication_id, '00000000-0000-0000-0000-000000000000'::uuid)))
     DO UPDATE SET attribution_class=EXCLUDED.attribution_class, confidence_bp=EXCLUDED.confidence_bp, credited=EXCLUDED.credited, evidence=EXCLUDED.evidence, source_inbox_id=EXCLUDED.source_inbox_id, computed_at=now()`,
    [o.tenant_id, o.brand_id, orderId, s.pub, s.method, s.cls, s.conf, s.credited, JSON.stringify(s.evidence), o.source_inbox_id]);
  const keep = new Set<string>();
  const key = (m: string, p: string | null) => `${m}|${p ?? ''}`;
  let out: AttributionOutcome;
  if (pubs.length === 0) { await upsert({ method: 'none', pub: null, cls: 'UNATTRIBUTED', conf: 10000, credited: false, evidence: {} }); keep.add(key('none', null)); out = { outcome: 'unattributed' }; }
  else if (pubs.length === 1) {
    const best = [...sig].sort((a, b) => RANK[b.method]! - RANK[a.method]!)[0]!;
    for (const s of sig) { await upsert({ method: s.method, pub: s.publicationId, cls: s.cls, conf: CONF[s.method]!, credited: s === best, evidence: s.evidence }); keep.add(key(s.method, s.publicationId)); }
    out = { outcome: 'attributed', publicationId: pubs[0]!, method: best.method, class: best.cls };
  } else {
    for (const s of sig) { await upsert({ method: s.method, pub: s.publicationId, cls: 'AMBIGUOUS', conf: CONF[s.method]!, credited: false, evidence: { ...s.evidence, conflictingPublications: pubs.length } }); keep.add(key(s.method, s.publicationId)); }
    out = { outcome: 'ambiguous', publicationIds: pubs };
  }
  for (const r of (await c.query(`SELECT id, method, publication_id, attribution_class FROM oge.attribution_links WHERE order_id=$1`, [orderId])).rows)
    if (!keep.has(key(r.method, r.publication_id)) && r.attribution_class !== 'SUPERSEDED')
      await c.query(`UPDATE oge.attribution_links SET attribution_class='SUPERSEDED', credited=false, computed_at=now() WHERE id=$1`, [r.id]);
  return out;
}

/**
 * Learning input: credited outcomes per publication, VERIFIED orders only. "Verified" is structural (orders cannot exist without an
 * ACCEPTED inbox event — DB trigger; credited links additionally require a shopify/shopify-admin inbox event — trigger
 * oge.order_child_guard, which only tenant sessions can satisfy, so no caller-supplied number can reach this query); this excludes test, cancelled and unpaid orders and
 * (by default) every non-DIRECT_VERIFIED link. Money is returned per currency, never mixed.
 */
export async function creditedOutcomesByPublication(pool: Pool, scope: Scope, o: { directOnly?: boolean } = {}) {
  return withScope(pool, scope, async c => (await c.query(`
    SELECT l.brand_id, l.publication_id, ord.currency, count(*)::int AS orders, sum(ord.total_minor - ord.refunded_minor)::text AS net_minor
    FROM oge.attribution_links l JOIN oge.orders ord ON ord.id = l.order_id
    WHERE l.credited AND NOT ord.is_test AND ord.cancelled_at IS NULL AND ord.financial_status IN ('paid','partially_refunded')
      AND ($1::boolean = false OR l.attribution_class = 'DIRECT_VERIFIED')
    GROUP BY l.brand_id, l.publication_id, ord.currency ORDER BY 1,2,3`, [o.directOnly ?? true])).rows.map(r => ({ brandId: r.brand_id as string, publicationId: r.publication_id as string, currency: String(r.currency).trim(), orders: r.orders as number, netMinor: r.net_minor as string })));
}
