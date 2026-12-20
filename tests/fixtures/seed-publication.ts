/** Test-only: inserts a manifest + publication row (no preflight/dispatch) so tests can start from a given publication state. */
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { canonicalize, sha256, type Manifest } from '../../engines/publishing-engine/manifest.js';

export interface SeedPub { scope: { tenantId: string; brandId: string }; account: { id: string; platform: string; subject: string }; productId: string; remoteId: string | null; state: string;
  provider?: string; market?: string; synthetic?: boolean; visibility?: Manifest['visibility']; createdAt?: Date; caption?: string; briefId?: string | null; assetSha?: string }
export async function seedPublication(pool: Pool, o: SeedPub): Promise<{ publicationId: string; manifestId: string; manifest: Manifest }> {
  const m: Manifest = { schema: 'oge.publication.v1', logicalEffectKey: sha256(`seed-${randomUUID()}`), tenantId: o.scope.tenantId, brandId: o.scope.brandId, marketId: o.market ?? 'US',
    platform: o.account.platform as Manifest['platform'], provider: o.provider ?? ({ instagram: 'meta', facebook: 'meta', youtube: 'google', tiktok: 'tiktok_business' } as Record<string, string>)[o.account.platform] ?? 'meta', operation: 'publish_short_video',
    capabilityId: randomUUID(), capabilityRevision: 1, accountId: o.account.id, accountExternalId: o.account.subject, assetSha256: o.assetSha ?? sha256(`asset-${randomUUID()}`),
    caption: o.caption ?? 'seeded caption', captionSha256: sha256(o.caption ?? 'seeded caption'), productId: o.productId, productRevision: 1, qaEvidenceIds: [randomUUID()], rightsEvidenceIds: [randomUUID()],
    disclosures: { own_brand: true, paid_partnership: false, synthetic: o.synthetic ?? true }, visibility: o.visibility ?? 'public', dueAtUtc: new Date(Date.now() - 60_000).toISOString(), timezone: 'America/New_York', permissionEpoch: 1, policyVersion: 1, revision: 1 };
  const { canonical, digest } = canonicalize(m);
  return withScope(pool, o.scope, async c => {
    const manifestId = (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`, [o.scope.tenantId, o.scope.brandId, m.logicalEffectKey, canonical, digest])).rows[0].id as string;
    const publicationId = (await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, remote_id, created_at, creative_brief_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [o.scope.tenantId, o.scope.brandId, manifestId, o.state, o.remoteId, o.createdAt ?? new Date(), o.briefId ?? null])).rows[0].id as string;
    return { publicationId, manifestId, manifest: m };
  });
}
