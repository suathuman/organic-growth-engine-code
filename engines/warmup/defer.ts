/**
 * How the publish handler treats a warm-up HOLD (ADR-029). A HOLD about WHEN (quiet days, cap, spacing, cooldown, window) resolves by time, so the job is DEFERRED
 * (no attempt burned, retried at the time the code names) instead of exhausting its retries into DEAD_LETTER. A HOLD about WHAT (caption restrictions, invalid policy)
 * never resolves by waiting: the job ends terminally with the exact reason (FAILED_TERMINAL, visible to a human), it is not retried and not dead-lettered.
 * Pure.
 */
export type WarmupHoldClass = 'none' | 'wait' | 'terminal';
export const WAIT_CODES = ['warmup_quiet_period', 'warmup_daily_cap', 'warmup_min_spacing', 'warmup_cooldown', 'warmup_outside_window'] as const;
export const MIN_DEFER_MS = 60_000, MAX_DEFER_MS = 6 * 3_600_000, DEFAULT_DEFER_MS = 10 * 60_000;

export function classifyWarmupHolds(findings: { level: string; code: string }[]): WarmupHoldClass {
  const w = findings.filter(f => f.code.startsWith('warmup_')); if (!w.length) return 'none';
  if (findings.some(f => f.level === 'DENIED')) return 'none';   // a DENIED finding keeps its own (terminal) handling
  if (w.some(f => !(WAIT_CODES as readonly string[]).includes(f.code.split(':')[0]!))) return 'terminal';
  return findings.every(f => f.code.startsWith('warmup_') || f.code === 'not_due') ? 'wait' : 'none';
}
/** Delay until the latest time any warm-up wait code names (`wait_until=` / `until=`), clamped; 10 minutes when none is named. */
export function deferDelayMs(findings: { code: string }[], now: Date): number {
  let at = 0;
  for (const f of findings) { const m = /(?:wait_until|until)=(\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(f.code); if (m) at = Math.max(at, Date.parse(m[1]!)); }
  const ms = at > 0 ? at - now.getTime() : DEFAULT_DEFER_MS;
  return Math.min(MAX_DEFER_MS, Math.max(MIN_DEFER_MS, ms));
}
