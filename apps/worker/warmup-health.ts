/**
 * `warmup_health_watch` (tenant job, scheduled every 30 min): ADR-029. For every ACTIVE account still in warm-up (or with an owner cadence) it
 * evaluates the health facts OGE already collects (engines/warmup/health.ts) and, on a breach:
 *   - SLOWS DOWN (append-only `warmup.slowdown`: level +1, phase extension, cooldown on a restriction signal), bounded and idempotent;
 *   - raises a human task with the evidence (`humanTask`), once per level / per day;
 *   - never deletes anything, never stops the account, never changes its lifecycle state.
 * Owner override (wp3 mechanism): a measured `warn` only ALERTS (`warmup.alert` + human task). Only a platform restriction signal may lower the
 * cadence below the owner's number, and that event carries the evidence and `ownerOverride: true`.
 * It also never touches a provider: it only reads OGE's own tables.
 */
import { withScope } from '../../infrastructure/database/db.js';
import { loadAccountFacts, loadHealthFacts, platformPolicy, slowStateOf } from '../../engines/warmup/store.js';
import { loadWarmupPolicy, type PolicyLoad } from '../../engines/warmup/policy.js';
import { rulesAt } from '../../engines/warmup/phase.js';
import { decideSlowdown, evaluateHealth } from '../../engines/warmup/health.js';
import { humanTask } from './diagnosis.js';
import type { Handler, Schedule } from './runner.js';

export interface WarmupHealthDeps { clock?: () => Date; policyLoad?: PolicyLoad }
export function warmupHealthHandlers(d: WarmupHealthDeps = {}): { handlers: Record<string, Handler>; schedules: Schedule[] } {
  const clock = d.clock ?? (() => new Date());
  const warmup_health_watch: Handler = async ({ pool, lease }) => {
    const T = { tenantId: lease.tenantId }; const now = clock(); const load = d.policyLoad ?? loadWarmupPolicy();
    if (!load.ok) return { ok: false, retryable: false, error: `warmup policy invalid: ${load.error}` };
    const ids = (await withScope(pool, T, c => c.query(`SELECT id FROM oge.account_registry WHERE status='ACTIVE'`))).rows.map(r => r.id as string);
    const out = { checked: 0, slowed: 0, alerted: 0, ok: 0, skipped: 0, notEvaluable: 0 };
    for (const id of ids) {
      const done = await withScope(pool, T, async c => {
        const f = (await loadAccountFacts(c, [id], now)).get(id); if (!f) return null;
        const pl = platformPolicy(load, f.platform); if (!pl.ok) return null;
        const r = rulesAt({ policy: pl.pp, factor: pl.policy.slowdown.cadenceFactor.value, owner: f.owner, slow: f.slow, createdAt: f.createdAt, at: now });
        if (r.phase === 'established' && !f.owner) return null;
        const ev = evaluateHealth(await loadHealthFacts(c, f, pl.policy, now), pl.policy.health);
        const dec = decideSlowdown(ev, slowStateOf(f), now, !!f.owner, pl.policy.slowdown);
        return { f, ev, dec, day: r.day };
      });
      if (!done) { out.skipped++; continue; }
      out.checked++; if (done.ev.notEvaluable.length) out.notEvaluable++;
      const { f, ev, dec, day } = done; const B = { tenantId: f.tenantId, brandId: f.brandId };
      if (dec.action === 'none') { out.ok++; continue; }
      const evidence = { accountId: f.id, platform: f.platform, accountDay: day, severity: ev.severity, breaches: ev.breaches.map(b => ({ ...b, evidenceAt: b.evidenceAt ? b.evidenceAt.toISOString() : null })),   // plain JSON only: the task payload is canonical-JSON (no Date objects)
         notEvaluable: ev.notEvaluable, ownerOverride: !!f.owner, ownerOverrideSource: f.owner?.source ?? null, reason: dec.reason };
      if (dec.action === 'slowdown') {
        const detail = { ...evidence, at: now.toISOString(), level: dec.level, extendDays: dec.extendDays, cooldownUntil: dec.cooldownUntil?.toISOString() ?? null, previousLevel: f.slow.level, rule: 'tighten-only; nothing deleted, no stop, no lifecycle change' };
        await withScope(pool, B, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'warmup-health-watch','warmup.slowdown','account',$3,$4::jsonb)`, [f.tenantId, f.brandId, f.id, JSON.stringify(detail)]));
        await humanTask(pool, f.tenantId, f.brandId, { type: 'warmup_slowdown', subject: `${f.id}:L${dec.level}`, detail });
        out.slowed++;
      } else {
        const subject = `${f.id}:${ev.breaches.map(b => b.code).sort().join('+')}:${now.toISOString().slice(0, 10)}`;
        const t = await humanTask(pool, f.tenantId, f.brandId, { type: 'warmup_alert', subject, detail: evidence });
        if (t.created) await withScope(pool, B, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'warmup-health-watch','warmup.alert','account',$3,$4::jsonb)`, [f.tenantId, f.brandId, f.id, JSON.stringify(evidence)]));
        out.alerted++;
      }
    }
    return { ok: true, result: out };
  };
  warmup_health_watch.tenantOnly = true;
  return { handlers: { warmup_health_watch }, schedules: [{ name: 'warmup-health-30m', everyMs: 30 * 60_000, kind: 'warmup_health_watch', operation: 'warmup.health', autonomyClass: 'A1' }] };
}
