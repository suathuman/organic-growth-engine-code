/**
 * dueFor: release timing against a brand-local posting window. Regression for a window that crosses local midnight
 * (found by runtime-cycle at 2026-12-02 00:17 CET): before the fix, a window opened yesterday 23:57 for 170 min was treated
 * as closed at 00:17 and the release slipped ~24 h to "today 23:57".
 */
import { describe, expect, it } from 'vitest';
import { dueFor } from '../../apps/worker/production-handlers.js';

const at = (iso: string) => new Date(iso);

describe('dueFor posting window', () => {
  it('inside a same-day window → due now', () => {
    const r = dueFor(at('2026-06-10T14:30:00Z'), 'UTC', { hh: 14, mm: 0, durationMin: 60 })!;
    expect(r.reason).toBe('inside_window'); expect(r.dueAtUtc).toBe('2026-06-10T14:30:00.000Z');
  });
  it('before today\'s window → next window today', () => {
    const r = dueFor(at('2026-06-10T09:00:00Z'), 'UTC', { hh: 14, mm: 0, durationMin: 60 })!;
    expect(r.reason).toBe('next_window'); expect(r.dueAtUtc).toBe('2026-06-10T14:00:00.000Z');
  });
  it('after today\'s window → tomorrow\'s window', () => {
    const r = dueFor(at('2026-06-10T16:00:00Z'), 'UTC', { hh: 14, mm: 0, durationMin: 60 })!;
    expect(r.reason).toBe('next_window'); expect(r.dueAtUtc).toBe('2026-06-11T14:00:00.000Z');
  });
  it('a window opened yesterday that is still open after local midnight → due now (the regression)', () => {
    const r = dueFor(at('2026-12-01T23:17:00Z'), 'Europe/Berlin', { hh: 23, mm: 57, durationMin: 170 })!;   // 00:17 CET
    expect(r.reason).toBe('inside_window'); expect(r.localDay).toBe('2026-12-01'); expect(r.dueAtUtc).toBe('2026-12-01T23:17:00.000Z');
  });
  it('yesterday\'s window already closed → today\'s window, not yesterday\'s', () => {
    const r = dueFor(at('2026-12-02T03:00:00Z'), 'Europe/Berlin', { hh: 23, mm: 0, durationMin: 60 })!;   // 04:00 CET
    expect(r.reason).toBe('next_window'); expect(r.dueAtUtc).toBe('2026-12-02T22:00:00.000Z');
  });
  it('midnight-crossing window across a DST change (America/New_York, 2026-11-01 fall back)', () => {
    // window 23:30 local on 2026-10-31 (EDT, UTC-4) = 03:30Z; 180 min → open until 06:30Z; check at 05:00Z (01:00 EDT/EST ambiguity zone)
    const r = dueFor(at('2026-11-01T05:00:00Z'), 'America/New_York', { hh: 23, mm: 30, durationMin: 180 })!;
    expect(r.reason).toBe('inside_window'); expect(r.localDay).toBe('2026-10-31');
  });
});
