/**
 * Closed-loop next-cycle planner (production). It reads ONLY database state that the system measured or recorded itself — post snapshots
 * (fixed age), attributed orders, experiments + their decisions, lessons, research insights, budget accounts, publication/brief state — and decides,
 * per brand: (1) research needed? (2) which brief to draft next (product, platform, market, insight ids) (3) which experiment to start / how units
 * are assigned (posting windows) (4) the posting window per brand market (a concluded, better arm wins). No caller-supplied numbers.
 * Every decision is written as a rationale record (audit `plan.next_cycle`, + `plan.window` read by release_prepare) citing the evidence ids used.
 *
 * Fairness across 5+ brands: a global slot budget per tick is dealt ROUND-ROBIN (one slot per eligible brand per round, least-recently-planned
 * first) and each brand is capped by ITS OWN remaining LLM + generation budget and its open-brief headroom — a rich or busy brand cannot take slots
 * from a poor one, and a brand without budget is never planned (reason recorded), not silently skipped.
 */
import type { Objective } from '../creative-intelligence/engagement.js';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { enqueue, ConflictError } from '../orchestrator/tasks.js';
import { activeInsights } from '../deep-research/insights.js';
import { activeLessons, designExperiment, startExperiment } from '../learning/experiments.js';
import { localDate } from '../sales-attribution/kpi.js';
import { PLATFORM_SPECS, isPlatform } from '../publishing-engine/platforms.js';
import { tiktokBusinessEligible } from '../publishing-engine/preflight.js';
import { ownerCadenceOf, ownerPlatformCap, parseOwnerOverrides, type OwnerCadence } from './owner-overrides.js';

export interface Window { hh: number; mm: number; durationMin?: number }
export const windowName = (w: Window) => `w${String(w.hh).padStart(2, '0')}${String(w.mm).padStart(2, '0')}${w.durationMin ? `d${w.durationMin}` : ''}`;
export const parseWindowName = (arm: string): Window | null => { const m = /^w(\d{2})(\d{2})(?:d(\d+))?$/.exec(arm); return m ? { hh: Number(m[1]), mm: Number(m[2]), ...(m[3] && { durationMin: Number(m[3]) }) } : null; };
/** Default evening window per market (local wall time) and the alternate arm tested against it. */
export const DEFAULT_WINDOWS: Record<string, { control: Window; alt: Window }> = {
  US: { control: { hh: 18, mm: 30, durationMin: 180 }, alt: { hh: 12, mm: 15, durationMin: 180 } }, GB: { control: { hh: 19, mm: 0, durationMin: 180 }, alt: { hh: 12, mm: 30, durationMin: 180 } },
  DE: { control: { hh: 19, mm: 0, durationMin: 180 }, alt: { hh: 12, mm: 0, durationMin: 180 } }, CA: { control: { hh: 18, mm: 30, durationMin: 180 }, alt: { hh: 12, mm: 15, durationMin: 180 } },
};
const FALLBACK = { control: { hh: 18, mm: 30, durationMin: 180 }, alt: { hh: 12, mm: 15, durationMin: 180 } };

export interface PlannerPolicy {
  now: Date; maxBriefsPerTick: number; perBrandMaxOpenBriefs: number; perBrandMaxBriefsPerDay: number; minInsights: number; minLlmBudgetMinor: number; minGenBudgetMinor: number;
  experimentMinUnits: number; researchEveryDays: number;
  /** Market → control/alternate posting window (local wall time). Default: DEFAULT_WINDOWS. */
  windows?: Record<string, { control: Window; alt: Window }>;
}
export const DEFAULT_POLICY = (now: Date): PlannerPolicy => ({ now, maxBriefsPerTick: 6, perBrandMaxOpenBriefs: 2, perBrandMaxBriefsPerDay: 2, minInsights: 1, minLlmBudgetMinor: 150, minGenBudgetMinor: 100, experimentMinUnits: 5, researchEveryDays: 1 });

/** Outcome of the shared "can publish" assessment of one platform for one brand. */
export interface PublishAbility { ok: boolean; reasons: string[] }

export interface BrandInputs {
  brandId: string; slug: string; tz: string; markets: { market: string; locale: string }[];
  insights: { id: string; confidence: number; category: string }[];
  products: { id: string; title: string; briefs: number }[];
  /** ENG-01: products that exist but are not sellable yet (no price / stock / READY fulfilment) — usable for REACH briefs only (no link, no offer). */
  prelaunchProducts?: { id: string; title: string; briefs: number }[];
  /** ENG-01: the brand's content-objective mix from its DNA (brand data). Absent = every brief is the original commercial (convert) brief. */
  contentMix?: Partial<Record<Objective, number>> | null;
  platforms: { platform: string; accounts: number; posts: number; medianViews48h: number | null; ordersPer1kViews: number | null; snapshotIds: string[];
    /** WARM-01: age in days of the YOUNGEST active account on this platform (null/undefined = unknown → treated as warmed up, legacy). */
    accountAgeDays?: number | null;
    /** G1: can this platform actually publish for the brand? (ACTIVE verified account + live, unexpired, automatable capability + policy not denied + disclosure route usable). Undefined = not assessed (treated as publishable). */
    publish?: PublishAbility;
    /** G1: briefs drafted/queued for this platform in the last 14 days — the rotation key (does NOT wait for a 48 h measurement). */
    drafted?: number; unresolvedQuarantine?: number; recentBad?: number; recentVerified?: number;
    /** O7: briefs for this platform created in the last 24 h + brief_draft jobs still pending for it (the per-platform daily count under an owner cadence) */
    today?: number;
    /** O7: brief_draft jobs (ANY state, incl. failed) created for this platform since local midnight — the next per-platform slot index (a failed slot's
     *  key is never reused, so a terminally failed draft cannot freeze the platform's day) */
    slotBase?: number }[];
  /** O7: per-brand OWNER cadence override (audit `brand.owner_overrides`, source + date). Absent = the warm-up defaults (one platform per tick, brand-level caps). */
  ownerCadence?: OwnerCadence | null;
  openBriefs: number; briefsToday: number; pendingDrafts: number; lastPlannedAt: number;
  /** ENG-01: lifetime brief count of the brand — the content-mix slot key (a per-day key would restart the mix every day and never reach the low-share objectives). */
  briefsTotal?: number;
  /** drafts retired today by retireStaleDrafts (G3): they never became content, so they must not use up the day's brief allowance */
  retiredStaleToday?: number;
  llmRemainingMinor: number | null; genRemainingMinor: number | null;
  runningPostingExperiment: { id: string } | null;
  concludedPostingExperiment: { id: string; decision: string; arms: string[]; control: string } | null;
  lessons: { id: string; status: string; statement: string }[];
}

