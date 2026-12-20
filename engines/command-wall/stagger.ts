/**
 * Command Wall (ADR-023): staggered-slot PREVIEW. "Post to these N accounts, starting at <local time>, <gap> minutes apart"
 * becomes N exact UTC instants. PURE and side-effect free: it schedules nothing. Real publishing still goes through
 * manifest → approval → preflight; this only answers "when would each one go" so an operator can see the plan first.
 *
 * Rules: the gap is a whole multiple of 15 minutes (15..720), 1..50 distinct accounts, the start is resolved in the
 * brand's zone with the explicit DST policy of engines/global-market/schedule.ts (fail closed), later slots are the start
 * plus i × gap in absolute time (so a DST change between slots never squeezes or stretches the gap).
 * Accounts the runtime would not publish for right now are listed as `skipped` with the reason, never silently dropped.
 */
import { resolveLocal, type SchedulePolicy, type WallTime } from '../global-market/schedule.js';

export const GAP_STEP_MIN = 15;
export const GAP_MAX_MIN = 720;
export const MAX_ACCOUNTS = 50;

export interface StaggerAccount { id: string; publishable: boolean; reason?: string }
export interface StaggerInput { accounts: StaggerAccount[]; start: WallTime; zone: string; gapMinutes: number; policy: SchedulePolicy; now: Date }
export interface StaggerSlot { accountId: string; index: number; utc: string; local: string }
export type StaggerResult =
  | { ok: true; slots: StaggerSlot[]; skipped: { accountId: string; reason: string }[]; resolution: string; endsAt: string }
  | { ok: false; error: string };

const localLabel = (utcMs: number, zone: string) => new Intl.DateTimeFormat('tr-TR', {
  timeZone: zone, weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(utcMs));

export function planStagger(i: StaggerInput): StaggerResult {
  if (!Number.isSafeInteger(i.gapMinutes) || i.gapMinutes < GAP_STEP_MIN || i.gapMinutes > GAP_MAX_MIN || i.gapMinutes % GAP_STEP_MIN !== 0)
    return { ok: false, error: 'gap_must_be_15_minute_steps' };
  if (!Array.isArray(i.accounts) || i.accounts.length < 1 || i.accounts.length > MAX_ACCOUNTS) return { ok: false, error: 'accounts_1_to_50' };
  const ids = i.accounts.map(a => a.id);
  if (new Set(ids).size !== ids.length) return { ok: false, error: 'duplicate_account' };
  const r = resolveLocal(i.start, i.zone, i.policy);
  if (!r.ok) return { ok: false, error: `start_${r.error.toLowerCase()}` };
  if (r.utcMs <= i.now.getTime()) return { ok: false, error: 'start_in_past' };

  const skipped = i.accounts.filter(a => !a.publishable).map(a => ({ accountId: a.id, reason: a.reason ?? 'not_publishable' }));
  const go = i.accounts.filter(a => a.publishable);
  const slots = go.map((a, idx) => {
    const t = r.utcMs + idx * i.gapMinutes * 60_000;
    return { accountId: a.id, index: idx, utc: new Date(t).toISOString(), local: localLabel(t, i.zone) };
  });
  const last = slots.length ? Date.parse(slots[slots.length - 1]!.utc) : r.utcMs;
  return { ok: true, slots, skipped, resolution: r.resolution, endsAt: new Date(last).toISOString() };
}
