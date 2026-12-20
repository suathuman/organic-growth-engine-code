/**
 * Actor discovery (Extension 004: "continuously discover, evaluate, integrate Actors"). Store search + actor detail + build input
 * schema -> candidate registry (oge.actor_candidates). Discovery is read-only against Apify (GET /store, /actors/{id},
 * /actor-builds/{id}); it never runs anything and never spends. Candidates are NOT runnable until evaluated and adopted.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { ApifyClient, mapPricing } from '../../integrations/apify/client.js';

export interface InputFlags { loginRequired: boolean; usesProxy: boolean; requiresCookies: boolean; propertyNames: string[] }
const CREDENTIAL = /(^|_)(cookie|cookies|password|passwd|login|session(id)?|credential|credentials|auth(token)?|apikey|token)(_|$)/i;
/** Credentialed Actors (needs the user's own login/cookies) are out of scope: using accounts we are not authorized for is A3/A4. */
export function analyzeInputSchema(schema: unknown): InputFlags {
  const props = (typeof schema === 'object' && schema !== null ? (schema as { properties?: Record<string, unknown> }).properties : undefined) ?? {};
  const names = Object.keys(props); const required = new Set(Array.isArray((schema as { required?: unknown })?.required) ? (schema as { required: string[] }).required : []);
  const cred = names.filter(n => CREDENTIAL.test(n.replace(/([a-z])([A-Z])/g, '$1_$2')));
  return { loginRequired: cred.some(n => required.has(n)) || cred.some(n => /password|login|credential/i.test(n)), requiresCookies: cred.some(n => /cookie/i.test(n)), usesProxy: names.some(n => /proxy/i.test(n)), propertyNames: names.slice(0, 60) };
}
export function inferPlatforms(...texts: unknown[]): string[] {
  const t = texts.map(x => (typeof x === 'string' ? x : Array.isArray(x) ? x.join(' ') : '')).join(' ').toLowerCase(); const out: string[] = [];
  for (const [p, rx] of [['tiktok', /tiktok/], ['instagram', /instagram|\big\b/], ['youtube', /youtube/], ['facebook', /facebook|\bfb\b/]] as const) if (rx.test(t)) out.push(p);
  return out;
}

export interface Candidate { id: string; actorId: string; storePricingModel: string; mappedPricingModel: string; pricePerUnitUsd: number | null; latestBuildId: string | null; platforms: string[]; inputFlags: InputFlags; stats: Record<string, unknown> }

export async function discoverActors(pool: Pool, tenantId: string, client: ApifyClient, q: { search: string; limit?: number; pricingModel?: 'FREE' | 'PRICE_PER_DATASET_ITEM' | 'PAY_PER_EVENT' }): Promise<{ candidates: Candidate[]; skipped: Array<{ actorId: string; reason: string }> }> {
  const items = await client.searchStore({ search: q.search, limit: q.limit ?? 10, includeInputSchema: true, ...(q.pricingModel && { pricingModel: q.pricingModel }) });
  const candidates: Candidate[] = []; const skipped: Array<{ actorId: string; reason: string }> = [];
  for (const it of items) {
    const username = typeof it.username === 'string' ? it.username : '', name = typeof it.name === 'string' ? it.name : ''; const actorId = `${username}/${name}`;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(actorId)) { skipped.push({ actorId, reason: 'bad_actor_id' }); continue; }
    const cp = (it.currentPricingInfo ?? {}) as { pricingModel?: string; pricePerUnitUsd?: number };
    let detail: Record<string, unknown> | null = null; try { detail = await client.getActor(actorId); } catch { detail = null; }
    const latest = (detail?.taggedBuilds as { latest?: { buildId?: string } } | undefined)?.latest?.buildId ?? null;
    let schema: unknown = it.inputSchema ?? null, schemaBuild: string | null = null;
    if (!schema && latest) { try { schema = await client.getBuildInputSchema(latest); schemaBuild = latest; } catch { schema = null; } }
    const st = (detail?.stats as { publicActorRunStats30Days?: { FAILED?: number; 'TIMED-OUT'?: number; TOTAL?: number } } | undefined)?.publicActorRunStats30Days;
    const stats = { runs30d: st?.TOTAL ?? null, failed30d: st ? (st.FAILED ?? 0) + (st['TIMED-OUT'] ?? 0) : null, rating: (it.stats as { actorReviewRating?: number } | undefined)?.actorReviewRating ?? null, users: (it.stats as { totalUsers?: number } | undefined)?.totalUsers ?? null };
    const flags = analyzeInputSchema(schema); const platforms = inferPlatforms(actorId, it.title, it.description, it.categories);
    const row = await withScope(pool, { tenantId }, async c => (await c.query(`INSERT INTO oge.actor_candidates(tenant_id, actor_id, title, store_pricing_model, price_per_unit_usd, unit_name, mapped_pricing_model, stats, input_schema, input_schema_build_id, latest_build_id, input_flags, platforms)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb,$13)
      ON CONFLICT (tenant_id, actor_id) DO UPDATE SET last_seen_at=now(), stats=EXCLUDED.stats, input_schema=COALESCE(EXCLUDED.input_schema, oge.actor_candidates.input_schema), latest_build_id=COALESCE(EXCLUDED.latest_build_id, oge.actor_candidates.latest_build_id),
        input_flags=EXCLUDED.input_flags, store_pricing_model=EXCLUDED.store_pricing_model, price_per_unit_usd=EXCLUDED.price_per_unit_usd, mapped_pricing_model=EXCLUDED.mapped_pricing_model RETURNING id`,
      [tenantId, actorId, typeof it.title === 'string' ? it.title : null, cp.pricingModel ?? 'unknown', typeof cp.pricePerUnitUsd === 'number' ? cp.pricePerUnitUsd : null, null, mapPricing(cp.pricingModel), JSON.stringify(stats), schema ? JSON.stringify(schema) : null, schemaBuild, latest, JSON.stringify(flags), platforms])).rows[0]);
    candidates.push({ id: row.id, actorId, storePricingModel: cp.pricingModel ?? 'unknown', mappedPricingModel: mapPricing(cp.pricingModel), pricePerUnitUsd: typeof cp.pricePerUnitUsd === 'number' ? cp.pricePerUnitUsd : null, latestBuildId: latest, platforms, inputFlags: flags, stats });
  }
  return { candidates, skipped };
}