/** Drafts an unmeasured platform may have awaiting an outcome before it yields to measured platforms (G1). */
export const EXPLORE_DRAFTS = 2;
const median = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

/** Acceptance G3: drafts whose cited research insight is no longer active/unexpired can never be approved (DB trigger) and used to
 *  block a brand's planning forever (counted as open briefs). Retire them (draft → retired; nothing deleted) so the next cycle
 *  re-drafts from current evidence. Returns the retired brief ids. */
export async function retireStaleDrafts(pool: Pool, tenantId: string, brandId: string, now: Date): Promise<string[]> {
  return withScope(pool, { tenantId, brandId }, async c => {
    const stale = (await c.query(`SELECT b.id FROM oge.creative_briefs b WHERE b.status='draft' AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(b.evidence_refs) e WHERE e->>'kind'='research_insight' AND NOT EXISTS (
          SELECT 1 FROM oge.research_insights i WHERE i.id::text = e->>'ref' AND i.status='active' AND i.expires_at > $1))`, [now])).rows.map(r => r.id as string);
    for (const id of stale) {
      await c.query(`UPDATE oge.creative_briefs SET status='retired' WHERE id=$1 AND status='draft'`, [id]);
      await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'planner','brief.retired_stale_insight','creative_brief',$3,'{}')`, [tenantId, brandId, id]);
    }
    return stale;
  });
}

/** G1: per platform, can the brand's ACTIVE accounts actually publish autonomously? The SAME conditions the publish preflight enforces (so the planner never drafts for a route that
 *  preflight will deny/hold/assist): verified owner + credential + no open challenge, a LIVE unexpired capability with automation 'true' covering the market, policy (TikTok only through
 *  the eligible Business route), and a usable disclosure route (synthetic media needs `ai_label_supported`, the platform must not forbid the label). A platform is publishable when ONE account passes. */
export async function assessPublishAbility(c: import('../../infrastructure/database/db.js').Client, now: Date, market?: string | null): Promise<Map<string, PublishAbility>> {
  const mk = market ?? ((await c.query(`SELECT market_id FROM oge.brand_markets WHERE status='VALIDATED' ORDER BY market_id LIMIT 1`)).rows[0]?.market_id as string | undefined) ?? null;
  const rows = (await c.query(`SELECT a.id, a.brand_id, a.platform, a.token_ref IS NOT NULL AS tok, a.ownership_verified_at IS NOT NULL AS own, a.challenge_open, cap.provider, cap.status AS cstatus, cap.allowed_automation, cap.valid_until, cap.markets,
      cap.ai_label_supported, cap.own_brand_label_supported, cap.evidence_ids, cap.id AS cap_id
    FROM oge.account_registry a LEFT JOIN LATERAL (SELECT * FROM oge.capability_registry k WHERE k.account_id=a.id AND k.operation='publish_short_video' ORDER BY k.revision DESC LIMIT 1) cap ON true WHERE a.status='ACTIVE'`)).rows;
  const out = new Map<string, PublishAbility>();
  for (const a of rows) {
    const why: string[] = [];
    if (!a.tok) why.push('no_credential_ref'); if (!a.own) why.push('account_ownership_unverified'); if (a.challenge_open) why.push('account_challenge_open');
    if (!a.cap_id) why.push('no_capability');
    else {
      if (a.cstatus === 'BLOCKED') why.push('capability_blocked'); else if (!['LIVE_VERIFIED', 'OPERATIONAL'].includes(a.cstatus)) why.push(`capability_not_live:${a.cstatus}`);
      if (a.allowed_automation !== 'true') why.push(`automation_${a.allowed_automation}`);
      if (!(a.valid_until instanceof Date) || a.valid_until.getTime() <= now.getTime()) why.push('capability_expired');
      if (mk && !(a.markets as string[]).includes(mk)) why.push('capability_market_not_covered');
      if (a.own_brand_label_supported !== 'true') why.push('own_brand_label_unverified');
      if (a.ai_label_supported !== 'true') why.push('ai_label_unverified');
      if (isPlatform(a.platform as unknown) && PLATFORM_SPECS[a.platform as keyof typeof PLATFORM_SPECS].disclosure.ai_label === 'none') why.push('ai_label_unsupported_on_platform');
      if (a.platform === 'tiktok') {
        if (a.provider !== 'tiktok_business') why.push('tiktok_private_direct_post_not_allowed');
        else if (!(await tiktokBusinessEligible(c, { evidence_ids: a.evidence_ids }, { brandId: a.brand_id, accountId: a.id }, now))) why.push('tiktok_business_not_eligible');
      }
    }
    const prev = out.get(a.platform); if (!prev || (!prev.ok && (why.length === 0 || why.length < prev.reasons.length))) out.set(a.platform, { ok: why.length === 0, reasons: why });
  }
  return out;
}

/** DB-only reads for one brand. */
export async function readBrandInputs(pool: Pool, tenantId: string, brandId: string, now: Date): Promise<BrandInputs> {
  const T = { tenantId }; const B = { tenantId, brandId };
  const brand = (await withScope(pool, T, c => c.query(`SELECT slug, timezone FROM oge.brands WHERE id=$1`, [brandId]))).rows[0];
  const base = await withScope(pool, B, async c => ({
    markets: (await c.query(`SELECT market_id, content_locale FROM oge.brand_markets WHERE status='VALIDATED' ORDER BY market_id`)).rows.map(r => ({ market: r.market_id as string, locale: r.content_locale as string })),
    products: (await c.query(`SELECT p.id, p.title, (SELECT count(*)::int FROM oge.creative_briefs b WHERE b.product_id=p.id) AS briefs FROM oge.products p WHERE p.stock_state IN ('IN_STOCK','LOW') AND p.fulfillment_state='READY' AND p.price_minor IS NOT NULL ORDER BY briefs, p.created_at, p.id`)).rows,
    prelaunch: (await c.query(`SELECT p.id, p.title, (SELECT count(*)::int FROM oge.creative_briefs b WHERE b.product_id=p.id) AS briefs FROM oge.products p WHERE NOT (p.stock_state IN ('IN_STOCK','LOW') AND p.fulfillment_state='READY' AND p.price_minor IS NOT NULL) ORDER BY briefs, p.created_at, p.id`)).rows,
    contentMix: ((await c.query(`SELECT detail->'contentMix' AS mix FROM oge.audit_events WHERE action='brand.dna' ORDER BY at DESC, id DESC LIMIT 1`)).rows[0]?.mix ?? null) as Partial<Record<Objective, number>> | null,
    accounts: (await c.query(`SELECT platform, count(*)::int n, floor(min(extract(epoch FROM ($1::timestamptz - created_at)) / 86400))::int age FROM oge.account_registry WHERE status='ACTIVE' GROUP BY platform`, [now])).rows,
    ability: await assessPublishAbility(c, now),
    drafted: (await c.query(`SELECT p AS platform, count(*)::int n FROM oge.creative_briefs b, unnest(b.platforms) p WHERE b.created_at > $1 AND b.status NOT IN ('retired','rejected') GROUP BY 1`, [new Date(now.getTime() - 14 * 86_400_000)])).rows,
    draftJobs: (await c.query(`SELECT payload->>'platform' AS platform, count(*)::int n FROM oge.jobs WHERE kind='brief_draft' AND state IN ('QUEUED','RETRYABLE','CLAIMED','RUNNING','PLANNED') GROUP BY 1`)).rows,
    quarantined: (await c.query(`SELECT pm.canonical::jsonb->>'platform' AS platform, count(*)::int n FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id
       WHERE p.state='QUARANTINED' AND NOT EXISTS (SELECT 1 FROM oge.publication_resolutions r WHERE r.publication_id=p.id) GROUP BY 1`)).rows,
    // bad outcomes = DISTINCT releases that ended REJECTED, or whose publish job ended held/denied/routing-denied/rejected — but only under the account's CURRENT permission epoch
    // (a reconnect bumps the epoch: what happened under the old grant is void, so a re-activated account is not punished for it)
    bad: (await c.query(`SELECT x.platform, count(DISTINCT x.mid)::int n FROM (
        SELECT pm.canonical::jsonb->>'platform' AS platform, pm.id AS mid, pm.canonical::jsonb->>'accountId' AS acct, (pm.canonical::jsonb->>'permissionEpoch')::int AS ep FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id WHERE p.state='REJECTED' AND p.updated_at > $1
        UNION ALL SELECT pm.canonical::jsonb->>'platform', pm.id, pm.canonical::jsonb->>'accountId', (pm.canonical::jsonb->>'permissionEpoch')::int FROM oge.jobs j JOIN oge.publication_manifests pm ON pm.id::text = j.payload->>'manifestId'
         WHERE j.kind='publish' AND j.state IN ('FAILED_TERMINAL','DEAD_LETTER') AND j.updated_at > $1 AND j.last_error ~ '(preflight (HOLD|DENIED)|routing_denied|rejected)') x
      JOIN oge.account_registry a ON a.id::text = x.acct WHERE x.ep >= a.permission_epoch GROUP BY x.platform`, [new Date(now.getTime() - 3 * 86_400_000)])).rows,
    verified: (await c.query(`SELECT pm.canonical::jsonb->>'platform' AS platform, count(*)::int n FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id WHERE p.state IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED') AND p.updated_at > $1 GROUP BY 1`, [new Date(now.getTime() - 7 * 86_400_000)])).rows,
    openBriefs: (await c.query(`SELECT count(*)::int n FROM oge.creative_briefs b WHERE b.status IN ('draft','approved') AND b.created_at > $1 AND NOT EXISTS (SELECT 1 FROM oge.audit_events a WHERE a.action='production.release_scheduled' AND a.object_id=b.id::text) AND NOT EXISTS (SELECT 1 FROM oge.publications p WHERE p.creative_brief_id=b.id)`, [new Date(now.getTime() - 14 * 86_400_000)])).rows[0].n as number,
    briefsToday: (await c.query(`SELECT count(*)::int n FROM oge.creative_briefs WHERE created_at > $1`, [new Date(now.getTime() - 86_400_000)])).rows[0].n as number,
    briefsTotal: (await c.query(`SELECT count(*)::int n FROM oge.creative_briefs`)).rows[0].n as number,
    retiredStaleToday: (await c.query(`SELECT count(*)::int n FROM oge.creative_briefs b WHERE b.created_at > $1 AND b.status='retired' AND EXISTS (SELECT 1 FROM oge.audit_events a WHERE a.action='brief.retired_stale_insight' AND a.object_id=b.id::text)`, [new Date(now.getTime() - 86_400_000)])).rows[0].n as number,
    pendingDrafts: (await c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='brief_draft' AND state IN ('QUEUED','RETRYABLE','CLAIMED','RUNNING','PLANNED')`)).rows[0].n as number,
    last: (await c.query(`SELECT max(extract(epoch from at)*1000)::float8 AS t FROM oge.audit_events WHERE action='plan.next_cycle' AND brand_id=$1 AND (detail->'slots'->>'allocated')::int > 0`, [brandId])).rows[0]?.t as number | null,
    budgets: (await c.query(`SELECT p.scope_ref AS provider, b.limit_minor::float8 - b.reserved_minor::float8 - b.settled_minor::float8 AS remaining FROM oge.budget_accounts b JOIN oge.budget_accounts p ON p.id=b.parent_id
       WHERE b.scope_kind='brand' AND b.scope_ref=$1 AND p.scope_kind='provider' AND b.period_start <= $2 AND b.period_end > $2`, [brandId, now])).rows,
    exp: (await c.query(`SELECT id, status, decision, arms, control_arm FROM oge.experiments WHERE variable='posting_window' ORDER BY created_at DESC LIMIT 5`)).rows,
    today: (await c.query(`SELECT p AS platform, count(*)::int n FROM oge.creative_briefs b, unnest(b.platforms) p WHERE b.created_at > $1 GROUP BY 1`, [new Date(now.getTime() - 86_400_000)])).rows,
    slotJobs: (await c.query(`SELECT payload->>'platform' AS platform, count(*)::int n FROM oge.jobs WHERE kind='brief_draft' AND created_at >= (date_trunc('day', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2) GROUP BY 1`, [now, brand.timezone])).rows,
    overrides: (await c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.owner_overrides' ORDER BY at DESC, id DESC LIMIT 1`)).rows[0]?.detail ?? null,
  }));
  const ins = await activeInsights(pool, B, now);
  const lessons = await activeLessons(pool, B);
  // measured outcomes: fixed-age 48 h views per publication (DB snapshots), attributed paid orders per platform
  const snap = (await withScope(pool, T, c => c.query(`SELECT pm.canonical::jsonb->>'platform' AS platform, s.value::float8 AS v, s.id::text AS id FROM oge.post_snapshots s
      JOIN oge.publications p ON p.remote_id=s.external_id AND p.brand_id=$1 JOIN oge.publication_manifests pm ON pm.id=p.manifest_id
     WHERE s.metric='views' AND s.value IS NOT NULL AND s.metric_definition LIKE '%@age=48h' AND p.state='PUBLIC_VERIFIED' ORDER BY s.observed_at DESC LIMIT 300`, [brandId]))).rows;
  const ord = (await withScope(pool, T, c => c.query(`SELECT pm.canonical::jsonb->>'platform' AS platform, count(*)::int n FROM oge.orders o JOIN oge.publications p ON p.id=o.attributed_publication_id JOIN oge.publication_manifests pm ON pm.id=p.manifest_id
     WHERE o.brand_id=$1 AND o.financial_status IN ('paid','partially_refunded') AND o.cancelled_at IS NULL AND NOT o.is_test GROUP BY 1`, [brandId]))).rows;
  const platforms = base.accounts.map(a => {
    const vs = snap.filter(s => s.platform === a.platform); const orders = ord.find(o => o.platform === a.platform)?.n ?? 0; const tv = vs.reduce((x, y) => x + y.v, 0);
    const cnt = (rows: Array<{ platform: string; n: number }>) => rows.filter(r => r.platform === a.platform).reduce((x, y) => x + Number(y.n), 0);
    return { platform: a.platform as string, accounts: a.n as number, accountAgeDays: a.age === null || a.age === undefined ? null : Number(a.age), posts: vs.length, medianViews48h: median(vs.map(x => x.v)), ordersPer1kViews: vs.length && tv > 0 ? orders * 1000 / tv : null, snapshotIds: vs.slice(0, 3).map(x => x.id),
      publish: base.ability.get(a.platform as string) ?? { ok: false, reasons: ['no_assessable_account'] }, drafted: cnt(base.drafted) + cnt(base.draftJobs), unresolvedQuarantine: cnt(base.quarantined), recentBad: cnt(base.bad), recentVerified: cnt(base.verified), today: cnt(base.today) + cnt(base.draftJobs), slotBase: cnt(base.slotJobs) };
  });
  const rem = (prov: string) => { const r = base.budgets.filter(b => b.provider === prov); return r.length ? Math.min(...r.map(x => Number(x.remaining))) : null; };
  const running = base.exp.find(e => e.status === 'running'); const done = base.exp.find(e => e.status === 'concluded');
  return { brandId, slug: brand.slug, tz: brand.timezone, markets: base.markets, insights: ins.map(i => ({ id: i.id as string, confidence: Number(i.confidence), category: i.category as string })),
    products: base.products.map(p => ({ id: p.id as string, title: p.title as string, briefs: p.briefs as number })), prelaunchProducts: base.prelaunch.map(p => ({ id: p.id as string, title: p.title as string, briefs: p.briefs as number })), contentMix: base.contentMix, briefsTotal: base.briefsTotal, platforms, ownerCadence: ownerCadenceOf(parseOwnerOverrides(base.overrides)), openBriefs: base.openBriefs, briefsToday: base.briefsToday, retiredStaleToday: base.retiredStaleToday, pendingDrafts: base.pendingDrafts, lastPlannedAt: base.last ?? 0,
    llmRemainingMinor: rem('anthropic'), genRemainingMinor: base.budgets.filter(b => b.provider !== 'anthropic' && b.provider !== 'apify').length ? Math.min(...base.budgets.filter(b => b.provider !== 'anthropic' && b.provider !== 'apify').map(x => Number(x.remaining))) : null,
    runningPostingExperiment: running ? { id: running.id } : null, concludedPostingExperiment: done ? { id: done.id, decision: done.decision ?? 'insufficient_data', arms: done.arms as string[], control: done.control_arm as string } : null,
    lessons: lessons.slice(0, 5).map(l => ({ id: l.id as string, status: l.status as string, statement: l.statement as string })) };
}

