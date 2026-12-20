import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { allMarkets } from '../../engines/global-market/markets.js';
import { resolveLocal } from '../../engines/global-market/schedule.js';

const SEED = 20261127;
const ZONES = allMarkets().flatMap((m) => [...m.timezones]);
const START = Date.UTC(2026, 0, 1);
const END = Date.UTC(2027, 0, 1);

// Oracle formatter is built here independently of the implementation.
function wallOf(utcMs: number, zone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(utcMs));
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return { y: g('year'), m: g('month'), d: g('day'), hh: g('hour'), mm: g('minute') };
}

describe('resolveLocal property', () => {
  it('utc -> local -> resolveLocal returns the same instant (right fold chosen)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: Math.floor((END - START) / 60000) - 1 }), fc.constantFrom(...ZONES), (minutes, zone) => {
        const t = START + minutes * 60000;
        const wall = wallOf(t, zone);
        const earlier = resolveLocal(wall, zone, { gap: 'reject', fold: 'earlier' });
        const later = resolveLocal(wall, zone, { gap: 'reject', fold: 'later' });
        expect(earlier.ok && later.ok).toBe(true);
        if (!earlier.ok || !later.ok) return;
        expect([earlier.utcMs, later.utcMs]).toContain(t);
        const strict = resolveLocal(wall, zone, { gap: 'reject', fold: 'reject' });
        if (strict.ok) {
          expect(strict.utcMs).toBe(t);
          expect(earlier.utcMs).toBe(t);
          expect(later.utcMs).toBe(t);
        } else {
          expect(strict.error).toBe('AMBIGUOUS');
          expect(later.utcMs - earlier.utcMs).toBe(3_600_000);
        }
      }),
      { seed: SEED, numRuns: 400 },
    );
  });

  it('gap/fold classification matches a brute-force scan of UTC quarter-hours around every 2026 transition', () => {
    // northern-hemisphere 2026 transitions (Mar/Oct-Nov) + southern-hemisphere ones (AU: first Sundays of April and October)
    const days = [[2, 7], [2, 8], [2, 9], [2, 28], [2, 29], [2, 30], [9, 24], [9, 25], [9, 26], [9, 31], [10, 1], [10, 2], [3, 4], [3, 5], [3, 6], [9, 3], [9, 4], [9, 5]];
    let gaps = 0;
    let folds = 0;
    for (const zone of ZONES) {
      for (const [mo, da] of days) {
        const dayStart = Date.UTC(2026, mo!, da!);
        const count = new Map<string, number>();
        for (let m = -36 * 60; m < 60 * 60; m += 15) {
          const w = wallOf(dayStart + m * 60000, zone);
          const k = `${w.y}-${w.m}-${w.d}T${w.hh}:${w.mm}`;
          count.set(k, (count.get(k) ?? 0) + 1);
        }
        for (let q = 0; q < 96; q++) {
          const wall = { y: 2026, m: mo! + 1, d: da!, hh: Math.floor(q / 4), mm: (q % 4) * 15 };
          const n = count.get(`${wall.y}-${wall.m}-${wall.d}T${wall.hh}:${wall.mm}`) ?? 0;
          const r = resolveLocal(wall, zone, { gap: 'reject', fold: 'reject' });
          if (n === 0) {
            gaps++;
            expect(r).toEqual({ ok: false, error: 'NONEXISTENT' });
            const s = resolveLocal(wall, zone, { gap: 'shift_forward', fold: 'reject' });
            expect(s.ok && s.resolution).toBe('shifted_forward');
          } else if (n === 1) expect(r.ok).toBe(true);
          else { folds++; expect(r).toEqual({ ok: false, error: 'AMBIGUOUS' }); }
        }
      }
    }
    // independent oracle: a zone observes DST iff its UTC offset differs between January and July (Perth/Brisbane do not);
    // each DST zone has one 1-hour gap and one 1-hour fold per year = 4 quarter-hours each
    const offsetMin = (zone: string, t: number) => { const w = wallOf(t, zone); return (Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm) - t) / 60000; };
    const dstZones = ZONES.filter(z => offsetMin(z, Date.UTC(2026, 0, 15)) !== offsetMin(z, Date.UTC(2026, 6, 15))).length;
    expect(dstZones).toBe(ZONES.length - 2);
    expect(gaps).toBe(dstZones * 4);
    expect(folds).toBe(dstZones * 4);
  });
});
