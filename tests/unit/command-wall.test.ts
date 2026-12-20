/** ADR-023 Command Wall: pure parts — score, spend ring, median, stagger planner, card digest, static-route matcher. */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { RULES, scoreAccount, type ScoreInput } from '../../engines/command-wall/score.js';
import { median, ringPercent } from '../../engines/command-wall/budget-view.js';
import { planStagger } from '../../engines/command-wall/stagger.js';
import { cardDigest } from '../../engines/command-wall/pause-card.js';
import { isConsoleStatic } from '../../apps/api/console-routes.js';
import { resolveMetrics, viewsPerHour, viralRatios, VIRAL_MIN_SAMPLE } from '../../engines/command-wall/phones.js';

const now = new Date('2026-12-01T12:00:00Z');
const base: ScoreInput = { status: 'ACTIVE', challengeOpen: false, health: { state: 'healthy', checkedAt: new Date(now.getTime() - 3600e3) }, tokenExpiresAt: null, restrictionEvents14d: 0, unclearOutcomes: 0, now };

describe('scoreAccount', () => {
  it('a clean active account scores 100 with no deductions', () => {
    expect(scoreAccount(base)).toEqual({ score: 100, band: 'good', deductions: [] });
  });
  it('restrictions cost 25 each, at most 50', () => {
    expect(scoreAccount({ ...base, restrictionEvents14d: 1 }).score).toBe(75);
    expect(scoreAccount({ ...base, restrictionEvents14d: 2 }).score).toBe(50);
    expect(scoreAccount({ ...base, restrictionEvents14d: 9 }).score).toBe(50);
  });
  it('ambiguous outcomes cost 15 each, at most 30', () => {
    expect(scoreAccount({ ...base, unclearOutcomes: 1 }).score).toBe(85);
    expect(scoreAccount({ ...base, unclearOutcomes: 5 }).score).toBe(70);
  });
  it('lost authority and open challenge are critical; setup is only a watch', () => {
    expect(scoreAccount({ ...base, status: 'SUSPENDED' }).band).toBe('critical');
    expect(scoreAccount({ ...base, status: 'SETUP_IN_PROGRESS' })).toMatchObject({ score: 70, band: 'watch' });
    expect(scoreAccount({ ...base, challengeOpen: true, status: 'RECONNECT' }).score).toBe(15);
  });
  it('unknown statuses fail closed (treated like lost)', () => {
    expect(scoreAccount({ ...base, status: 'SOMETHING_NEW' }).deductions[0]!.code).toBe('status_unknown');
  });
  it('health: never checked, degraded, lost, stale', () => {
    expect(scoreAccount({ ...base, health: null }).deductions.map(d => d.code)).toEqual(['health_never_checked']);
    expect(scoreAccount({ ...base, health: { state: 'degraded', checkedAt: now } }).score).toBe(80);
    expect(scoreAccount({ ...base, health: { state: 'lost', checkedAt: now } }).score).toBe(50);
    expect(scoreAccount({ ...base, health: { state: 'healthy', checkedAt: new Date(now.getTime() - RULES.healthStaleMs - 1) } }).score).toBe(90);
  });
  it('token expiring within 72 h or already expired', () => {
    expect(scoreAccount({ ...base, tokenExpiresAt: new Date(now.getTime() + 3600e3) }).score).toBe(90);
    expect(scoreAccount({ ...base, tokenExpiresAt: new Date(now.getTime() - 1) }).deductions[0]!.text).toMatch(/doldu/);
    expect(scoreAccount({ ...base, tokenExpiresAt: new Date(now.getTime() + 30 * 86400e3) }).score).toBe(100);
  });
  it('garbage counts never add points', () => {
    expect(scoreAccount({ ...base, restrictionEvents14d: -3, unclearOutcomes: Number.NaN }).score).toBe(100);
  });
  it('property: score is 0..100, equals 100 − Σ deductions (clamped), deductions sorted, band consistent', () => {
    const st = fc.constantFrom('ACTIVE', 'SUSPENDED', 'RECONNECT', 'SETUP_IN_PROGRESS', 'READY_FOR_PILOT', 'CONFLICT', 'X');
    fc.assert(fc.property(st, fc.boolean(), fc.integer({ min: 0, max: 20 }), fc.integer({ min: 0, max: 20 }), fc.constantFrom(null, 'healthy', 'degraded', 'lost'), (s, ch, r, u, hs) => {
      const res = scoreAccount({ ...base, status: s, challengeOpen: ch, restrictionEvents14d: r, unclearOutcomes: u, health: hs ? { state: hs, checkedAt: now } : null });
      const sum = res.deductions.reduce((a, d) => a + d.points, 0);
      expect(res.score).toBe(Math.max(0, 100 - sum));
      expect(res.score).toBeGreaterThanOrEqual(0); expect(res.score).toBeLessThanOrEqual(100);
      for (let i = 1; i < res.deductions.length; i++) expect(res.deductions[i - 1]!.points).toBeGreaterThanOrEqual(res.deductions[i]!.points);
      expect(res.band).toBe(res.score >= RULES.bandGood ? 'good' : res.score >= RULES.bandWatch ? 'watch' : 'critical');
    }));
  });
});