export interface BrandDecision {
  brandId: string; slug: string; eligible: boolean; blockedBy: string[]; briefDemand: number; briefsAllocated: number;
  research: { needed: boolean; reason: string };
  platformChoice: { platform: string | null; basis: string; scores: Record<string, number | null>; excluded?: Record<string, string> };
  product: { id: string; title: string } | null; market: string | null; insightIds: string[];
  /** ENG-01: objective per brief slot this tick (empty = legacy convert briefs without an objective field) */
  objectives: Objective[]; mode: 'standard' | 'prelaunch_reach_only';
  /** WARM-01: the chosen platform's youngest account is still warming up (caps posting, no convert briefs before the CTA unlock day). */
  warmup: { platform: string; ageDays: number; stage: WarmupStage['stage']; maxBriefsPerDay: number; convertAllowed: boolean } | null;
  /** platform of each brief slot this tick (same length as briefDemand). Legacy: every slot = platformChoice.platform. */
  slotPlatforms: string[];
  /** O7: the owner cadence override in force (per-platform caps instead of the warm-up caps), with its source. */
  ownerCadence: (OwnerCadence & { perPlatform: Record<string, { ageDays: number | null; cap: number; today: number; remaining: number; slotBase: number }> }) | null;
  experiment: { action: 'start' | 'none'; reason: string; control?: string; alt?: string };
  windows: Record<string, Window & { source: string }>; evidence: { insightIds: string[]; snapshotIds: string[]; lessonIds: string[]; experimentIds: string[] };
}

