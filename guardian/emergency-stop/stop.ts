/** Emergency STOP at task / campaign / account / brand / tenant / global level (spec §4.1). Audited. */
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';

export type StopLevel = 'global' | 'tenant' | 'brand' | 'account' | 'campaign' | 'task';

export async function requestStop(pool: Pool, scope: Scope, level: StopLevel, targetId: string | null, reason: string, by: string): Promise<string> {
  return withScope(pool, scope, c => requestStopIn(c, scope, level, targetId, reason, by));
}
/** requestStop inside a caller-owned transaction (review #13). */
export async function requestStopIn(c: Client, scope: Scope, level: StopLevel, targetId: string | null, reason: string, by: string): Promise<string> {
  if (!reason.trim()) throw new Error('stop reason required');
  {
    let id: string;
    if (level === 'global') id = (await c.query('SELECT oge.global_stop($1,$2) AS id', [reason, by])).rows[0].id;
    else {
      if (level !== 'tenant' && !targetId) throw new Error('targetId required');
      // Review #8: target must exist and be visible in this (possibly brand-narrowed) scope. RLS makes foreign rows invisible.
      const table = { brand: 'brands', account: 'account_registry', task: 'jobs' } as const;
      if (level === 'brand' || level === 'account' || level === 'task') {
        const ok = await c.query(`SELECT 1 FROM oge.${table[level]} WHERE id=$1`, [targetId]);
        if (!ok.rowCount) throw new Error('stop target not found in scope');
      } else if (level === 'campaign' && scope.brandId) {
        const ok = await c.query(`SELECT 1 FROM oge.jobs WHERE campaign_id=$1 LIMIT 1`, [targetId]);
        if (!ok.rowCount) throw new Error('stop target not found in scope');
      }
      id = (await c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [scope.tenantId, level, level === 'tenant' ? null : targetId, reason, by])).rows[0].id;
    }
    // Stopping an account also bumps its permission epoch so already-signed approvals become invalid.
    if (level === 'account') await c.query('UPDATE oge.account_registry SET permission_epoch = permission_epoch + 1 WHERE id=$1', [targetId]);
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'stop.request','stop',$4,$5)`,
      [scope.tenantId, scope.brandId ?? null, by, id, JSON.stringify({ level, targetId, reason })]);
    return id;
  }
}

export interface StopTargets { tenantId: string; brandId?: string | null; accountId?: string | null; campaignId?: string | null; jobId?: string | null }
export async function activeStops(c: Client, t: StopTargets): Promise<{ id: string; level: StopLevel }[]> {
  return (await c.query(
    `SELECT id, level FROM oge.stops WHERE active AND (level='global' OR (level='tenant' AND tenant_id=$1)
       OR (level='brand' AND target_id=$2) OR (level='account' AND target_id=$3) OR (level='campaign' AND target_id=$4) OR (level='task' AND target_id=$5))`,
    [t.tenantId, t.brandId ?? null, t.accountId ?? null, t.campaignId ?? null, t.jobId ?? null])).rows;
}
