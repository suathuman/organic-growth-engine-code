/**
 * O7 follow-up (owner 2026-12-02): the owner's N posts per platform per day are SPREAD over local posting slots, at least `minGapMinutes`
 * (default 210 = 3.5 h) apart, instead of all falling due at the same window start.
 * Slot times are owner data (brand.owner_overrides cadence.slots, local wall time). The research names two GB windows (12:30 and 19:00,
 * DEFAULT_WINDOWS) and a 4 h same-platform gap (synth/account-warmup-2026-12.md cadence_jitter, HEURISTIC); four slots at 3.5 h are DERIVED
 * from those, not measured. No jitter is applied (a jittered time could break the gap).
 * Allocation is per ACCOUNT at release time (production-handlers, under a per-account advisory lock): the first slot at or after `now`
 * (a slot that started < graceMin ago still counts, due now) that is not within minGap of any release already scheduled on that account.
 */
import { resolveLocal } from '../global-market/schedule.js';
import { localDate } from '../sales-attribution/kpi.js';

export const SLOT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const mins = (s: string) => { const m = SLOT_RE.exec(s)!; return Number(m[1]) * 60 + Number(m[2]); };
/** Problems with a slot list (empty = valid): HH:MM, strictly increasing, every gap (incl. last → first next day) >= minGap, at least `perDay` slots. */
export function slotProblems(slots: string[], minGapMinutes: number, perDay: number): string[] {
  const e: string[] = [];
  if (slots.some(s => !SLOT_RE.test(s))) return ['slot_format_HH:MM'];
  if (slots.length < perDay) e.push(`fewer_slots_than_posts_per_day:${slots.length}<${perDay}`);
  const m = slots.map(mins);
  for (let k = 1; k < m.length; k++) if (m[k]! - m[k - 1]! < minGapMinutes) e.push(`gap_below_${minGapMinutes}min:${slots[k - 1]}-${slots[k]}`);
  if (m.length > 1 && m[0]! + 1440 - m.at(-1)! < minGapMinutes) e.push(`overnight_gap_below_${minGapMinutes}min:${slots.at(-1)}-${slots[0]}`);
  return e;
}

export interface SlotPick { dueAtUtc: string; localDay: string; slot: string; offsetMinutes: number; reason: 'slot_open_now' | 'next_free_slot' }
/** Pure. `taken` = due times of releases already scheduled on this account (other logical effects). Looks up to 14 local days ahead. */
export function nextFreeSlot(now: Date, tz: string, slots: string[], taken: Date[], o: { minGapMinutes?: number; graceMinutes?: number } = {}): SlotPick | null {
  const gap = (o.minGapMinutes ?? 210) * 60_000; const grace = (o.graceMinutes ?? 30) * 60_000;
  let day = localDate(now, tz);
  for (let d = 0; d < 14; d++) {
    const [y, mo, dd] = day.split('-').map(Number) as [number, number, number];
    for (const s of slots) {
      const r = resolveLocal({ y, m: mo, d: dd, hh: Math.floor(mins(s) / 60), mm: mins(s) % 60 }, tz, { gap: 'shift_forward', fold: 'earlier' }); if (!r.ok) continue;
      if (r.utcMs < now.getTime() - grace) continue;
      if (taken.some(t => Math.abs(t.getTime() - r.utcMs) < gap)) continue;
      const open = r.utcMs <= now.getTime();
      // the due time is the SLOT START even when it opened a few minutes ago (dispatch publishes anything due <= now): later picks measure the gap from it
      return { dueAtUtc: r.iso, localDay: day, slot: s, offsetMinutes: r.offsetMinutes, reason: open ? 'slot_open_now' : 'next_free_slot' };
    }
    day = new Date(Date.UTC(y, mo - 1, dd + 1)).toISOString().slice(0, 10);
  }
  return null;
}