/** Round-robin slot allocation: one slot per round to every brand that still has demand, least-recently-ALLOCATED first (a brand that was merely evaluated does not lose its turn). Pure. */
export function allocateSlots(brands: { brandId: string; demand: number; lastPlannedAt: number }[], slots: number): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(brands.map(b => [b.brandId, 0]));
  const order = [...brands].sort((a, b) => a.lastPlannedAt - b.lastPlannedAt || a.brandId.localeCompare(b.brandId));
  let left = slots;
  while (left > 0) { let gave = false; for (const b of order) { if (left > 0 && out[b.brandId]! < b.demand) { out[b.brandId]!++; left--; gave = true; } } if (!gave) break; }
  return out;
}

/** ENG-01: a mix is usable when its weights are finite, non-negative and sum > 0; normalised to shares. */
export function normalizeMix(m: Partial<Record<Objective, number>> | null | undefined): Record<Objective, number> | null {
  if (!m || typeof m !== 'object') return null;
  const w = { reach: Number(m.reach ?? 0), consider: Number(m.consider ?? 0), convert: Number(m.convert ?? 0) };
  if (Object.values(w).some(x => !Number.isFinite(x) || x < 0)) return null; const t = w.reach + w.consider + w.convert; if (!(t > 0)) return null;
  return { reach: w.reach / t, consider: w.consider / t, convert: w.convert / t };
}
/** Deterministic objective for the k-th brief of the day: smooth weighted round robin over the shares (same k → same objective; long-run shares match the mix). */
export function objectiveForSlot(mix: Record<Objective, number>, k: number): Objective {
  const order: Objective[] = ['reach', 'consider', 'convert']; const cur = { reach: 0, consider: 0, convert: 0 }; let pick: Objective = 'reach';
  for (let i = 0; i <= k; i++) { for (const o of order) cur[o] += mix[o]; pick = order.reduce((a, b) => (cur[b] > cur[a] + 1e-12 ? b : a)); cur[pick] -= 1; }
  return pick;
}

