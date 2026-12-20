/** Verified fact gathering for replies. Everything a reply may state comes from here (DB rows of THIS brand), never from the comment. */
import type { Client } from '../../infrastructure/database/db.js';
import { formatMoney, type PostIdentity } from '../conversion/router.js';
import { emptyFacts, type FactSet } from './verifier.js';
import { parseCanonical } from '../publishing-engine/manifest.js';
import { extractNumbersLike, extractUrls, normalizeText } from './text.js';

export interface ProductFacts { id: string; sku: string; title: string; stock: string; price: { minor: number; currency: string } | null; updatedAt: Date }
export async function loadProductFacts(c: Client, brandId: string, productId: string): Promise<ProductFacts | null> {
  const r = (await c.query(`SELECT id, sku, title, stock_state, price_minor, currency, updated_at FROM oge.products WHERE id=$1 AND brand_id=$2`, [productId, brandId])).rows[0];
  return r ? { id: r.id, sku: r.sku, title: r.title, stock: r.stock_state, price: r.price_minor !== null ? { minor: Number(r.price_minor), currency: r.currency } : null, updatedAt: r.updated_at } : null;
}

/** Acceptance G6: the product of a post OGE published itself is known from OUR publication's manifest (`productId`, digest-verified canonical text) —
 *  no operator row needed. Exact `remote_id` equality (same key 0032 uses), same platform, this brand only (RLS scope + explicit predicate); the product
 *  must still be one of the brand's products. Returns null for posts OGE did not publish (operator knowledge rows remain the path for those). */
export async function productOfOwnPost(c: Client, brandId: string, platform: string, postRef: string): Promise<string | null> {
  const rows = (await c.query(`SELECT m.canonical, m.digest FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id AND m.tenant_id=p.tenant_id
      WHERE p.brand_id=$1 AND p.remote_id=$2 AND p.state IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED','ACKNOWLEDGED','REMOTE_PROCESSING','QUARANTINED') AND m.canonical::jsonb->>'platform'=$3
      ORDER BY p.created_at DESC LIMIT 2`, [brandId, postRef, platform])).rows as Array<{ canonical: string; digest: string }>;
  const ids = new Set<string>();
  for (const r of rows) { try { const { manifest, digest } = parseCanonical(r.canonical); if (digest === r.digest && manifest.brandId === brandId && manifest.platform === platform) ids.add(manifest.productId); } catch { /* unreadable manifest: ignore */ } }
  if (ids.size !== 1) return null;                                                   // none, or ambiguous → never guess
  const id = [...ids][0]!; return (await c.query(`SELECT 1 FROM oge.products WHERE id=$1 AND brand_id=$2`, [id, brandId])).rowCount ? id : null;
}

/** DM attribution: which post is this comment on? OGE's own publication (exact remote_id + platform, this brand) with its brief's objective,
 *  else the provider media id. Never guesses between two publications. */
export async function postIdentityOf(c: Client, brandId: string, platform: string, postRef: string | null): Promise<PostIdentity | null> {
  if (!postRef) return null;
  const rows = (await c.query(`SELECT p.id, b.content_objective FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id AND m.tenant_id=p.tenant_id
      LEFT JOIN oge.creative_briefs b ON b.id=p.creative_brief_id AND b.brand_id=p.brand_id
      WHERE p.brand_id=$1 AND p.remote_id=$2 AND m.canonical::jsonb->>'platform'=$3 ORDER BY p.created_at DESC LIMIT 2`, [brandId, postRef, platform])).rows as Array<{ id: string; content_objective: string | null }>;
  if (rows.length === 1) return { postId: `oge-${rows[0]!.id}`, objective: (rows[0]!.content_objective as PostIdentity['objective']) ?? null };
  const m = postRef.replace(/[^0-9A-Za-z_]/g, '').slice(-64);
  return m ? { postId: `m-${m}`, objective: null } : null;
}

