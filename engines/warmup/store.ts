/**
 * Warm-up DB layer (ADR-029). NO migration: state is the account's age (account_registry.created_at, the planner's own anchor) plus the
 * append-only audit ledger: `warmup.slowdown` (the current brake), `warmup.alert` (alerts that did not change cadence), `warmup.decision`
 * (preflight HOLDs / owner-override allowances, with which source applied). Nothing here deletes, stops an account or changes lifecycle.
 * All reads are batched by account ids and run inside the caller's transaction (RLS scope).
 */
import type { Client } from '../../infrastructure/database/db.js';
import { ownerCadenceOf, parseOwnerOverrides, type OwnerCadence, type OwnerOverrides } from '../planning/owner-overrides.js';
import { loadWarmupPolicy, type PlatformPolicy, type PolicyLoad, type WarmupPolicy } from './policy.js';
import { checkNow, nextAllowedPublishAt, NO_SLOW, rulesAt, type Rules, type Slow } from './phase.js';
import { checkCaption } from './caption.js';
import type { HealthFacts, PostFact, SlowState } from './health.js';

/** Publication states that consumed a dispatch slot (ambiguous ones included: an UNKNOWN_REMOTE may be live) — same set as the preflight cap. */
const DISPATCHED = ['IN_FLIGHT', 'ACKNOWLEDGED', 'UNKNOWN_REMOTE', 'REMOTE_PROCESSING', 'REMOTE_SCHEDULED', 'PUBLIC_VERIFIED', 'PRIVATE_VERIFIED', 'QUARANTINED', 'ALREADY_PUBLIC', 'CANCEL_UNCERTAIN'];
const PLANNED = ['QA_READY', 'RELEASED', 'LOCAL_SCHEDULED', 'PREFLIGHT'];

export interface AccountFacts {
  id: string; tenantId: string; brandId: string; platform: string; createdAt: Date; status: string; challengeOpen: boolean; tz: string;
  override: OwnerOverrides | null; owner: OwnerCadence | null;
  slow: Slow & { lastAt: Date | null };
  /** other posts' dispatch times (last 3 days) */ times: { id: string; at: Date }[];
  /** posts planned but not dispatched */ planned: { id: string; logicalKey: string; at: Date }[];
}

export async function loadAccountFacts(c: Client, ids: string[], now: Date): Promise<Map<string, AccountFacts>> {
  const out = new Map<string, AccountFacts>(); if (!ids.length) return out;
  const accts = (await c.query(`SELECT a.id, a.tenant_id, a.brand_id, a.platform, a.created_at, a.status, a.challenge_open, b.timezone
      FROM oge.account_registry a JOIN oge.brands b ON b.id = a.brand_id WHERE a.id = ANY($1::uuid[])`, [ids])).rows;
  const brandIds = [...new Set(accts.map(a => a.brand_id as string))];
  const ovs = new Map<string, OwnerOverrides | null>();
  if (brandIds.length) for (const r of (await c.query(`SELECT DISTINCT ON (brand_id) brand_id, detail FROM oge.audit_events WHERE action='brand.owner_overrides' AND brand_id = ANY($1::uuid[]) ORDER BY brand_id, at DESC, id DESC`, [brandIds])).rows) ovs.set(r.brand_id, parseOwnerOverrides(r.detail));
  const slows = new Map<string, Slow & { lastAt: Date | null }>();
  for (const r of (await c.query(`SELECT DISTINCT ON (object_id) object_id, detail, at FROM oge.audit_events WHERE action='warmup.slowdown' AND object_type='account' AND object_id = ANY($1::text[]) ORDER BY object_id, id DESC`, [ids])).rows)
    slows.set(r.object_id, { level: Number(r.detail?.level ?? 0), extendDays: Number(r.detail?.extendDays ?? 0), cooldownUntil: r.detail?.cooldownUntil ? new Date(r.detail.cooldownUntil) : null, lastAt: r.detail?.at ? new Date(r.detail.at) : (r.at as Date) });
  const pubs = (await c.query(`SELECT pm.canonical::jsonb->>'accountId' AS aid, p.id, p.state, p.dispatched_at, pm.logical_effect_key AS lk, (pm.canonical::jsonb->>'dueAtUtc')::timestamptz AS due
      FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id = p.manifest_id
      WHERE pm.canonical::jsonb->>'accountId' = ANY($1::text[])
        AND ((p.dispatched_at > $2 AND p.state = ANY($3::text[])) OR (p.dispatched_at IS NULL AND p.state = ANY($4::text[]) AND (pm.canonical::jsonb->>'dueAtUtc')::timestamptz > $5))`,
    [ids, new Date(now.getTime() - 3 * 86_400_000), DISPATCHED, PLANNED, new Date(now.getTime() - 3_600_000)])).rows;
  for (const a of accts) {
    const override = ovs.get(a.brand_id) ?? null;
    out.set(a.id, { id: a.id, tenantId: a.tenant_id, brandId: a.brand_id, platform: a.platform, createdAt: a.created_at, status: a.status, challengeOpen: a.challenge_open, tz: a.timezone,
      override, owner: ownerCadenceOf(override), slow: slows.get(a.id) ?? { ...NO_SLOW, lastAt: null },
      times: pubs.filter(p => p.aid === a.id && p.dispatched_at).map(p => ({ id: p.id as string, at: p.dispatched_at as Date })),
      planned: pubs.filter(p => p.aid === a.id && !p.dispatched_at).map(p => ({ id: p.id as string, logicalKey: p.lk as string, at: p.due as Date })) });
  }
  return out;
}

