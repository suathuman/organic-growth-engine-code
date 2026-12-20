/**
 * Private-reply backlog vs the 7-day window (comment→DM funnel research 2026-12-02 §9.2). Read-mostly: for each account it projects how long the
 * pending comment→DM queue needs at the account's private-reply hourly ceiling (operator cap clamped to the provider's 750/h) and counts the
 * comments that would be answered after their window closes. With `alert`, one escalation (on the oldest at-risk comment) tells a human to
 * raise the cap (an operator act) before comments are lost. Pure projection; nothing is sent.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { PLATFORM_RULES, privateReplyHourlyCeiling } from './platform-rules.js';
import type { Platform } from './types.js';

export interface BacklogRow { accountId: string; platform: Platform; pending: number; hourlyCeiling: number; dailyCap: number; hoursToDrain: number; atRisk: number; expired: number; oldestEventId: string | null }

/** Pure: given pending comment times (oldest first, as respondBrand drains them), which ones are answered after their window? */
export function projectBacklog(commentTimes: Date[], now: Date, windowMs: number, perHour: number, perDay: number): { atRisk: number; expired: number; hoursToDrain: number } {
  const rate = Math.max(0, Math.min(perHour, perDay / 24));          // sustained sends per hour
  let atRisk = 0, expired = 0, k = 0;
  for (const t of commentTimes) {
    const closes = t.getTime() + windowMs;
    if (closes <= now.getTime()) { expired++; continue; }
    const sendAt = rate > 0 ? now.getTime() + (k / rate) * 3_600_000 : Infinity; k++;
    if (sendAt >= closes) atRisk++;
  }
  return { atRisk, expired, hoursToDrain: rate > 0 ? k / rate : Infinity };
}

export async function privateReplyBacklog(pool: Pool, scope: { tenantId: string; brandId: string }, o: { now?: () => Date; alert?: boolean } = {}): Promise<BacklogRow[]> {
  const now = (o.now ?? (() => new Date()))();
  return withScope(pool, scope, async c => {
    const pols = (await c.query(`SELECT p.account_id, a.platform, p.private_reply_hourly_cap, p.private_reply_daily_cap FROM oge.community_policies p JOIN oge.account_registry a ON a.id=p.account_id
      WHERE p.brand_id=$1 AND p.enabled AND p.private_reply_enabled`, [scope.brandId])).rows;
    const out: BacklogRow[] = [];
    for (const p of pols) {
      const platform = p.platform as Platform; const r = PLATFORM_RULES[platform].privateReply; if (!r.supported) continue;
      // pending DM work: composed private replies not yet sent + planned purchase-intent replies (they become private replies at compose)
      const rows = (await c.query(`SELECT e.id, coalesce(e.event_at, e.received_at) AS t FROM oge.community_decisions d JOIN oge.community_events e ON e.id=d.event_id AND e.brand_id=d.brand_id
        WHERE d.brand_id=$1 AND d.account_id=$2 AND d.state='PLANNED' AND (d.action='private_reply' OR (d.action='reply' AND d.reply_text IS NULL AND 'purchase_intent' = ANY(e.labels)))
        ORDER BY coalesce(e.event_at, e.received_at), d.created_at, d.id`, [scope.brandId, p.account_id])).rows as Array<{ id: string; t: Date }>;
      const ceiling = privateReplyHourlyCeiling(platform, p.private_reply_hourly_cap);
      const pr = projectBacklog(rows.map(x => new Date(x.t)), now, r.windowMs, ceiling, p.private_reply_daily_cap);
      const oldest = rows.find(x => new Date(x.t).getTime() + r.windowMs > now.getTime())?.id ?? null;
      out.push({ accountId: p.account_id, platform, pending: rows.length, hourlyCeiling: ceiling, dailyCap: p.private_reply_daily_cap, hoursToDrain: pr.hoursToDrain, atRisk: pr.atRisk, expired: pr.expired, oldestEventId: oldest });
      if (o.alert && pr.atRisk > 0 && oldest) await c.query(`INSERT INTO oge.community_escalations(tenant_id, brand_id, event_id, category, severity, summary) VALUES ($1,$2,$3,'held_send','high',$4) ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.brandId, oldest, `Private-reply backlog: ${pr.atRisk} of ${rows.length} comments would be answered after the 7-day window at ${ceiling}/h, ${p.private_reply_daily_cap}/day — raise the private-reply caps (operator) or accept the loss`.slice(0, 500)]);
    }
    return out;
  });
}