describe('ringPercent (share LEFT)', () => {
  it('100 only while nothing is used; 0 only when nothing is left', () => {
    expect(ringPercent(1000n, 0n)).toBe(100);
    expect(ringPercent(1000n, 1n)).toBe(99);          // never 100 once something is used
    expect(ringPercent(1000n, 999n)).toBe(1);         // never 0 while something is left
    expect(ringPercent(1000n, 1000n)).toBe(0);
    expect(ringPercent(1000n, 5000n)).toBe(0);
    expect(ringPercent(1000n, 500n)).toBe(50);
    expect(ringPercent(0n, 0n)).toBeNull();
  });
  it('property: floor-based, bounded, monotone in use', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: 10n ** 15n }), fc.bigInt({ min: 0n, max: 10n ** 15n }), fc.bigInt({ min: 0n, max: 10n ** 6n }), (limit, used, more) => {
      const a = ringPercent(limit, used)!, b = ringPercent(limit, used + more)!;
      expect(a).toBeGreaterThanOrEqual(0); expect(a).toBeLessThanOrEqual(100);
      expect(b).toBeLessThanOrEqual(a);
      if (used > 0n && used < limit) { expect(a).toBeGreaterThanOrEqual(1); expect(a).toBeLessThanOrEqual(99); }
    }));
  });
});

describe('median', () => {
  it('odd, even, ignores non-positive, empty', () => {
    expect(median([5n, 1n, 3n])).toBe(3n);
    expect(median([4n, 1n, 3n, 2n])).toBe(2n);        // (2+3)/2 floored
    expect(median([0n, -2n, 7n])).toBe(7n);
    expect(median([])).toBeNull();
  });
});

