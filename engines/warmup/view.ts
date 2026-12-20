/**
 * Command Wall card field "Isınma: gün N / faz / sonraki izinli paylaşım / sağlık" (ADR-029). A READ function: `warmupView(c, accountIds, now)`
 * runs inside the wall's existing transaction (batched, no per-account queries beyond one per table) and returns a map account id -> field.
 * Wiring (not done here, to avoid touching wall.ts while wp5 edits it): see ADR-029 "Wall wiring".
 */
import type { Client } from '../../infrastructure/database/db.js';
import { warmupStage, type WarmupStage } from '../planning/next-cycle.js';
import { loadWarmupPolicy, type PolicyLoad } from './policy.js';
import { loadAccountFacts, platformPolicy } from './store.js';
import { nextAllowedPublishAt, rulesAt, type Source } from './phase.js';

export type WarmupHealth = 'ok' | 'alert' | 'slowed' | 'restricted';
export interface WarmupCardField {
  day: number; phase: 'quiet' | 'ramp' | 'established'; /** planner stage (WARM-01) */ stage: WarmupStage['stage'];
  postsPerDayCap: number | null; capSource: Source; slowdownLevel: number; cooldownUntil: string | null;
  nextAllowedAt: string | null; health: WarmupHealth; label: string;
}
const PHASE_TR = { quiet: 'sessiz', ramp: 'rampa', established: 'oturmuş' } as const;
const HEALTH_TR = { ok: 'iyi', alert: 'uyarı', slowed: 'yavaşlatıldı', restricted: 'kısıtlı' } as const;

export async function warmupView(c: Client, accountIds: string[], now: Date, policyLoad?: PolicyLoad): Promise<Map<string, WarmupCardField>> {
  const out = new Map<string, WarmupCardField>(); if (!accountIds.length) return out;
  const facts = await loadAccountFacts(c, accountIds, now); const load = policyLoad ?? loadWarmupPolicy();
  const alerts = new Map<string, Date>();
  for (const r of (await c.query(`SELECT DISTINCT ON (object_id) object_id, at FROM oge.audit_events WHERE action='warmup.alert' AND object_type='account' AND object_id = ANY($1::text[]) AND at > $2 ORDER BY object_id, id DESC`,
    [accountIds, new Date(now.getTime() - 7 * 86_400_000)])).rows) alerts.set(r.object_id, r.at);
  for (const f of facts.values()) {
    const pl = platformPolicy(load, f.platform); if (!pl.ok) continue;
    const factor = pl.policy.slowdown.cadenceFactor.value;
    const r = rulesAt({ policy: pl.pp, factor, owner: f.owner, slow: f.slow, createdAt: f.createdAt, at: now });
    if (r.phase === 'established' && !f.owner) continue;   // warm-up is over and no owner cadence: no field
    const times = [...f.times.map(t => t.at), ...f.planned.map(p => p.at)];
    const next = nextAllowedPublishAt({ policy: pl.pp, factor, owner: f.owner, slow: f.slow, createdAt: f.createdAt, tz: f.tz, times, from: now, noWindows: true });   // same rule as the gate: posting time belongs to the planner
    const cooling = !!f.slow.cooldownUntil && f.slow.cooldownUntil.getTime() > now.getTime();
    const health: WarmupHealth = f.challengeOpen || ['SUSPENDED', 'BLOCKED_POLICY'].includes(f.status) || cooling ? 'restricted' : f.slow.level > 0 ? 'slowed' : alerts.has(f.id) ? 'alert' : 'ok';
    const st = warmupStage(r.ageDays, f.platform);
    out.set(f.id, { day: r.day, phase: r.phase, stage: st.stage, postsPerDayCap: r.cap, capSource: r.capSource, slowdownLevel: f.slow.level, cooldownUntil: f.slow.cooldownUntil?.toISOString() ?? null,
      nextAllowedAt: next?.toISOString() ?? null, health,
      label: `Isınma: gün ${r.day} / ${PHASE_TR[r.phase]} / sonraki izinli paylaşım ${next ? next.toISOString() : '—'} / sağlık ${HEALTH_TR[health]}` });
  }
  return out;
}
