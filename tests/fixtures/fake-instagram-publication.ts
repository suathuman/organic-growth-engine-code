/**
 * Shared test builder (name kept inside the owned `fake-*` fixture namespace): builds a fully valid, READY publication
 * (manifest + signed approval + evidence + capability + account + bytes in a temp CAS) for ANY platform/provider, so adapter tests can run through
 * the REAL dispatch()/reconcile(). Condensed from tests/integration/publishing.test.ts `build()` (which is not exported) with no fault injection.
 */
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { freshBrand, operatorPool, asOperator, asApprover, asReviewer } from '../helpers/db.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';
import { put } from '../../infrastructure/storage/cas.js';
import { canonicalize, sha256, type Manifest } from '../../engines/publishing-engine/manifest.js';
import { sign } from '../../guardian/permissions/approval.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import { claim, enqueue } from '../../engines/orchestrator/tasks.js';
import { APPROVER, REVIEWER, registerSigner, factEvidence } from '../helpers/signers.js';
import { proveGeneration } from '../helpers/chain.js';

export const SIGNING_KEY = crypto.randomBytes(32);
export interface Built { tenantId: string; brandId: string; manifestId: string; approvalId: string; publicationId: string; manifest: Manifest; campaignId: string }
export interface BuildOpts { platform: Manifest['platform']; provider: string; subject: string; subjectLabel?: string; caption?: string; visibility?: Manifest['visibility']; synthetic?: boolean; paid?: boolean; bytes?: Buffer;
  /** Evidence ids stored on the capability row (G4: TikTok Business eligibility). Called after the account exists. */
  capEvidence?: (c: Client, ctx: { tenantId: string; brandId: string; accountId: string }) => Promise<string[]> }

