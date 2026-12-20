/**
 * Warm-up phase, cadence and next-allowed-publish computation (ADR-029). Pure.
 *
 * Built ON the planner's WARM-01 model (engines/planning/next-cycle.ts `warmupStage`, wp3): the account age is the same number
 * (`floor(hours since account_registry.created_at / 24)`), "account day N" = age + 1, and the owner's cadence override
 * (engines/planning/owner-overrides.ts `ownerPlatformCap`) is used as-is. What this adds is the PUBLISH-side policy: post caps per
 * day, spacing, local windows and the slow-down brake. Precedence (ADR-029): an explicit owner override wins over the policy default
 * caps and slots; the policy default applies only where no override exists; a health slow-down is a brake on top of both.
 */
import { resolveLocal } from '../global-market/schedule.js';
import { localDate } from '../sales-attribution/kpi.js';
import { ownerPlatformCap, type OwnerCadence } from '../planning/owner-overrides.js';
import type { PlatformPolicy } from './policy.js';

/** Same arithmetic as the planner's SQL: floor(elapsed / 24 h). Negative clamps to 0. */
export function accountAgeDays(createdAt: Date, at: Date): number { return Math.max(0, Math.floor((at.getTime() - createdAt.getTime()) / 86_400_000)); }

export interface Slow { level: number; extendDays: number; cooldownUntil: Date | null }
export const NO_SLOW: Slow = { level: 0, extendDays: 0, cooldownUntil: null };
export type Source = 'owner_override' | 'policy_default';

export interface Rules {
  ageDays: number; day: number;
  /** 'quiet' = no publishing; 'ramp' = capped cadence; 'established' = policy no longer restricts (owner cap, if any, still applies). */
  phase: 'quiet' | 'ramp' | 'established';
  /** posts per local day for this platform; null = unlimited */
  cap: number | null; capSource: Source; baseCap: number | null; slowedLevel: number;
  gapMinutes: number; gapSource: Source;
  /** false under owner slots: the planner's slot allocator already enforces the owner's gap (on due times); dispatch jitter must not trip it */
  spacingEnforced: boolean;
  /** null = no window restriction (owner slots are allocated by the planner) */
  windows: { startMin: number; endMin: number }[] | null; windowSource: Source;
  /** content restrictions (links / CTA / hashtags / health claims) apply */
  contentRestricted: boolean;
}
const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** `noWindows`: the planner/stagger/owner slot is the single source of posting time, so the policy windows are not applied (quiet days, cap, spacing and cooldown still are). */
export function rulesAt(a: { policy: PlatformPolicy; factor: number; owner: OwnerCadence | null; slow: Slow; createdAt: Date; at: Date; noWindows?: boolean }): Rules {
  const P = a.policy; const ageDays = accountAgeDays(a.createdAt, a.at); const day = ageDays + 1;
  const quiet = P.quietDays.value; const ends = P.warmupEndsDay.value;
  // the policy phase moves back by the slow-down extension, but never into the quiet days again
  const effDay = day <= quiet ? day : Math.max(day - a.slow.extendDays, quiet + 1);
  const phase: Rules['phase'] = effDay <= quiet ? 'quiet' : effDay > ends ? 'established' : 'ramp';
  const seg = P.ramp.value.find(s => effDay >= s.fromDay && effDay <= s.toDay);
  const policyCap = phase === 'quiet' ? 0 : phase === 'established' ? null : (seg?.maxPostsPerDay ?? 0);
  const base = a.owner ? ownerPlatformCap(a.owner, ageDays) : policyCap;
  const slowed = base !== null && base > 0 && a.slow.level > 0 ? Math.max(1, Math.floor(base * Math.pow(a.factor, a.slow.level))) : base;
  return {
    ageDays, day, phase, cap: slowed, baseCap: base, capSource: a.owner ? 'owner_override' : 'policy_default', slowedLevel: slowed !== base ? a.slow.level : 0,
    // once the policy phase is over it no longer restricts spacing or windows; an owner gap / slots (if any) still describe the brand's own rhythm
    gapMinutes: a.owner?.minGapMinutes ?? (phase === 'established' ? 0 : P.minSpacingMinutes.value), gapSource: a.owner?.minGapMinutes ? 'owner_override' : 'policy_default',
    // an owner override sets the rhythm: its slots / gap are enforced by the planner on due times and its cap bounds bursts, so no extra policy spacing on dispatch times
    spacingEnforced: !a.owner,
    windows: a.owner?.slots || a.noWindows || phase === 'established' ? null : P.windows.value.map(w => ({ startMin: hm(w.from), endMin: hm(w.to) })),
    windowSource: a.owner?.slots ? 'owner_override' : 'policy_default',
    contentRestricted: phase !== 'established',
  };
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
export function localMinutes(d: Date, tz: string): number {
  let f = fmtCache.get(tz); if (!f) { f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }); fmtCache.set(tz, f); }
  const p = f.formatToParts(d); return Number(p.find(x => x.type === 'hour')!.value) * 60 + Number(p.find(x => x.type === 'minute')!.value);
}
const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export const windowsLabel = (w: { startMin: number; endMin: number }[]) => w.map(x => `${hhmm(x.startMin)}-${hhmm(x.endMin)}`).join('|');