describe('planStagger', () => {
  const acc = (n: number, bad: number[] = []) => Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, publishable: !bad.includes(i), reason: bad.includes(i) ? 'stopped:account' : undefined }));
  const strict = { gap: 'reject', fold: 'reject' } as const;
  it('N publishable accounts → N slots exactly gap apart; non-publishable ones listed as skipped', () => {
    const r = planStagger({ accounts: acc(4, [2]), start: { y: 2026, m: 12, d: 2, hh: 20, mm: 0 }, zone: 'Europe/Berlin', gapMinutes: 15, policy: strict, now });
    if (!r.ok) throw new Error(r.error);
    expect(r.slots.map(s => s.utc)).toEqual(['2026-12-02T19:00:00.000Z', '2026-12-02T19:15:00.000Z', '2026-12-02T19:30:00.000Z']);
    expect(r.skipped).toEqual([{ accountId: acc(4)[2]!.id, reason: 'stopped:account' }]);
    expect(r.endsAt).toBe('2026-12-02T19:30:00.000Z');
  });
  it('gap is absolute across a DST change (Berlin, 2027-03-28)', () => {
    const r = planStagger({ accounts: acc(3), start: { y: 2027, m: 3, d: 28, hh: 1, mm: 30 }, zone: 'Europe/Berlin', gapMinutes: 30, policy: strict, now });
    if (!r.ok) throw new Error(r.error);
    const t = r.slots.map(s => Date.parse(s.utc));
    expect(t[1]! - t[0]!).toBe(30 * 60e3); expect(t[2]! - t[1]!).toBe(30 * 60e3);
  });
  it('fails closed: bad gap, duplicates, too many, past, nonexistent local time, unknown zone', () => {
    const s = { y: 2026, m: 12, d: 2, hh: 20, mm: 0 };
    const run = (o: Partial<Parameters<typeof planStagger>[0]>) => planStagger({ accounts: acc(2), start: s, zone: 'Europe/Berlin', gapMinutes: 30, policy: strict, now, ...o });
    expect(run({ gapMinutes: 20 })).toEqual({ ok: false, error: 'gap_must_be_15_minute_steps' });
    expect(run({ gapMinutes: 0 })).toEqual({ ok: false, error: 'gap_must_be_15_minute_steps' });
    expect(run({ gapMinutes: 735 })).toEqual({ ok: false, error: 'gap_must_be_15_minute_steps' });
    expect(run({ accounts: [acc(1)[0]!, acc(1)[0]!] })).toEqual({ ok: false, error: 'duplicate_account' });
    expect(run({ accounts: acc(51) })).toEqual({ ok: false, error: 'accounts_1_to_50' });
    expect(run({ accounts: [] })).toEqual({ ok: false, error: 'accounts_1_to_50' });
    expect(run({ start: { y: 2026, m: 11, d: 1, hh: 10, mm: 0 } })).toEqual({ ok: false, error: 'start_in_past' });
    expect(run({ start: { y: 2027, m: 3, d: 28, hh: 2, mm: 30 } })).toEqual({ ok: false, error: 'start_nonexistent' });
    expect(run({ zone: 'Mars/Olympus' })).toEqual({ ok: false, error: 'start_unknown_zone' });
  });
  it('all accounts skipped → no slots, still ok', () => {
    const r = planStagger({ accounts: acc(2, [0, 1]), start: { y: 2026, m: 12, d: 2, hh: 20, mm: 0 }, zone: 'Europe/Berlin', gapMinutes: 15, policy: strict, now });
    expect(r.ok && r.slots.length === 0 && r.skipped.length === 2).toBe(true);
  });
});

describe('cardDigest', () => {
  const sc = { tenantId: '11111111-1111-4111-8111-111111111111', brandId: null };
  const ids = ['00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001'];
  it('order of ids and surrounding whitespace in the reason do not matter; everything else does', () => {
    const d = cardDigest(sc, ids, 'policy check');
    expect(cardDigest(sc, [...ids].reverse(), '  policy check ')).toBe(d);
    expect(cardDigest(sc, ids, 'policy check!')).not.toBe(d);
    expect(cardDigest(sc, ids.slice(0, 1), 'policy check')).not.toBe(d);
    expect(cardDigest({ ...sc, brandId: '22222222-2222-4222-8222-222222222222' }, ids, 'policy check')).not.toBe(d);
    expect(cardDigest({ ...sc, tenantId: '33333333-3333-4333-8333-333333333333' }, ids, 'policy check')).not.toBe(d);
  });
});

describe('isConsoleStatic (auth exemption)', () => {
  it('only the three exact GET paths', () => {
    for (const u of ['/console', '/console/app.js', '/console/approve-all.js', '/console/app.css']) expect(isConsoleStatic('GET', u)).toBe(true);
    for (const u of ['/console/', '/console?x=1', '/console/app.js?v=1', '/console/../v1/console/wall', '/consoleX', '/v1/console/wall', '/console/index.html', '/CONSOLE'])
      expect(isConsoleStatic('GET', u)).toBe(false);
    expect(isConsoleStatic('POST', '/console')).toBe(false);
    expect(isConsoleStatic('HEAD', '/console')).toBe(false);
  });
});