export async function buildPublication(pool: Pool, casRoot: string, o: BuildOpts): Promise<Built> {
  const now = new Date(); const hour = 3600_000;
  const s = await freshBrand(pool, 'adp'); const bytes = o.bytes ?? crypto.randomBytes(256); const stored = put(s.tenantId, s.brandId, bytes, casRoot);
  await registerSigner(pool, s.tenantId, 'independent-reviewer');
  await registerSigner(pool, s.tenantId, 'policy-service', APPROVER.publicKey, 'release_approval');
  await withScope(pool, { tenantId: s.tenantId }, async t => {
    await t.query(`UPDATE oge.brands SET status='ACTIVE', is_reference=false WHERE id=$1`, [s.brandId]);
  });
  await asOperator({ tenantId: s.tenantId }, t => t.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,1,$2,'{}',true)`, [s.tenantId, sha256('policy-1')]));
  const caption = o.caption ?? `Adapter test caption ${randomUUID()}`;
  const synthetic = o.synthetic ?? true, paid = o.paid ?? false;
  // 0038: QA/rights evidence is written by the reviewer role (subject_ref is the sha, no FK: it can precede the brand transaction)
  const evid = (kind: string) => { const validUntil = new Date(now.getTime() + 24 * hour);
    const att = attest({ tenantId: s.tenantId, brandId: s.brandId, kind, subjectRef: stored.sha256, verdict: 'PASS', validUntil: validUntil.toISOString(), verifiedBy: 'independent-reviewer' }, REVIEWER.privateKey);
    return asReviewer(s, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_from, valid_until, attestation) VALUES ($1,$2,$3,'asset',$4,'test','independent-reviewer','PASS',$5,$6,$7) RETURNING id`,
      [s.tenantId, s.brandId, kind, stored.sha256, new Date(now.getTime() - 2 * hour), validUntil, att]).then(r => r.rows[0] as { id: string })); };
  const qaInd = await evid('quality_independent'), qaTech = await evid('quality_technical'), rights = await evid('rights');
  const built = await withScope(pool, s, async c => {
    const q = (sql: string, p: unknown[]) => c.query(sql, p).then(r => r.rows[0]);
    await c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,'US','en-US','USD',true,'VALIDATED')`, [s.tenantId, s.brandId]);
    const own = { id: await factEvidence(c, { tenantId: s.tenantId, brandId: s.brandId, kind: 'owner', subjectRef: o.subject, validUntil: new Date(now.getTime() + 24 * hour) }) };
    const acct = await q(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, token_ref, challenge_open, ownership_verified_at, ownership_evidence_id, created_at) VALUES ($1,$2,$3,$4,'ACTIVE','keychain:oge/test',false,$5,$6, now() - interval '120 days') RETURNING id`, [s.tenantId, s.brandId, o.platform, o.subject, now, own.id]);
    const capEv = o.capEvidence ? await o.capEvidence(c, { tenantId: s.tenantId, brandId: s.brandId, accountId: acct.id }) : [];
    const cap = await q(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, allowed_automation, own_brand_label_supported, ai_label_supported, markets, paid, policy_version, valid_until, paid_partnership_label_supported, evidence_ids)
      VALUES ($1,$2,$3,$4,$5,'publish_short_video','v-test','LIVE_VERIFIED','true','true','true','{US}',false,1,$6,'true',$7::uuid[]) RETURNING id, revision`, [s.tenantId, s.brandId, acct.id, o.provider, o.platform, new Date(now.getTime() + 24 * hour), capEv]);
    const prod = await q(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state) VALUES ($1,$2,'JACKET-01','Jacket','apparel',3,5900,'USD','IN_STOCK','READY') RETURNING id`, [s.tenantId, s.brandId]);
    await c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,$4,'video/mp4',$5,'ai_generated',true)`, [s.tenantId, s.brandId, stored.sha256, stored.byteSize, stored.storageKey]);
    const m: Manifest = { schema: 'oge.publication.v1', logicalEffectKey: sha256(`pub-${randomUUID()}`), tenantId: s.tenantId, brandId: s.brandId, marketId: 'US', platform: o.platform, provider: o.provider, operation: 'publish_short_video',
      capabilityId: cap.id, capabilityRevision: cap.revision, accountId: acct.id, accountExternalId: o.subject, assetSha256: stored.sha256, caption, captionSha256: sha256(caption), productId: prod.id, productRevision: 3,
      qaEvidenceIds: [qaInd.id, qaTech.id], rightsEvidenceIds: [rights.id], disclosures: { own_brand: true, paid_partnership: paid, synthetic }, visibility: o.visibility ?? 'public',
      dueAtUtc: new Date(now.getTime() - 60_000).toISOString(), timezone: 'America/New_York', permissionEpoch: 1, policyVersion: 1, revision: 1 };
    const { canonical, digest } = canonicalize(m);
    const man = await q(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`, [s.tenantId, s.brandId, m.logicalEffectKey, canonical, digest]);
    const scope = await q(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, account_id, principal, operation, autonomy_class, allowed_providers, markets, permission_epoch, policy_version, approved_by, expires_at) VALUES ($1,$2,$3,'oge-runtime','publish_short_video','A2',$4,$5,1,1,'user',$6) RETURNING id`,
      [s.tenantId, s.brandId, acct.id, [o.provider], ['US'], new Date(now.getTime() + 24 * hour)]);
    const expiresAt = new Date(now.getTime() + 12 * hour);
    const sig = sign({ manifestDigest: digest, tenantId: s.tenantId, brandId: s.brandId, accountId: acct.id, provider: o.provider, platform: o.platform, operation: 'publish_short_video', scopeId: scope.id, permissionEpoch: 1, policyVersion: 1, expiresAt: expiresAt.toISOString() }, APPROVER.privateKey, now);
    const brief = await q(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, status, created_by)
      VALUES ($1,$2,$3,'Close-up reveal of the jacket texture in the first second lifts 3s hold rate for this audience','[{"kind":"corpus_record","ref":"ai-moda#779"}]','US streetwear buyers 18-30','hero product','{US}','texture macro in first second','single reveal, no cuts','product page visit',$4,'draft','test') RETURNING id`, [s.tenantId, s.brandId, prod.id, ['instagram', 'facebook', 'tiktok', 'youtube']]);
    const pub = await q(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, creative_brief_id) VALUES ($1,$2,$3,'RELEASED',$4) RETURNING id`, [s.tenantId, s.brandId, man.id, brief.id]);
    return { ...s, manifestId: man.id, approvalId: '', publicationId: pub.id, manifest: m, campaignId: randomUUID(), briefId: brief.id as string, ap: { digest, scopeId: scope.id as string, sig, expiresAt } };
  });
  // 0038: the signed release approval is written by the approver role once the manifest committed
  built.approvalId = (await asApprover(s, c => c.query(`INSERT INTO oge.approvals(tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at) VALUES ($1,$2,$3,$4,$5,1,1,$6,'policy-service',$7) RETURNING id`,
    [s.tenantId, s.brandId, built.manifestId, built.ap.digest, built.ap.scopeId, built.ap.sig, built.ap.expiresAt]))).rows[0].id as string;
  // Brief approval is a HUMAN operator decision on the oge_operator role (0025) — after the brand transaction committed.
  const op = operatorPool(1); try { await humanApproveBrief(op, { tenantId: s.tenantId }, built.briefId, 'operator'); } finally { await op.end(); }
  // H4 / 0037: the published bytes are the output of a Guardian-completed generation job for this (now approved) brief
  await proveGeneration(pool, s, built.manifest.assetSha256, (await withScope(pool, s, c => c.query(`SELECT byte_size FROM oge.media_assets WHERE sha256=$1`, [built.manifest.assetSha256]))).rows[0].byte_size, built.briefId);
  const { briefId: _b, ap: _a, ...out } = built; return out;
}
export async function leaseFor(pool: Pool, b: Built) {
  await enqueue(pool, b, { kind: 'publish', operation: 'publish_short_video', logicalId: b.manifest.logicalEffectKey, revision: 1, payload: { publicationId: b.publicationId }, autonomyClass: 'A2' });
  return (await claim(pool, b, 'publisher'))!;
}
