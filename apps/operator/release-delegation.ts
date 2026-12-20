/**
 * O9 "approve tomorrow's queue": the owner DELEGATES routine release approval to a named approver principal (apps/principals/delegated-approver.ts).
 * Recorded as a permission scope (operation 'approve_release', A2) — expiring (≤ 30 days, renewable), one-way revocable (0007), creatable only by the
 * operator role (0041) — plus an audit row with who / where / when. dryRun returns the row without writing.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';

export const RELEASE_DELEGATION_OPERATION = 'approve_release';
export interface ReleaseDelegation { principal: string; source: string; decidedAt: string; decidedBy: string; markets: string[]; providers: string[]; validDays: number; ratePerDay?: number }

export function validateReleaseDelegation(d: ReleaseDelegation): string[] {
  const e: string[] = [];
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(d.principal)) e.push('principal'); if (d.source.trim().length < 5) e.push('source');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.decidedAt)) e.push('decidedAt'); if (d.decidedBy.trim().length < 2) e.push('decidedBy');
  if (!d.markets.length || d.markets.some(m => !/^[A-Z]{2}$/.test(m))) e.push('markets'); if (!d.providers.length) e.push('providers');
  if (!Number.isInteger(d.validDays) || d.validDays < 1 || d.validDays > 30) e.push('validDays(1..30)');
  if (d.ratePerDay !== undefined && (!Number.isInteger(d.ratePerDay) || d.ratePerDay < 1 || d.ratePerDay > 100)) e.push('ratePerDay');
  return e;
}

export async function grantReleaseDelegation(op: Pool, scope: { tenantId: string; brandId: string }, d: ReleaseDelegation, o: { dryRun: boolean; now?: Date }) {
  const bad = validateReleaseDelegation(d); if (bad.length) throw new Error(`invalid delegation: ${bad.join(',')}`);
  const now = o.now ?? new Date(); const expires = new Date(now.getTime() + d.validDays * 86_400_000);
  const approvedBy = `owner:${d.decidedBy} (${d.source}, ${d.decidedAt})`.slice(0, 200);
  const row = { principal: d.principal, operation: RELEASE_DELEGATION_OPERATION, autonomy_class: 'A2', allowed_providers: d.providers, markets: d.markets, rate_limit_per_day: d.ratePerDay ?? null, approved_by: approvedBy, expires_at: expires.toISOString() };
  if (o.dryRun) return { written: false, row, scopeId: null as string | null };
  const scopeId = await withScope(op, { tenantId: scope.tenantId }, async c => {   // operator_session() is a TENANT session
    const id = (await c.query(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, account_id, principal, operation, autonomy_class, allowed_providers, rate_limit_per_day, markets, permission_epoch, policy_version, approved_by, expires_at)
      VALUES ($1,$2,NULL,$3,$4,'A2',$5,$6,$7,1,1,$8,$9) RETURNING id`, [scope.tenantId, scope.brandId, d.principal, RELEASE_DELEGATION_OPERATION, d.providers, d.ratePerDay ?? null, d.markets, approvedBy, expires])).rows[0].id as string;
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'operator:release-delegation','release.owner_delegation','permission_scope',$3,$4::jsonb)`, [scope.tenantId, scope.brandId, id, JSON.stringify({ ...d, expiresAt: expires.toISOString() })]);
    return id;
  });
  return { written: true, row, scopeId };
}