/** WARM-01 account warm-up (research: scalpriva/forschung/2026-12-02-deep/synth/account-warmup-2026-12.md §9). No platform publishes a schedule:
 *  these are conservative HEURISTIC defaults — no posts in the first days, one a day while young, no product-led/convert briefs before day 15. */
export interface WarmupStage { stage: 'setup' | 'early' | 'building' | 'ramp' | 'warm'; maxBriefsPerDay: number | null; convertAllowed: boolean }
export const WARMUP_CONVERT_UNLOCK_DAY = 15;
export function warmupStage(ageDays: number | null | undefined, platform: string): WarmupStage {
  if (ageDays === null || ageDays === undefined || ageDays > 30) return { stage: 'warm', maxBriefsPerDay: null, convertAllowed: true };
  if (ageDays < 3) return { stage: 'setup', maxBriefsPerDay: 0, convertAllowed: false };
  if (ageDays < 8) return { stage: 'early', maxBriefsPerDay: 1, convertAllowed: false };
  if (ageDays < WARMUP_CONVERT_UNLOCK_DAY) return { stage: 'building', maxBriefsPerDay: 1, convertAllowed: false };
  return { stage: 'ramp', maxBriefsPerDay: platform === 'tiktok' ? 2 : 1, convertAllowed: true };
}