/** Which of the BRAND'S OWN products is meant: our own publication's manifest > post mapping (operator-approved, for posts OGE did not publish) > unique title-token match > the only product. Comment text only SELECTS a row; it is never copied. */
export async function resolveProduct(c: Client, brandId: string, a: { platform: string; postRef: string | null; text: string }): Promise<string | null> {
  if (a.postRef) {
    const own = await productOfOwnPost(c, brandId, a.platform, a.postRef); if (own) return own;
    const m = (await c.query(`SELECT answer FROM oge.community_knowledge WHERE brand_id=$1 AND kind='brand_fact' AND key=$2 AND status='APPROVED' AND (valid_until IS NULL OR valid_until > now()) LIMIT 1`, [brandId, `post_product:${a.platform}:${a.postRef}`])).rows[0];
    if (m && /^[0-9a-f-]{36}$/i.test(m.answer)) { const ok = await c.query(`SELECT 1 FROM oge.products WHERE id=$1 AND brand_id=$2`, [m.answer, brandId]); if (ok.rowCount) return m.answer; }
  }
  const prods = (await c.query(`SELECT id, title FROM oge.products WHERE brand_id=$1`, [brandId])).rows as Array<{ id: string; title: string }>;
  if (prods.length === 1) return prods[0]!.id;
  const toks = (s: string) => new Set(normalizeText(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 4));
  const ct = toks(a.text); const scored = prods.map(p => ({ id: p.id, s: [...toks(p.title)].filter(w => ct.has(w)).length })).filter(x => x.s > 0).sort((x, y) => y.s - x.s);
  if (scored.length && (scored.length === 1 || scored[0]!.s > scored[1]!.s)) return scored[0]!.id;
  return null;
}

export interface KnowledgeRow { id: string; kind: string; key: string; question: string | null; answer: string; market: string | null; lang: string | null }
export async function approvedKnowledge(c: Client, brandId: string, kinds: string[], now: Date): Promise<KnowledgeRow[]> {
  return (await c.query(`SELECT id, kind, key, question, answer, market, lang FROM oge.community_knowledge WHERE brand_id=$1 AND status='APPROVED' AND kind = ANY($2) AND (valid_until IS NULL OR valid_until > $3)`, [brandId, kinds, now])).rows;
}
const STOPWORDS = new Set(['the', 'and', 'this', 'that', 'does', 'what', 'with', 'have', 'your', 'from', 'wie', 'ist', 'das', 'der', 'die', 'und', 'ein', 'eine', 'for', 'are', 'you', 'can', 'how']);
const tokens = (s: string) => new Set(normalizeText(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3 && !STOPWORDS.has(w)));
/** Best approved FAQ for a question: token overlap against the approved question text (>=2 shared tokens and >=60% of the FAQ question's tokens). */
export function matchFaq(text: string, rows: KnowledgeRow[], lang: string): KnowledgeRow | null {
  const ct = tokens(text); let best: { r: KnowledgeRow; score: number } | null = null;
  for (const r of rows) {
    if (r.kind !== 'faq' || !r.question || (r.lang && r.lang !== lang)) continue;
    const qt = tokens(r.question); if (!qt.size) continue;
    const shared = [...qt].filter(t => ct.has(t)).length; const score = shared / qt.size;
    if (shared >= 2 && score >= 0.6 && (!best || score > best.score)) best = { r, score };
  }
  return best?.r ?? null;
}
export function countryName(market: string, lang: string): string { try { return new Intl.DisplayNames([lang === 'und' ? 'en' : lang], { type: 'region' }).of(market) ?? market; } catch { return market; } }

export async function allowedHosts(c: Client, brandId: string): Promise<string[]> {
  return (await c.query(`SELECT host FROM oge.conversion_destinations WHERE brand_id=$1 AND status='active'`, [brandId])).rows.map(r => r.host as string);
}
/** merge numbers/urls of an APPROVED policy text into the allowed sets (operator-approved content may state them) */
export function allowApprovedText(f: FactSet, text: string) {
  f.approvedPolicyText.push(text); const n = extractNumbersLike(text);
  f.money.push(...n.money); f.percents.push(...n.percents); f.codes.push(...n.codes);
  for (const u of extractUrls(text)) f.urls.push(u.raw);   // hosts are NOT added: an approved text can only link to this brand's registered destinations
}
/** An APPROVED template with {{placeholders}}: each literal segment between placeholders is approved text (verbatim-stripped before the
 *  forbidden-claim scan, like any approved answer); the placeholder values themselves are still checked against the fact sets. */
export function allowApprovedTemplate(f: FactSet, tpl: string) {
  for (const seg of tpl.split(/\{\{\s*[a-z_]+\s*\}\}/)) { const t = normalizeText(seg).trim(); if (t.length >= 3) allowApprovedText(f, t); }
}
export { emptyFacts, formatMoney };
