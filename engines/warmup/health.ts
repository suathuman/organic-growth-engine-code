/**
 * Health evaluation for a warming account (ADR-029). Pure: facts in, breaches out. It only READS what OGE already collects.
 * Rules and thresholds come from the policy (config/warmup-policy.json, each with its source). null is never 0: a metric that was not
 * collected makes its rule `not_evaluable`, never a breach. Two severities:
 *   - `restriction`: a platform restriction / warning signal OGE can observe (open challenge, SUSPENDED/BLOCKED_POLICY transition in the
 *     look-back window, account health `lost`). Only this may lower an owner-override cadence.
 *   - `warn`: measured under-performance or publish errors. Never lowers an owner override; it raises a human task with evidence.
 */
import type { WarmupPolicy } from './policy.js';

export interface PostFact { postedAt: Date; /** views at the fixed 48 h age; null = not collected / not yet mature */ views48h: number | null; forYouShare: number | null; nonFollowerReachShare: number | null }
export interface HealthFacts {
  /** published posts, newest first */ posts: PostFact[];
  publishErrors7d: number;
  /** time of the newest errored publication / restriction transition (null = none); state-based signals carry no time */
  lastErrorAt?: Date | null; lastRestrictionAt?: Date | null;
  challengeOpen: boolean; restrictionTransitions: number; healthState: 'healthy' | 'degraded' | 'lost' | null;
}
/** `evidenceAt` = when the underlying evidence happened (null for state-based signals such as an open challenge). Used so ONE incident cannot escalate the brake repeatedly. */
export interface Breach { code: string; severity: 'warn' | 'restriction'; evidence: Record<string, unknown>; evidenceAt?: Date | null }
export interface HealthEval { severity: 'ok' | 'warn' | 'restriction'; breaches: Breach[]; notEvaluable: string[] }

export const median = (xs: number[]): number | null => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

export function evaluateHealth(f: HealthFacts, p: WarmupPolicy['health']): HealthEval {
  const breaches: Breach[] = []; const notEvaluable: string[] = [];
  const need = p.views.consecutive.value;
  // views vs the account's OWN median: the last `need` mature posts each below ratio x the median of the earlier mature posts
  const mature = f.posts.filter(x => x.views48h !== null);
  const recent = mature.slice(0, need); const baseline = mature.slice(need).map(x => x.views48h as number);
  if (recent.length < need || baseline.length < p.views.minBaselinePosts.value) notEvaluable.push(`views_vs_own_median:need ${need} recent + ${p.views.minBaselinePosts.value} baseline mature posts, have ${recent.length} + ${baseline.length}`);
  else {
    const med = median(baseline)!;
    if (med > 0 && recent.every(x => (x.views48h as number) < med * p.views.ratio.value))
      breaches.push({ code: 'views_below_own_median', severity: 'warn', evidence: { median: med, ratio: p.views.ratio.value, recent48hViews: recent.map(x => x.views48h), baselinePosts: baseline.length }, evidenceAt: recent[0]!.postedAt });
  }
  const share = (key: 'forYouShare' | 'nonFollowerReachShare', min: number, code: string) => {
    const xs = f.posts.slice(0, need).map(x => x[key]);
    if (xs.length < need || xs.some(x => x === null)) { notEvaluable.push(`${code}:not collected for the last ${need} posts`); return; }
    if ((xs as number[]).every(x => x < min)) breaches.push({ code, severity: 'warn', evidence: { min, last: xs }, evidenceAt: f.posts[0]!.postedAt });
  };
  share('forYouShare', p.forYouShareMin.value, 'for_you_share_low');
  share('nonFollowerReachShare', p.nonFollowerReachShareMin.value, 'non_follower_reach_low');
  if (f.publishErrors7d >= p.publishErrors7dMax.value) breaches.push({ code: 'publish_errors', severity: 'warn', evidence: { errors7d: f.publishErrors7d, max: p.publishErrors7dMax.value }, evidenceAt: f.lastErrorAt ?? null });
  if (f.challengeOpen) breaches.push({ code: 'challenge_open', severity: 'restriction', evidence: {} });
  if (f.restrictionTransitions > 0) breaches.push({ code: 'restriction_transition', severity: 'restriction', evidence: { transitions: f.restrictionTransitions, lookbackDays: p.restrictionLookbackDays.value }, evidenceAt: f.lastRestrictionAt ?? null });
  if (f.healthState === 'lost') breaches.push({ code: 'account_health_lost', severity: 'restriction', evidence: {} });
  else if (f.healthState === 'degraded') breaches.push({ code: 'account_health_degraded', severity: 'warn', evidence: {} });
  const severity = breaches.some(b => b.severity === 'restriction') ? 'restriction' : breaches.length ? 'warn' : 'ok';
  return { severity, breaches, notEvaluable };
}

export interface SlowState { level: number; extendDays: number; lastAt: Date | null; cooldownUntil: Date | null }
export type SlowdownDecision =
  | { action: 'none'; reason: string }
  | { action: 'alert'; reason: string }
  | { action: 'slowdown'; level: number; extendDays: number; cooldownUntil: Date | null; reason: string };

/**
 * What the watch does. Tighten-only, bounded by maxLevel, at most one tightening per `minHoursBetween` (idempotent per breach window).
 * With an owner override: a `warn` only alerts (human task, evidence); only a platform `restriction` signal may lower the cadence.
 */
export function decideSlowdown(ev: HealthEval, cur: SlowState, now: Date, hasOwnerOverride: boolean, p: WarmupPolicy['slowdown']): SlowdownDecision {
  if (ev.severity === 'ok') return { action: 'none', reason: 'no_breach' };
  if (hasOwnerOverride && ev.severity === 'warn') return { action: 'alert', reason: 'owner_override_active_no_platform_signal' };
  const recent = cur.lastAt !== null && now.getTime() - cur.lastAt.getTime() < p.minHoursBetween.value * 3_600_000;
  if (recent) return { action: 'alert', reason: 'slowdown_window_already_used' };
  if (cur.level >= p.maxLevel.value) return { action: 'alert', reason: 'max_slowdown_level_reached' };
  // one incident must not escalate the brake every window: once slowed, a further tightening needs evidence NEWER than the last slow-down
  if (cur.lastAt !== null && !ev.breaches.some(b => b.evidenceAt && b.evidenceAt.getTime() > cur.lastAt!.getTime())) return { action: 'alert', reason: 'no_new_evidence_since_last_slowdown' };
  const cooldownUntil = ev.severity === 'restriction' && p.cooldownHours.value > 0 ? new Date(now.getTime() + p.cooldownHours.value * 3_600_000) : cur.cooldownUntil;
  return { action: 'slowdown', level: cur.level + 1, extendDays: cur.extendDays + p.extendDays.value, cooldownUntil, reason: ev.severity === 'restriction' ? 'platform_restriction_signal' : 'measured_breach' };
}