/** Pure decision from measured inputs. */
export function decideBrand(i: BrandInputs, p: PlannerPolicy): BrandDecision {
  const blocked: string[] = [];
  if (!i.markets.length) blocked.push('no_validated_market');
  // ENG-01: a brand whose product is not sellable yet may still earn attention (reach briefs: no link, no offer) when its DNA defines a content mix with reach
  const mix = normalizeMix(i.contentMix); const prelaunch = !i.products.length && (i.prelaunchProducts?.length ?? 0) > 0 && (mix?.reach ?? 0) > 0;
  if (!i.products.length && !prelaunch) blocked.push('no_sellable_product');
  if (!i.platforms.length) blocked.push('no_active_account');
  const freshInsights = i.insights.length >= p.minInsights;
  const research = { needed: !freshInsights, reason: freshInsights ? `${i.insights.length} active insight(s)` : `only ${i.insights.length} active insight(s) < ${p.minInsights}: refresh research before drafting` };
  if (!freshInsights) blocked.push('needs_research');
  if (i.llmRemainingMinor === null) blocked.push('no_llm_budget_account'); else if (i.llmRemainingMinor < p.minLlmBudgetMinor) blocked.push(`llm_budget_low:${i.llmRemainingMinor}`);
  if (i.genRemainingMinor === null) blocked.push('no_generation_budget_account'); else if (i.genRemainingMinor < p.minGenBudgetMinor) blocked.push(`generation_budget_low:${i.genRemainingMinor}`);
  const budgetSlots = Math.min(i.llmRemainingMinor === null ? 0 : Math.floor(i.llmRemainingMinor / p.minLlmBudgetMinor), i.genRemainingMinor === null ? 0 : Math.floor(i.genRemainingMinor / p.minGenBudgetMinor));
  // platform = best MEASURED (median 48 h views × (1 + orders/1k views)); platforms without measurements are explored first (never starved by data).
  // G1: only platforms that can actually publish take part; ones whose recent releases ended held/denied/rejected/unresolved-quarantined (and produced nothing verified) are
  // deprioritised, and suspended after two such outcomes until a human resolves them (never re-drafted every cycle). The explore order rotates on what was DRAFTED
  // (DB counts), not on 48 h measurements, so one platform that never gets measured cannot starve the others.
  const ab = (x: BrandInputs['platforms'][number]): PublishAbility => x.publish ?? { ok: true, reasons: [] };
  const trouble = (x: BrandInputs['platforms'][number]) => (x.unresolvedQuarantine ?? 0) + (x.recentBad ?? 0);
  const suspended = (x: BrandInputs['platforms'][number]) => trouble(x) >= 2 && !((x.recentVerified ?? 0) > 0);
  const publishable = i.platforms.filter(x => ab(x).ok); const candidates = publishable.filter(x => !suspended(x));
  if (i.platforms.length && !publishable.length) blocked.push('no_publishable_platform');
  else if (publishable.length && !candidates.length) blocked.push('all_publishable_platforms_suspended');
  const healthy = candidates.filter(x => trouble(x) === 0 || (x.recentVerified ?? 0) > 0); const pool = healthy.length ? healthy : candidates;
  const scores: Record<string, number | null> = {}; for (const pl of i.platforms) scores[pl.platform] = pl.medianViews48h === null ? null : pl.medianViews48h * (1 + (pl.ordersPer1kViews ?? 0));
  const excluded: Record<string, string> = {}; for (const x of i.platforms) { if (!ab(x).ok) excluded[x.platform] = ab(x).reasons.join('+'); else if (suspended(x)) excluded[x.platform] = `suspended:${trouble(x)}_unresolved_outcomes`; else if (!pool.includes(x)) excluded[x.platform] = 'deprioritised'; }
  const unmeasured = pool.filter(x => scores[x.platform] === null).sort((a, b) => (a.drafted ?? 0) - (b.drafted ?? 0) || a.posts - b.posts || a.platform.localeCompare(b.platform));
  const measured = pool.filter(x => scores[x.platform] !== null).sort((a, b) => scores[b.platform]! - scores[a.platform]! || a.platform.localeCompare(b.platform));
  // An unmeasured platform is explored only while it has fewer than EXPLORE_DRAFTS drafts awaiting an outcome; after that it yields to the measured (exploit) platforms until its
  // first measurement arrives (a never-measured platform beside measured ones must not win every cycle). With nothing measured, rotation continues by drafted count.
  const exploreNow = unmeasured.filter(x => (x.drafted ?? 0) < EXPLORE_DRAFTS);
  const pick = exploreNow[0] ?? measured[0] ?? unmeasured[0] ?? null;
  const basis = exploreNow[0] ? 'explore: no measured outcome for this platform yet' : measured[0] ? 'exploit: best measured 48h views × order lift' : unmeasured[0] ? 'explore: rotation (every unmeasured platform has used its exploration drafts)' : 'none';
  const platformChoice = { platform: pick?.platform ?? null, basis, scores, ...(Object.keys(excluded).length && { excluded }) };
  const pickedAge = pick?.accountAgeDays; const ws = pick ? warmupStage(pickedAge, pick.platform) : null;
  const warmup = pick && ws && ws.stage !== 'warm' ? { platform: pick.platform, ageDays: pickedAge as number, stage: ws.stage, maxBriefsPerDay: ws.maxBriefsPerDay!, convertAllowed: ws.convertAllowed } : null;
  // O7 owner cadence (per brand, recorded with source + date): EVERY healthy publishable platform gets its own daily cap (0 before the owner's first
  // posting day, then N) instead of the warm-up cap of the one picked platform; the brand-level daily / open-brief caps are raised to one day's worth
  // of those per-platform caps (otherwise the global 2/day would silently turn "4 per platform" into 2 in total). Budget caps still apply.
  const oc = i.ownerCadence ?? null;
  const order = [...new Set([...exploreNow, ...measured, ...unmeasured])];
  const perPlatform: Record<string, { ageDays: number | null; cap: number; today: number; remaining: number; slotBase: number }> = {};
  if (oc) for (const x of order) { const cap = ownerPlatformCap(oc, x.accountAgeDays); const today = x.today ?? 0; perPlatform[x.platform] = { ageDays: x.accountAgeDays ?? null, cap, today, remaining: Math.max(0, cap - today), slotBase: Math.max(x.slotBase ?? 0, today) }; }
  const ownerDaily = Object.values(perPlatform).reduce((a, b) => a + b.cap, 0);
  const openCap = oc ? Math.max(p.perBrandMaxOpenBriefs, ownerDaily) : p.perBrandMaxOpenBriefs; const dayCap = oc ? Math.max(p.perBrandMaxBriefsPerDay, ownerDaily) : p.perBrandMaxBriefsPerDay;
  // drafts already queued but not yet written count against both caps (otherwise every tick would re-offer the same slot)
  // G3 (main): a draft retired as stale-insight today never became content, so it frees its day slot (slot logicalIds below still count ALL briefs, so ids never collide)
  const usedToday = i.briefsToday - (i.retiredStaleToday ?? 0);
  const headroom = Math.max(0, openCap - i.openBriefs - i.pendingDrafts); const daily = Math.max(0, dayCap - usedToday - i.pendingDrafts);
  if (headroom === 0) blocked.push('open_brief_cap'); if (daily === 0) blocked.push('daily_brief_cap');
  if (oc) {
    if (order.length && ownerDaily === 0) blocked.push(`owner_cadence_setup:${order.map(x => `${x.platform}:day${x.accountAgeDays}`).join(',')}`);
    else if (order.length && Object.values(perPlatform).every(v => v.remaining === 0)) blocked.push('owner_cadence_platform_caps_reached');
  } else if (warmup && warmup.maxBriefsPerDay === 0) blocked.push(`warmup_setup:${warmup.platform}:day${warmup.ageDays}`);
  const eligible = blocked.length === 0;
  const warmDaily = !oc && warmup ? Math.max(0, warmup.maxBriefsPerDay - usedToday - i.pendingDrafts) : Infinity;
  const ownerRemaining = oc ? Object.values(perPlatform).reduce((a, b) => a + b.remaining, 0) : Infinity;
  const demand = eligible ? Math.min(headroom, daily, budgetSlots, warmDaily, ownerRemaining) : 0;
  // slot → platform: legacy = the picked platform for every slot; owner cadence = round robin over the platforms that still have room today
  const slotPlatforms: string[] = [];
  if (oc) { const left = Object.fromEntries(Object.entries(perPlatform).map(([k, v]) => [k, v.remaining])); while (slotPlatforms.length < demand) { let gave = false; for (const x of order) if (slotPlatforms.length < demand && left[x.platform]! > 0) { slotPlatforms.push(x.platform); left[x.platform]!--; gave = true; } if (!gave) break; } }
  else if (pick) for (let n = 0; n < demand; n++) slotPlatforms.push(pick.platform);
  const convertOk = (pl: string | undefined) => { if (!oc) return !(warmup && !warmup.convertAllowed); const x = i.platforms.find(y => y.platform === pl); return warmupStage(x?.accountAgeDays, pl ?? '').convertAllowed; };
  const market = i.markets[0]?.market ?? null; const prod = i.products[0] ?? (prelaunch ? i.prelaunchProducts![0]! : null);
  // a young account gets no convert (product-led, link) briefs: those slots become REACH (the mix catches up after the unlock day via the lifetime slot key)
  const objectives: Objective[] = !mix ? [] : Array.from({ length: demand }, (_, n) => prelaunch ? 'reach' : objectiveForSlot(mix, (i.briefsTotal ?? i.briefsToday) + i.pendingDrafts + n))
    .map((o, n) => (o === 'convert' && !convertOk(slotPlatforms[n]) ? 'reach' : o));
  const defs = (m: string) => (p.windows ?? DEFAULT_WINDOWS)[m] ?? FALLBACK;
  const windows: BrandDecision['windows'] = {}; const evidence = { insightIds: [...i.insights].sort((a, b) => b.confidence - a.confidence).slice(0, 3).map(x => x.id), snapshotIds: i.platforms.flatMap(x => x.snapshotIds), lessonIds: i.lessons.map(l => l.id), experimentIds: [] as string[] };
  for (const m of i.markets) {
    const d = defs(m.market); const ce = i.concludedPostingExperiment; const w = ce && ce.decision === 'treatment_better' ? parseWindowName(ce.arms.find(a => a !== ce.control) ?? '') : ce ? parseWindowName(ce.control) : null;
    windows[m.market] = { ...(w ?? d.control), source: ce ? `experiment ${ce.id} (${ce.decision})` : 'market default' };
    if (ce) evidence.experimentIds.push(ce.id);
  }
  const experiment: BrandDecision['experiment'] = i.runningPostingExperiment ? { action: 'none', reason: `experiment ${i.runningPostingExperiment.id} still running` } : !market ? { action: 'none', reason: 'no market' }
    : i.concludedPostingExperiment && !i.lessons.length ? { action: 'none', reason: 'concluded experiment, lesson pending' }
    : { action: 'start', reason: i.concludedPostingExperiment ? 'previous posting-window experiment concluded: test the current window against a new alternate' : 'no posting-window evidence yet: randomize two windows', control: windowName(windows[market]!), alt: windowName(defs(market).control.hh === windows[market]!.hh && defs(market).control.mm === windows[market]!.mm ? defs(market).alt : defs(market).control) };
  if (i.runningPostingExperiment) evidence.experimentIds.push(i.runningPostingExperiment.id);
  return { brandId: i.brandId, slug: i.slug, eligible, blockedBy: blocked, briefDemand: demand, briefsAllocated: 0, research, platformChoice, product: prod ? { id: prod.id, title: prod.title } : null, market, insightIds: evidence.insightIds, objectives, mode: prelaunch ? 'prelaunch_reach_only' : 'standard', warmup, slotPlatforms, ownerCadence: oc ? { ...oc, perPlatform } : null, experiment, windows, evidence };
}