describe('phones: resolveMetrics', () => {
  const t = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m));
  it('latest observation per metric wins; aliases resolve (FB plays → views, reactions → likes); null ≠ 0 keeps its reason', () => {
    const r = resolveMetrics([
      { externalId: 'a', metric: 'views', definition: 'd', observedAt: t(0), value: 100, nullReason: null },
      { externalId: 'a', metric: 'views', definition: 'd', observedAt: t(30), value: 160, nullReason: null },
      { externalId: 'a', metric: 'saves', definition: 'd', observedAt: t(30), value: null, nullReason: 'not_exposed' },
      { externalId: 'f', metric: 'plays', definition: 'p', observedAt: t(5), value: 70, nullReason: null },
      { externalId: 'f', metric: 'reactions', definition: 'r', observedAt: t(5), value: 0, nullReason: null },
    ]);
    expect(r.get('a')!.metrics.views).toEqual({ value: 160, metric: 'views' });
    expect(r.get('a')!.metrics.saves).toEqual({ value: null, reason: 'not_exposed', metric: 'saves' });
    expect(r.get('a')!.metrics.likes).toEqual({ value: null, reason: 'not_collected' });
    expect(r.get('a')!.asOf).toEqual(t(30));
    expect(r.get('f')!.metrics.views).toEqual({ value: 70, metric: 'plays' });
    expect(r.get('f')!.metrics.likes).toEqual({ value: 0, metric: 'reactions' });   // a real 0 stays 0
  });
  it('an older non-null read does not hide a newer null read of the same metric', () => {
    const r = resolveMetrics([
      { externalId: 'a', metric: 'likes', definition: 'd', observedAt: t(0), value: 9, nullReason: null },
      { externalId: 'a', metric: 'likes', definition: 'd', observedAt: t(9), value: null, nullReason: 'collection_window_missed' },
    ]);
    expect(r.get('a')!.metrics.likes).toEqual({ value: null, reason: 'collection_window_missed', metric: 'likes' });
  });
});
describe('phones: viewsPerHour', () => {
  const at = (h: number) => new Date(Date.UTC(2026, 11, 1, h));
  it('needs two reads of the same definition; never negative', () => {
    expect(viewsPerHour([]).perHour).toBeNull();
    expect(viewsPerHour([{ at: at(0), value: 10, definition: 'x' }]).reason).toBe('need_two_reads');
    expect(viewsPerHour([{ at: at(0), value: 10, definition: 'x' }, { at: at(2), value: 50, definition: 'y' }]).reason).toBe('need_two_reads_same_definition');
    expect(viewsPerHour([{ at: at(0), value: 10, definition: 'x' }, { at: at(2), value: 50, definition: 'x' }]).perHour).toBe(20);
    expect(viewsPerHour([{ at: at(0), value: 50, definition: 'x' }, { at: at(2), value: 40, definition: 'x' }]).perHour).toBe(0);
  });
});
describe('phones: viralRatios', () => {
  it('ratio vs the account\'s own median of the OTHER posts; needs a minimum sample; nulls are skipped, never 0', () => {
    const posts = [{ id: 'v', views: 9000 }, ...Array.from({ length: VIRAL_MIN_SAMPLE }, (_, i) => ({ id: 'p' + i, views: 1000 + i * 10 })), { id: 'n', views: null }];
    const r = viralRatios(posts);
    expect(r.get('v')).toEqual({ ratio: 8.8, viral: true });          // 9000 / median 1020 = 8.82, floored
    expect(r.get('p0')!.viral).toBe(false);
    expect(r.get('n')).toEqual({ ratio: null, viral: false, reason: 'no_views' });
    const edge = viralRatios([{ id: 'e', views: 2995 }, ...Array.from({ length: 5 }, (_, i) => ({ id: 'q' + i, views: 1000 }))]);
    expect(edge.get('e')).toEqual({ ratio: 2.9, viral: false });       // 2.995 is not 3: no rounding up into "viral"
    const few = viralRatios([{ id: 'a', views: 9000 }, { id: 'b', views: 10 }]);
    expect(few.get('a')).toEqual({ ratio: null, viral: false, reason: 'low_sample' });
  });
});
