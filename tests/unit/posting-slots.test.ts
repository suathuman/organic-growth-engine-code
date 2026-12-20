/** O7 follow-up: the owner's 4 posts per platform per day spread over local slots >= 3.5 h apart (per account), not all due at once. */
import { describe, expect, it } from 'vitest';
import { nextFreeSlot, slotProblems } from '../../engines/planning/posting-slots.js';
import { parseOwnerOverrides } from '../../engines/planning/owner-overrides.js';

const SLOTS = ['08:30', '12:00', '15:30', '19:00'];   // derived: research GB windows 12:30 / 19:00, gap 3.5 h (owner) — see posting-slots.ts
const TZ = 'Europe/London';

describe('slot validation', () => {
  it('sorted, >= gap incl. overnight, enough slots for the daily posts', () => {
    expect(slotProblems(SLOTS, 210, 4)).toEqual([]);
    expect(slotProblems(['08:30', '11:00', '15:30', '19:00'], 210, 4)[0]).toMatch(/gap_below_210min:08:30-11:00/);
    expect(slotProblems(['01:00', '05:00', '09:00', '13:00', '17:00', '22:30'], 210, 4)).toEqual(['overnight_gap_below_210min:22:30-01:00']);
    expect(slotProblems(['08:30', '12:00', '15:30'], 210, 4)).toEqual(['fewer_slots_than_posts_per_day:3<4']);
    expect(slotProblems(['8:30'], 210, 1)).toEqual(['slot_format_HH:MM']);
    const doc = { schema: 'oge.owner_overrides.v1', brandSlug: 'scalpriva', source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', cadence: { fromAccountAgeDay: 4, postsPerPlatformPerDay: 4, slots: SLOTS } };
    expect(parseOwnerOverrides(doc)?.cadence?.slots).toEqual(SLOTS);
    expect(parseOwnerOverrides({ ...doc, cadence: { ...doc.cadence, slots: ['08:30', '09:00', '15:30', '19:00'] } })).toBeNull();
  });
});

describe('per-account allocation', () => {
  it('four releases on one account land on four slots >= 3.5 h apart; the fifth goes to the next day', () => {
    const now = new Date('2026-12-10T07:00:00Z');   // 07:00 GMT
    const taken: Date[] = []; const got: string[] = [];
    for (let k = 0; k < 5; k++) { const p = nextFreeSlot(now, TZ, SLOTS, taken)!; taken.push(new Date(p.dueAtUtc)); got.push(`${p.localDay} ${p.slot}`); }
    expect(got).toEqual(['2026-12-10 08:30', '2026-12-10 12:00', '2026-12-10 15:30', '2026-12-10 19:00', '2026-12-11 08:30']);
    const ts = taken.map(t => t.getTime()).sort((a, b) => a - b); for (let k = 1; k < ts.length; k++) expect(ts[k]! - ts[k - 1]!).toBeGreaterThanOrEqual(210 * 60_000);
  });
  it('a slot that opened < 30 min ago is due now; a passed slot is skipped; a release already near a slot blocks it', () => {
    const p = nextFreeSlot(new Date('2026-12-10T12:29:00Z'), TZ, SLOTS, [])!; expect(p).toMatchObject({ slot: '12:00', reason: 'slot_open_now', dueAtUtc: '2026-12-10T12:00:00.000Z' });
    expect(nextFreeSlot(new Date('2026-12-10T12:29:00Z'), TZ, SLOTS, [new Date(p.dueAtUtc)])!.slot).toBe('15:30');   // a late pick never costs the next slot
    expect(nextFreeSlot(new Date('2026-12-10T12:40:00Z'), TZ, SLOTS, [])!.slot).toBe('15:30');
    expect(nextFreeSlot(new Date('2026-12-10T12:40:00Z'), TZ, SLOTS, [new Date('2026-12-10T14:00:00Z')])!.slot).toBe('19:00');   // 15:30 is 1.5 h from 14:00
  });
  it('DST: on the spring-forward day the slots stay at local wall time (UTC offset changes)', () => {
    const before = nextFreeSlot(new Date('2027-03-27T06:00:00Z'), TZ, SLOTS, [])!; const after = nextFreeSlot(new Date('2027-03-28T05:00:00Z'), TZ, SLOTS, [])!;
    expect(before.dueAtUtc).toBe('2027-03-27T08:30:00.000Z'); expect(after.dueAtUtc).toBe('2027-03-28T07:30:00.000Z'); expect(after.offsetMinutes).toBe(60);
  });
});
