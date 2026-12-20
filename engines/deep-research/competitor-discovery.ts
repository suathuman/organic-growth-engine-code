/**
 * Competitor / related-account discovery from COLLECTED data (no extra fetch): accounts that share the seed accounts' recurring
 * hashtags, accounts mentioned by seed posts, and hashtags worth researching next. Output goes to oge.research_targets as
 * CANDIDATE rows keyed by canonical lower-case refs (dedup by canonical id). Seeds themselves are never re-added.
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import type { CollectedPost, OutlierFinding } from '../trend-intelligence/research-signals.js';

const GENERIC_TAGS = new Set(['fyp', 'foryou', 'foryoupage', 'viral', 'trending', 'xyzbca', 'ootd', 'reels', 'shorts', 'explore', 'tiktok', 'instagram', 'youtube']);
export const canonicalRef = (s: string) => s.trim().replace(/^[@#]/, '').toLowerCase();
export interface RelatedAccount { ref: string; score: number; via: string[] }
export interface Discovery { accounts: RelatedAccount[]; hashtags: Array<{ ref: string; count: number }> }

export function discoverRelated(posts: CollectedPost[], o: { seedAccounts: string[]; knownAccounts: string[]; knownHashtags: string[]; outliers?: OutlierFinding[]; minSeedTagPosts?: number; maxAccounts?: number }): Discovery {
  const seeds = new Set(o.seedAccounts.map(canonicalRef)), known = new Set([...o.knownAccounts, ...o.seedAccounts].map(canonicalRef)), knownTags = new Set(o.knownHashtags.map(canonicalRef));
  const authorOf = (p: CollectedPost) => (p.attrs.author ? canonicalRef(p.attrs.author) : null);
  const seedPosts = posts.filter(p => { const a = authorOf(p); return !!a && seeds.has(a); });
  const tagCount = new Map<string, number>(); for (const p of seedPosts) for (const t of new Set(p.attrs.hashtags)) if (!GENERIC_TAGS.has(t)) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
  const seedTags = new Map([...tagCount].filter(([, n]) => n >= (o.minSeedTagPosts ?? 2)));
  const wins = new Map<string, number>(); for (const f of o.outliers ?? []) { const a = authorOf(f.post); if (f.verdict === 'outlier_success' && a) wins.set(a, (wins.get(a) ?? 0) + 1); }
  const acc = new Map<string, RelatedAccount>(); const add = (ref: string, score: number, via: string) => { if (!ref || known.has(ref)) return; const a = acc.get(ref) ?? { ref, score: 0, via: [] }; a.score += score; if (!a.via.includes(via)) a.via.push(via); acc.set(ref, a); };
  for (const p of seedPosts) for (const m of p.attrs.mentions) add(canonicalRef(m), 2, `mentioned by @${p.attrs.author}`);
  for (const p of posts) { const a = authorOf(p); if (!a || seeds.has(a)) continue; const shared = p.attrs.hashtags.filter(t => seedTags.has(t)); for (const t of shared) add(a, 1 / Math.sqrt(seedTags.get(t)!), `shares #${t}`); }
  for (const a of acc.values()) a.score = Number((a.score + (wins.get(a.ref) ?? 0)).toFixed(4));
  return { accounts: [...acc.values()].sort((x, y) => y.score - x.score || x.ref.localeCompare(y.ref)).slice(0, o.maxAccounts ?? 20),
    hashtags: [...seedTags].filter(([t]) => !knownTags.has(t)).map(([ref, count]) => ({ ref, count })).sort((a, b) => b.count - a.count) };
}

export async function persistDiscovered(pool: Pool, scope: Scope & { brandId: string }, platform: string, d: Discovery): Promise<{ accounts: number; hashtags: number }> {
  return withScope(pool, scope, async c => {
    let a = 0, h = 0;
    for (const x of d.accounts) a += (await c.query(`INSERT INTO oge.research_targets(tenant_id, brand_id, platform, kind, canonical_ref, origin, origin_ref, status, score) VALUES ($1,$2,$3,'account',$4,'discovered_related',$5,'CANDIDATE',$6) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, platform, x.ref, x.via.join('; ').slice(0, 300), x.score])).rowCount ?? 0;
    for (const x of d.hashtags) h += (await c.query(`INSERT INTO oge.research_targets(tenant_id, brand_id, platform, kind, canonical_ref, origin, origin_ref, status, score) VALUES ($1,$2,$3,'hashtag',$4,'discovered_hashtag',$5,'CANDIDATE',$6) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, platform, x.ref, `recurring in ${x.count} seed posts`, x.count])).rowCount ?? 0;
    return { accounts: a, hashtags: h };
  });
}