export interface GateInput { policy: PlatformPolicy; factor: number; owner: OwnerCadence | null; slow: Slow; createdAt: Date; tz: string; now: Date; times: Date[]; noWindows?: boolean }
export interface GateResult { holds: string[]; rules: Rules; used: number; applied: { cadence: Source; spacing: Source; windows: Source } }

/** Decision at `now` for ONE more post on the account. `times` = dispatch times (ambiguous outcomes included) of the account's OTHER posts. Exact reasons. */
export function checkNow(g: GateInput): GateResult {
  const r = rulesAt({ ...g, at: g.now }); const holds: string[] = [];
  const src = r.capSource;
  if (g.slow.cooldownUntil && g.slow.cooldownUntil.getTime() > g.now.getTime()) holds.push(`warmup_cooldown:until=${g.slow.cooldownUntil.toISOString()},level=${g.slow.level}`);
  const today = localDate(g.now, g.tz);
  const used = g.times.filter(t => localDate(t, g.tz) === today).length;
  if (r.cap === 0) holds.push(src === 'owner_override' ? `warmup_quiet_period:day=${r.day},src=owner_override` : `warmup_quiet_period:day=${r.day},quiet_days=${g.policy.quietDays.value},src=policy_default`);
  else {
    if (r.cap !== null && used >= r.cap) holds.push(`warmup_daily_cap:used=${used},max=${r.cap},base=${r.baseCap},slowed_level=${r.slowedLevel},src=${src}`);
    const gap = r.gapMinutes * 60_000;
    const near = !r.spacingEnforced ? undefined : g.times.filter(t => Math.abs(t.getTime() - g.now.getTime()) < gap).map(t => t.getTime() + gap).sort((x, y) => y - x)[0];
    if (near !== undefined) holds.push(`warmup_min_spacing:wait_until=${new Date(near).toISOString()},gap_min=${r.gapMinutes},src=${r.gapSource}`);
    if (r.windows) {
      const lm = localMinutes(g.now, g.tz);
      if (!r.windows.some(w => lm >= w.startMin && lm < w.endMin)) holds.push(`warmup_outside_window:local=${hhmm(lm)},windows=${windowsLabel(r.windows)},src=${r.windowSource}`);
    }
  }
  return { holds, rules: r, used, applied: { cadence: r.capSource, spacing: r.gapSource, windows: r.windowSource } };
}

const addDay = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + 1)).toISOString().slice(0, 10);
function wallMs(day: string, minutes: number, tz: string): number | null {
  const d = minutes >= 1440 ? addDay(day) : day; const m = minutes % 1440;
  const r = resolveLocal({ y: +d.slice(0, 4), m: +d.slice(5, 7), d: +d.slice(8, 10), hh: Math.floor(m / 60), mm: m % 60 }, tz, { gap: 'shift_forward', fold: 'earlier' });
  return r.ok ? r.utcMs : null;
}

/** Earliest instant >= `from` at which `checkNow` would pass for a new post (quiet days, cap, spacing, window, cooldown). `times` may include planned (future) posts. null = none within the horizon. */
export function nextAllowedPublishAt(g: Omit<GateInput, 'now'> & { from: Date; horizonDays?: number }): Date | null {
  let day = localDate(g.from, g.tz);
  for (let i = 0; i < (g.horizonDays ?? 60); i++, day = addDay(day)) {
    const first = rulesAt({ ...g, at: g.from });
    const wins = first.windows ?? [{ startMin: 0, endMin: 1440 }];
    for (const w of wins) {
      const s = wallMs(day, w.startMin, g.tz), e = wallMs(day, w.endMin, g.tz); if (s === null || e === null) continue;
      let c = Math.max(g.from.getTime(), s, g.slow.cooldownUntil?.getTime() ?? 0);
      const gap = rulesAt({ ...g, at: new Date(c) }).gapMinutes * 60_000;
      for (let k = 0; k < 100; k++) { const x = g.times.find(t => Math.abs(t.getTime() - c) < gap); if (!x) break; c = Math.max(c, x.getTime() + gap); }
      if (c >= e) continue;
      const r = rulesAt({ ...g, at: new Date(c) });
      if (r.cap === 0) continue;
      const cd = localDate(new Date(c), g.tz);
      if (r.cap !== null && g.times.filter(t => localDate(t, g.tz) === cd).length >= r.cap) continue;
      return new Date(c);
    }
  }
  return null;
}