export function platformPolicy(load: PolicyLoad, platform: string): { ok: true; policy: WarmupPolicy; pp: PlatformPolicy } | { ok: false; code: string } {
  if (!load.ok) return { ok: false, code: `warmup_policy_invalid:${load.error.slice(0, 120)}` };
  const pp = load.policy.platforms[platform]; if (!pp) return { ok: false, code: `warmup_policy_missing_platform:${platform}` };
  return { ok: true, policy: load.policy, pp };
}

export interface GateInput { accountId: string; publicationId: string; caption: string; now: Date; policyLoad?: PolicyLoad; /** write the `warmup.decision` ledger row (dispatch only; the approver's read-only preflight must not write) */ record?: boolean }
/**
 * The preflight hook: HOLD codes with exact reasons (empty = warm-up allows this post). Owner override wins over policy defaults; every
 * decision that held, or that an owner override allowed, is appended to the ledger with the source that applied.
 */
export async function warmupGate(c: Client, i: GateInput): Promise<string[]> {
  const facts = (await loadAccountFacts(c, [i.accountId], i.now)).get(i.accountId); if (!facts) return [];
  const pl = platformPolicy(i.policyLoad ?? loadWarmupPolicy(), facts.platform); if (!pl.ok) return [pl.code];
  const times = facts.times.filter(t => t.id !== i.publicationId).map(t => t.at);
  const g = checkNow({ policy: pl.pp, factor: pl.policy.slowdown.cadenceFactor.value, owner: facts.owner, slow: facts.slow, createdAt: facts.createdAt, tz: facts.tz, now: i.now, times,
    noWindows: true });   // ONE source of posting time: the planner's window / stagger / owner slot decided the due time; the gate keeps quiet days, cap, spacing, cooldown and caption rules
  const holds = [...g.holds]; const allowed: string[] = [];
  if (g.rules.contentRestricted) {
    const ov = facts.override;
    const fromDay = ov?.cadence?.fromAccountAgeDay ?? 0;
    const kw = ov?.community && (ov.community.keywordPromptPlatforms ?? []).includes(facts.platform as 'instagram' | 'facebook') && g.rules.ageDays >= fromDay ? ov.community.linkKeywords : [];
    const r = checkCaption(i.caption, pl.pp.content, { keywords: kw });
    holds.push(...r.holds); allowed.push(...r.allowed);
  }
  if (i.record && (holds.length || allowed.length)) {
    const detail = { publicationId: i.publicationId, accountId: i.accountId, platform: facts.platform, day: g.rules.day, phase: g.rules.phase, decision: holds.length ? 'HOLD' : 'ALLOWED_BY_OWNER_OVERRIDE', holds, allowed,
      applied: { cadence: g.applied.cadence, spacing: g.applied.spacing, windows: g.applied.windows, content: allowed.length ? 'owner_override' : 'policy_default' }, slowedLevel: g.rules.slowedLevel, policyVersion: pl.policy.version };
    const last = (await c.query(`SELECT detail FROM oge.audit_events WHERE action='warmup.decision' AND object_type='publication' AND object_id=$1 ORDER BY id DESC LIMIT 1`, [i.publicationId])).rows[0]?.detail;
    if (!last || JSON.stringify([last.holds, last.allowed]) !== JSON.stringify([holds, allowed]))
      await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'warmup-gate','warmup.decision','publication',$3,$4::jsonb)`, [facts.tenantId, facts.brandId, i.publicationId, JSON.stringify(detail)]);
  }
  return holds;
}

/** Planner: the earliest due time >= `desired` the gate would accept. Unchanged when the policy cannot be applied (the gate then HOLDs with the exact reason). */
/** `explicitWindow`: the planner already chose the posting window (brand plan.window, experiment arm, deps default) -> policy windows are not applied; otherwise they ARE the default windows. */
export async function warmupAdjustDue(c: Client, i: { accountId: string; logicalEffectKey: string; now: Date; desired: Date; explicitWindow?: boolean; policyLoad?: PolicyLoad }): Promise<{ due: Date; shifted: boolean; reason: string }> {
  const f = (await loadAccountFacts(c, [i.accountId], i.now)).get(i.accountId); if (!f) return { due: i.desired, shifted: false, reason: 'account_not_visible' };
  const pl = platformPolicy(i.policyLoad ?? loadWarmupPolicy(), f.platform); if (!pl.ok) return { due: i.desired, shifted: false, reason: pl.code };
  const times = [...f.times.map(t => t.at), ...f.planned.filter(p => p.logicalKey !== i.logicalEffectKey).map(p => p.at)];
  const n = nextAllowedPublishAt({ policy: pl.pp, factor: pl.policy.slowdown.cadenceFactor.value, owner: f.owner, slow: f.slow, createdAt: f.createdAt, tz: f.tz, times, from: i.desired, noWindows: i.explicitWindow === true });
  if (!n) return { due: i.desired, shifted: false, reason: 'no_allowed_time_in_horizon' };
  return n.getTime() > i.desired.getTime() ? { due: n, shifted: true, reason: `warmup_${f.owner ? 'owner_override' : 'policy_default'}` } : { due: i.desired, shifted: false, reason: 'allowed' };
}

/** Health facts for one account from what OGE already collects. Missing metrics stay null (never 0). */
export async function loadHealthFacts(c: Client, f: AccountFacts, policy: WarmupPolicy, now: Date): Promise<HealthFacts> {
  const posts = (await c.query(`SELECT p.remote_id, coalesce(p.verified_at, p.updated_at) AS at FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id = p.manifest_id
      WHERE pm.canonical::jsonb->>'accountId' = $1 AND p.state IN ('PUBLIC_VERIFIED','ALREADY_PUBLIC') AND p.remote_id IS NOT NULL ORDER BY at DESC LIMIT 40`, [f.id])).rows;
  const ids = posts.map(p => p.remote_id as string);
  const snaps = ids.length ? (await c.query(`SELECT external_id, metric, value FROM oge.post_snapshots WHERE external_id = ANY($1::text[]) AND observed_at <= $2
      AND ((metric='views' AND metric_definition LIKE '%@age=48h') OR metric IN ('for_you_share_permille','non_follower_reach_permille')) ORDER BY observed_at DESC`, [ids, now])).rows : [];
  const pick = (id: string, metric: string): number | null => { const r = snaps.find(s => s.external_id === id && s.metric === metric && s.value !== null); return r ? Number(r.value) : null; };
  const pf: PostFact[] = posts.map(p => { const fy = pick(p.remote_id, 'for_you_share_permille'), nf = pick(p.remote_id, 'non_follower_reach_permille');
    return { postedAt: p.at as Date, views48h: pick(p.remote_id, 'views'), forYouShare: fy === null ? null : fy / 1000, nonFollowerReachShare: nf === null ? null : nf / 1000 }; });
  const er = (await c.query(`SELECT count(*)::int AS n, max(p.updated_at) AS last FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id = p.manifest_id
      WHERE pm.canonical::jsonb->>'accountId' = $1 AND p.state IN ('REJECTED','UNKNOWN_REMOTE','CANCEL_UNCERTAIN','QUARANTINED') AND p.updated_at > $2`, [f.id, new Date(now.getTime() - 7 * 86_400_000)])).rows[0] as { n: number; last: Date | null }; const errors = er.n;
  const lb = new Date(now.getTime() - policy.health.restrictionLookbackDays.value * 86_400_000);
  const trr = (await c.query(`SELECT count(*)::int AS n, max(at) AS last FROM oge.audit_events WHERE action='account.transition' AND object_type='account' AND object_id=$1 AND at >= $2 AND detail->>'to' IN ('SUSPENDED','BLOCKED_POLICY')`, [f.id, lb])).rows[0] as { n: number; last: Date | null }; const tr = trr.n;
  const h = (await c.query(`SELECT state FROM oge.account_health WHERE account_id=$1`, [f.id])).rows[0]?.state as HealthFacts['healthState'] | undefined;
  return { posts: pf, publishErrors7d: errors, lastErrorAt: er.last, lastRestrictionAt: trr.last, challengeOpen: f.challengeOpen || ['SUSPENDED', 'BLOCKED_POLICY'].includes(f.status), restrictionTransitions: tr, healthState: h ?? null };
}
export const slowStateOf = (f: AccountFacts): SlowState => ({ level: f.slow.level, extendDays: f.slow.extendDays, lastAt: f.slow.lastAt, cooldownUntil: f.slow.cooldownUntil });
export { rulesAt };
export type { Rules };