/** Idempotency key of brief slot n. Legacy: brand-level index. Owner cadence: a per-PLATFORM index starting at the number of brief_draft jobs (any
 *  state) already created for that platform today, so neither two platforms in one tick nor a terminally failed earlier slot ever share a key. Pure. */
export function slotLogicalId(d: Pick<BrandDecision, 'brandId' | 'slotPlatforms' | 'platformChoice' | 'ownerCadence'>, localDay: string, brandBase: number, n: number): string {
  const pl = d.slotPlatforms[n] ?? d.platformChoice.platform;
  if (!d.ownerCadence) return `planner:brief:${d.brandId}:${localDay}:${brandBase + n}`;
  return `planner:brief:${d.brandId}:${localDay}:${pl}:${(d.ownerCadence.perPlatform[pl ?? '']?.slotBase ?? 0) + d.slotPlatforms.slice(0, n).filter(x => x === pl).length}`;
}

export interface PlanResult { periodKey: string; brands: BrandDecision[]; enqueued: { briefs: number; research: boolean; experiments: number } }

/** One planning pass over all eligible brands. Idempotent per (brand, local day, slot): re-running enqueues nothing twice. */
export async function planNextCycle(pool: Pool, tenantId: string, policy: PlannerPolicy): Promise<PlanResult> {
  const T = { tenantId };
  const brandIds = (await withScope(pool, T, c => c.query(`SELECT id FROM oge.brands WHERE status='ACTIVE' AND NOT is_reference ORDER BY id`))).rows.map(r => r.id as string);
  for (const b of brandIds) await retireStaleDrafts(pool, tenantId, b, policy.now);   // G3: stale-insight drafts never block planning
  const inputs: BrandInputs[] = []; for (const b of brandIds) inputs.push(await readBrandInputs(pool, tenantId, b, policy.now));
  const decisions = inputs.map(i => decideBrand(i, policy));
  const alloc = allocateSlots(decisions.map((d, k) => ({ brandId: d.brandId, demand: d.briefDemand, lastPlannedAt: inputs[k]!.lastPlannedAt })), policy.maxBriefsPerTick);
  const out = { briefs: 0, research: false, experiments: 0 };
  // research: ONE tenant job per period when any brand lacks fresh insight (the research planner itself fans out per brand and respects budgets)
  const day = policy.now.toISOString().slice(0, 10); const periodDays = Math.floor(policy.now.getTime() / (policy.researchEveryDays * 86_400_000));
  if (decisions.some(d => d.research.needed)) { const r = await enqueue(pool, T, { kind: 'research_plan', operation: 'research.plan', logicalId: `planner:research:${periodDays}`, revision: 1, payload: {}, autonomyClass: 'A1' }); out.research = r.created; }
  for (const [k, d] of decisions.entries()) {
    const i = inputs[k]!; const B = { tenantId, brandId: d.brandId }; d.briefsAllocated = alloc[d.brandId] ?? 0; const localDay = localDate(policy.now, i.tz);
    // experiment: designed + started HERE (pre-registered), arms assigned later at release (randomized, recorded before posting)
    if (d.experiment.action === 'start' && d.eligible) {
      const exp = await designExperiment(pool, B, { hypothesis: `Posting window ${d.experiment.alt} vs ${d.experiment.control} changes 48h views for ${i.slug} in ${d.market}`, variable: 'posting_window', arms: [d.experiment.control!, d.experiment.alt!],
        controlArm: d.experiment.control!, primaryMetric: 'views_48h', minUnitsPerArm: policy.experimentMinUnits, createdBy: 'planner', evidenceRefs: d.evidence.insightIds.map(id => ({ kind: 'research_insight', ref: id })) });
      await startExperiment(pool, B, exp); d.evidence.experimentIds.push(exp); out.experiments++;
    }
    const briefIds: string[] = [];
    for (let n = 0; n < d.briefsAllocated; n++) {
      // A slot whose earlier job (e.g. a terminally failed draft) carries a different payload must not crash the WHOLE tick (every brand's plan): record it and move on.
      let j: Awaited<ReturnType<typeof enqueue>>;
      try {
        const slotPlatform = d.slotPlatforms[n] ?? d.platformChoice.platform; const logicalId = slotLogicalId(d, localDay, i.briefsToday + i.pendingDrafts, n);
        j = await enqueue(pool, B, { kind: 'brief_draft', operation: 'planner.brief', logicalId, revision: 1,
          payload: { productId: d.product!.id, platform: slotPlatform, markets: [d.market], insightIds: d.insightIds, ...(d.objectives[n] && { objective: d.objectives[n] }) }, autonomyClass: 'A1', maxAttempts: 5 });
      } catch (e) { if (e instanceof ConflictError) { d.blockedBy.push('brief_slot_conflict'); continue; } throw e; }
      if (j.created) out.briefs++; briefIds.push(j.job.id);
    }
    await withScope(pool, B, async c => {
      await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2::uuid,'planner','plan.window','brand',$2::text,$3)`, [tenantId, d.brandId, JSON.stringify({ windows: d.windows, asOf: policy.now.toISOString() })]);
      await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2::uuid,'planner','plan.next_cycle','brand',$2::text,$3)`, [tenantId, d.brandId, JSON.stringify({
        asOf: policy.now.toISOString(), period: localDay, slots: { global: policy.maxBriefsPerTick, allocated: d.briefsAllocated, demand: d.briefDemand, platforms: d.slotPlatforms.slice(0, d.briefsAllocated) }, ownerCadence: d.ownerCadence, warmup: d.warmup, eligible: d.eligible, blockedBy: d.blockedBy, research: d.research, platform: d.platformChoice,
        product: d.product, market: d.market, experiment: d.experiment, windows: d.windows, evidence: d.evidence, briefJobs: briefIds,
        inputs: { insights: i.insights.length, openBriefs: i.openBriefs, briefsToday: i.briefsToday, llmRemainingMinor: i.llmRemainingMinor, genRemainingMinor: i.genRemainingMinor, platforms: i.platforms.map(p => ({ platform: p.platform, posts: p.posts, medianViews48h: p.medianViews48h, ordersPer1kViews: p.ordersPer1kViews, publishable: p.publish?.ok ?? null, publishBlockedBy: p.publish?.reasons ?? [], drafted: p.drafted ?? null, unresolvedQuarantine: p.unresolvedQuarantine ?? null, recentBad: p.recentBad ?? null, recentVerified: p.recentVerified ?? null })), lessons: i.lessons.map(l => ({ id: l.id, status: l.status })) } })]);
    });
  }
  return { periodKey: day, brands: decisions, enqueued: out };
}
