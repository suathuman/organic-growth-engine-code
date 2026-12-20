/** `planner_tick` (tenant, scheduled): runs the closed-loop next-cycle planner (engines/planning/next-cycle.ts) over all ACTIVE brands. */
import { DEFAULT_POLICY, planNextCycle, type PlannerPolicy } from '../../engines/planning/next-cycle.js';
import type { Handler, Schedule } from './runner.js';

export interface PlannerDeps { clock?: () => Date; policy?: Partial<Omit<PlannerPolicy, 'now'>>; everyMs?: number }
export function plannerHandlers(d: PlannerDeps = {}): { handlers: Record<string, Handler>; schedules: Schedule[] } {
  const planner_tick: Handler = async ({ pool, lease }) => {
    const now = (d.clock ?? (() => new Date()))();
    const r = await planNextCycle(pool, lease.tenantId, { ...DEFAULT_POLICY(now), ...d.policy });
    return { ok: true, result: { period: r.periodKey, enqueued: r.enqueued, brands: r.brands.map(b => ({ slug: b.slug, eligible: b.eligible, blockedBy: b.blockedBy, allocated: b.briefsAllocated, platform: b.platformChoice.platform })) } };
  };
  planner_tick.tenantOnly = true;
  return { handlers: { planner_tick }, schedules: [{ name: 'planner-30m', everyMs: d.everyMs ?? 30 * 60_000, kind: 'planner_tick', operation: 'planner.tick', autonomyClass: 'A1' }] };
}
