/**
 * Records a brand's OWNER OVERRIDES document (engines/planning/owner-overrides.ts) as an append-only audit row `brand.owner_overrides`
 * (history kept; the latest row wins). A human/operator act: the document names who decided, where (source) and when; nothing is inferred.
 * dryRun (the default of scripts/owner-overrides.ts) validates and returns what WOULD be written without writing anything.
 * Idempotent: an identical document to the latest row is not written again.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { OwnerOverridesSchema, type OwnerOverrides } from '../../engines/planning/owner-overrides.js';

export interface RecordResult { brandId: string; written: boolean; dryRun: boolean; reason: string; document: OwnerOverrides }
export async function recordOwnerOverrides(pool: Pool, tenantId: string, raw: unknown, o: { dryRun: boolean; actor: string }): Promise<RecordResult> {
  const doc = OwnerOverridesSchema.parse(raw);
  const brand = (await withScope(pool, { tenantId }, c => c.query(`SELECT id FROM oge.brands WHERE slug=$1`, [doc.brandSlug]))).rows[0];
  if (!brand) throw new Error(`brand ${doc.brandSlug} not found in this tenant`);
  const brandId = brand.id as string; const S = { tenantId, brandId };
  return withScope(pool, S, async c => {
    const last = (await c.query(`SELECT detail FROM oge.audit_events WHERE action='brand.owner_overrides' ORDER BY at DESC, id DESC LIMIT 1`)).rows[0]?.detail;
    if (last && JSON.stringify(OwnerOverridesSchema.safeParse(last).data ?? null) === JSON.stringify(doc)) return { brandId, written: false, dryRun: o.dryRun, reason: 'identical_to_latest', document: doc };
    if (o.dryRun) return { brandId, written: false, dryRun: true, reason: 'dry_run', document: doc };
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2::uuid,$3,'brand.owner_overrides','brand',$2::text,$4::jsonb)`, [tenantId, brandId, o.actor, JSON.stringify(doc)]);
    return { brandId, written: true, dryRun: false, reason: 'recorded', document: doc };
  });
}
