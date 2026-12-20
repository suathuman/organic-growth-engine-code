/**
 * Combined publish gate + delivery on real PostgreSQL with real bytes in a temp CAS (spec §12, §18.2).
 * Oracle: READY iff no fault was injected (independent of the gate's implementation). Mock adapter = contract test only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto, { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, operatorPool, asOperator, asApprover, asReviewer } from '../helpers/db.js';
import { put } from '../../infrastructure/storage/cas.js';
import { canonicalize, sha256, validateManifest, type Manifest } from '../../engines/publishing-engine/manifest.js';
import { preflight } from '../../engines/publishing-engine/preflight.js';
import { dispatch, reconcile, reopenAfterProvenAbsence, ABSENCE_SETTLE_MS, type PublishAdapter, type Readback } from '../../engines/publishing-engine/delivery.js';
import { sign } from '../../guardian/permissions/approval.js';
import { claim, enqueue, recoverExpiredLeases, requestCancel } from '../../engines/orchestrator/tasks.js';
import { createAccount, reserve, newIdempotencyKey } from '../../guardian/budgets/ledger.js';
import { attest } from '../../guardian/permissions/evidence-attest.js';
import { APPROVER, REVIEWER, registerSigner, registerGuardian, factEvidence } from '../helpers/signers.js';
import { guardianPool } from '../helpers/db.js';
import { crosspostSubject } from '../../guardian/signer/subjects.js';
import { signBriefDecision } from '../../guardian/signer/decision.js';
import { escalateUnclearPublication } from '../../apps/worker/diagnosis.js';
import { proveGeneration } from '../helpers/chain.js';
import { resolveUnclearPublication } from '../../engines/publishing-engine/unclear.js';
import { resolveQuarantinedPublication } from '../../engines/publishing-engine/quarantine.js';
import { openTasks } from '../../apps/operator/console.js';
import { UNCLEAR_HOLD_MS } from '../../engines/publishing-engine/preflight.js';
import { loadWall } from '../../engines/command-wall/wall.js';
import { GUARDIAN, GUARDIAN_PRINCIPAL, guardianService } from '../helpers/signers.js';
import { humanApproveBrief } from '../../guardian/policies/brief-autonomy.js';

const KEY = crypto.randomBytes(32); // test-only signing key (production key lives in Keychain)
const op = operatorPool(2);   // the human operator's DB role (0025)
let pool: Pool; let casRoot: string;
beforeAll(() => { pool = appPool(8); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-cas-')); });
afterAll(async () => { await pool.end(); await op.end(); });

const FAULTS = [
  'brand_paused', 'reference_brand', 'brand_stop', 'account_stop', 'account_wrong_subject', 'account_challenge', 'epoch_bumped_after_approval',
  'capability_wrong_provider', 'capability_expired', 'capability_not_live', 'automation_unknown', 'ai_label_unknown', 'own_brand_label_unknown',
  'market_not_validated', 'bytes_tampered', 'asset_unregistered', 'synthetic_undisclosed', 'qa_independent_missing', 'qa_technical_expired',
  'qa_wrong_bytes', 'rights_fail', 'stock_out', 'fulfillment_hold', 'product_revision_changed', 'approval_tampered', 'approval_other_manifest',
  'scope_revoked', 'scope_wrong_market', 'scope_provider_not_allowed', 'policy_changed', 'not_due', 'stale_plan', 'prior_effect',
  'publication_canceled', 'capability_superseded', 'tenant_wide_rights_evidence', 'campaign_stop',
  'paid_partnership_label_unknown', 'caption_unverified_claim', 'paid_no_reservation', 'ownership_unverified', 'brief_missing', 'qa_self_asserted',
] as const;
/** Independent expectation: the specific code each fault must produce (review: assert the reason, not just "not READY"). */
const EXPECT: Record<string, string> = {
  brand_paused: 'brand_not_active', reference_brand: 'reference_brand_not_publishable', brand_stop: 'stopped:brand', account_stop: 'stopped:account',
  account_wrong_subject: 'account_subject_mismatch', account_challenge: 'account_challenge_open', epoch_bumped_after_approval: 'permission_epoch_changed',
  capability_wrong_provider: 'capability_binding_mismatch', capability_expired: 'capability_expired', capability_not_live: 'capability_not_live:DOC_VERIFIED',
  automation_unknown: 'automation_unknown', ai_label_unknown: 'ai_label_unverified', own_brand_label_unknown: 'own_brand_label_unverified',
  market_not_validated: 'brand_market_not_validated', bytes_tampered: 'asset_bytes_missing_or_tampered', asset_unregistered: 'asset_not_registered',
  synthetic_undisclosed: 'synthetic_media_undisclosed', qa_independent_missing: 'no_valid_independent_qa', qa_technical_expired: 'no_valid_technical_qa',
  qa_wrong_bytes: 'no_valid_independent_qa', rights_fail: 'rights_evidence_invalid', stock_out: 'stock:OUT_OF_STOCK', fulfillment_hold: 'fulfillment:HOLD_FULFILLMENT',
  product_revision_changed: 'product_revision_changed', approval_tampered: 'approval_signature_mismatch', approval_other_manifest: 'approval_signature_mismatch',
  scope_revoked: 'scope_revoked', scope_wrong_market: 'scope_market_not_allowed', scope_provider_not_allowed: 'scope_provider_not_allowed',
  policy_changed: 'policy_not_current', not_due: 'not_due', stale_plan: 'stale_plan', prior_effect: 'prior_effect:UNKNOWN_REMOTE',
  publication_canceled: 'publication_state:CANCELED_CONFIRMED', capability_superseded: 'capability_revision_superseded',
  tenant_wide_rights_evidence: 'rights_evidence_invalid', campaign_stop: 'stopped:campaign',
  paid_partnership_label_unknown: 'paid_partnership_label_unverified', caption_unverified_claim: 'caption_unverified_claim',
  paid_no_reservation: 'paid_route_without_budget_reservation', ownership_unverified: 'account_ownership_unverified', brief_missing: 'creative_brief_status:draft', qa_self_asserted: 'no_valid_independent_qa',
};
type Fault = (typeof FAULTS)[number];
/** Non-fault fixture variants (not part of the random fault composition). */
type Variant = 'owned_footage' | 'generation_unproven' | 'edited_no_lineage' | 'edited_proven';

interface Built { tenantId: string; brandId: string; manifestId: string; approvalId: string; publicationId: string; manifest: Manifest; campaignId: string }

async function build(faults: Set<Fault | Variant>, over: Partial<Manifest> = {}, now = new Date()): Promise<Built> {
  const s = await freshBrand(pool, 'pub');
  const f = (x: Fault | Variant) => faults.has(x);
  const bytes = crypto.randomBytes(256);
  const stored = put(s.tenantId, s.brandId, bytes, casRoot);
  const hour = 3600_000;
  await registerSigner(pool, s.tenantId, 'independent-reviewer');   // operator registers the reviewer's public key
  await registerSigner(pool, s.tenantId, 'policy-service', APPROVER.publicKey, 'release_approval');
  // Brand activation / reference flag and the policy version are TENANT decisions (0007, audit H4) → tenant session.
  await withScope(pool, { tenantId: s.tenantId }, async t => {
    await t.query(`UPDATE oge.brands SET status=$2, is_reference=$3 WHERE id=$1`, [s.brandId, f('brand_paused') ? 'PAUSED' : 'ACTIVE', f('reference_brand')]);
  });
  await asOperator({ tenantId: s.tenantId }, t => t.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,1,$2,'{}',true)`, [s.tenantId, sha256('policy-1')]));   // policy versions: operator (0035)
  const b0 = await withScope(pool, s, async c => {
    const q = (sql: string, p: unknown[]) => c.query(sql, p).then(r => r.rows[0]);
    await c.query(`INSERT INTO oge.brand_markets(tenant_id, brand_id, market_id, content_locale, display_currency, ships_to, status) VALUES ($1,$2,'US','en-US','USD',true,$3)`,
      [s.tenantId, s.brandId, f('market_not_validated') ? 'PLANNED' : 'VALIDATED']);
    const own = { id: await factEvidence(c, { tenantId: s.tenantId, brandId: s.brandId, kind: 'owner', subjectRef: 'ig-17841400000000', validUntil: new Date(now.getTime() + 24 * hour) }) };
    const acct = await q(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, token_ref, challenge_open, ownership_verified_at, ownership_evidence_id, created_at)
      VALUES ($1,$2,'instagram','ig-17841400000000',$3,'keychain:oge/meta/test',$4,$5,$6, now() - interval '120 days') RETURNING id`,
      [s.tenantId, s.brandId, f('ownership_unverified') ? 'RECONNECT' : 'ACTIVE', f('account_challenge'), f('ownership_unverified') ? null : now, f('ownership_unverified') ? null : own.id]);
    const cap = await q(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, allowed_automation,
      own_brand_label_supported, ai_label_supported, markets, paid, policy_version, valid_until, paid_partnership_label_supported)
      VALUES ($1,$2,$3,$4,'instagram','publish_short_video','v-test',$5,$6,$7,$8,'{US}',$10,1,$9,$11) RETURNING id, revision`,
      [s.tenantId, s.brandId, acct.id, f('capability_wrong_provider') ? 'buffer' : 'meta', f('capability_not_live') ? 'DOC_VERIFIED' : 'LIVE_VERIFIED',
       f('automation_unknown') ? 'unknown' : 'true', f('own_brand_label_unknown') ? 'unknown' : 'true', f('ai_label_unknown') ? 'unknown' : 'true',
       new Date(now.getTime() + (f('capability_expired') ? -hour : 24 * hour)), f('paid_no_reservation'), f('paid_partnership_label_unknown') ? 'unknown' : 'true']);
    const prod = await q(`INSERT INTO oge.products(tenant_id, brand_id, sku, title, category, revision, price_minor, currency, stock_state, fulfillment_state)
      VALUES ($1,$2,'JACKET-01','Jacket','apparel',3,5900,'USD',$3,$4) RETURNING id`, [s.tenantId, s.brandId, f('stock_out') ? 'OUT_OF_STOCK' : 'IN_STOCK', f('fulfillment_hold') ? 'HOLD_FULFILLMENT' : 'READY']);
    // provenance is immutable once registered (0025): owned footage must be registered as such from the start
    if (!f('asset_unregistered')) await c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,$4,'video/mp4',$5,$6,$7)`,
      [s.tenantId, s.brandId, stored.sha256, stored.byteSize, stored.storageKey, f('owned_footage') ? 'owned_footage' : f('edited_no_lineage') || f('edited_proven') ? 'edited' : 'ai_generated', !f('owned_footage')]);
    // H2: QA/rights evidence is attested by the (test) Guardian evidence key; the 'qa_self_asserted' fault omits the attestation.
    const evid = (kind: string, ok: boolean, subject = stored.sha256, expired = false) => {
      const validUntil = new Date(now.getTime() + (expired ? -hour : 24 * hour)); const verdict = ok ? 'PASS' : 'FAIL';
      const att = f('qa_self_asserted') && kind === 'quality_independent' ? null : attest({ tenantId: s.tenantId, brandId: s.brandId, kind, subjectRef: subject, verdict, validUntil: validUntil.toISOString(), verifiedBy: 'independent-reviewer' }, REVIEWER.privateKey);
      return asReviewer(s, t => t.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_from, valid_until, attestation)
      VALUES ($1,$2,$3,'asset',$4,'test','independent-reviewer',$5,$6,$7,$8) RETURNING id`, [s.tenantId, s.brandId, kind, subject, verdict, new Date(now.getTime() - 2 * hour), validUntil, att]).then(r => r.rows[0])); };   // 0038: reviewer role
    const qaInd = await evid(f('qa_independent_missing') ? 'quality_technical' : 'quality_independent', true, f('qa_wrong_bytes') ? 'f'.repeat(64) : stored.sha256);
    const qaTech = await evid('quality_technical', true, stored.sha256, f('qa_technical_expired'));
    const rights = f('tenant_wide_rights_evidence')
      ? await asReviewer({ tenantId: s.tenantId }, t => t.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until) VALUES ($1,NULL,'rights','asset',$2,'test','x','PASS',$3) RETURNING id`, [s.tenantId, stored.sha256, new Date(now.getTime() + 24 * hour)]).then(r => r.rows[0])) // tenant session: brand sessions may not create tenant-wide evidence (0004)
      : await evid('rights', !f('rights_fail'));
    // A registered but UNVERIFIED claim; only the fault caption states it (review #10 caption↔claims).
    await c.query(`INSERT INTO oge.product_claims(tenant_id, brand_id, product_id, product_revision, claim, status) VALUES ($1,$2,$3,3,'Changes colour in water','unknown')`, [s.tenantId, s.brandId, prod.id]);
    const caption = f('caption_unverified_claim') ? 'New drop: it  CHANGES colour in water!' : 'See product details';
    const m: Manifest = {
      schema: 'oge.publication.v1', logicalEffectKey: sha256(`pub-${randomUUID()}`), tenantId: s.tenantId, brandId: s.brandId, marketId: 'US',
      platform: 'instagram', provider: 'meta', operation: 'publish_short_video', capabilityId: cap.id, capabilityRevision: cap.revision,
      accountId: acct.id, accountExternalId: f('account_wrong_subject') ? 'ig-someone-else' : 'ig-17841400000000', assetSha256: stored.sha256,
      caption, captionSha256: sha256(caption), productId: prod.id, productRevision: 3, qaEvidenceIds: [qaInd.id, qaTech.id], rightsEvidenceIds: [rights.id],
      disclosures: { own_brand: true, paid_partnership: f('paid_partnership_label_unknown'), synthetic: !f('synthetic_undisclosed') }, visibility: 'public',
      dueAtUtc: new Date(now.getTime() + (f('not_due') ? hour : f('stale_plan') ? -7 * hour : -60_000)).toISOString(), timezone: 'America/New_York',
      permissionEpoch: 1, policyVersion: 1, revision: 1, ...over,
    };
    const { canonical, digest } = canonicalize(m);
    const man = await q(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`,
      [s.tenantId, s.brandId, m.logicalEffectKey, canonical, digest]);
    const scope = await q(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, account_id, principal, operation, autonomy_class, allowed_providers, markets, permission_epoch, policy_version, approved_by, expires_at, revoked_at)
      VALUES ($1,$2,$3,'oge-runtime','publish_short_video','A2',$4,$5,1,1,'user',$6,$7) RETURNING id`,
      [s.tenantId, s.brandId, acct.id, f('scope_provider_not_allowed') ? ['buffer'] : ['meta'], f('scope_wrong_market') ? ['DE'] : ['US'], new Date(now.getTime() + 24 * hour), f('scope_revoked') ? now : null]);
    const expiresAt = new Date(now.getTime() + 12 * hour);
    const otherDigest = sha256('another manifest');
    let sig = sign({ manifestDigest: f('approval_other_manifest') ? otherDigest : digest, tenantId: s.tenantId, brandId: s.brandId, accountId: acct.id, provider: 'meta', platform: 'instagram',
      operation: 'publish_short_video', scopeId: scope.id, permissionEpoch: 1, policyVersion: 1, expiresAt: expiresAt.toISOString() }, APPROVER.privateKey, now);
    if (f('approval_tampered')) sig = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
    const ap = { digest, scopeId: scope.id as string, sig, expiresAt };   // inserted by the approver role after commit (0038)
    // Extension 004: evidence-backed creative brief (approved) for this product, all four platforms, US.
    const brief = await q(`INSERT INTO oge.creative_briefs(tenant_id, brand_id, product_id, hypothesis, evidence_refs, target_audience, product_relevance, geo_markets, hook_strategy, retention_strategy, conversion_objective, platforms, status, created_by)
      VALUES ($1,$2,$3,'Close-up reveal of the jacket texture in the first second lifts 3s hold rate for this audience','[{"kind":"corpus_record","ref":"ai-moda#779"}]','US streetwear buyers 18-30','hero product','{US}','texture macro in first second','single reveal, no cuts','product page visit',$4,'draft','test') RETURNING id`,
      [s.tenantId, s.brandId, prod.id, ['instagram', 'facebook', 'tiktok', 'youtube']]);
    const pub = await q(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, creative_brief_id) VALUES ($1,$2,$3,'RELEASED',$4) RETURNING id`, [s.tenantId, s.brandId, man.id, brief.id]);
    // post-approval changes
    if (f('epoch_bumped_after_approval')) await c.query(`UPDATE oge.account_registry SET permission_epoch = permission_epoch + 1 WHERE id=$1`, [acct.id]);
    if (f('policy_changed')) await asOperator({ tenantId: s.tenantId }, async t => { await t.query(`UPDATE oge.policy_versions SET active=false WHERE tenant_id=$1`, [s.tenantId]); await t.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,2,$2,'{}',true)`, [s.tenantId, sha256('p2')]); });
    if (f('product_revision_changed')) await c.query(`UPDATE oge.products SET revision=4 WHERE id=$1`, [prod.id]);
    if (f('brand_stop')) await c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'brand',$2,'t','u')`, [s.tenantId, s.brandId]);
    if (f('account_stop')) await c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'account',$2,'t','u')`, [s.tenantId, acct.id]);
    if (f('prior_effect')) await c.query(`INSERT INTO oge.outbox(tenant_id, brand_id, logical_effect_key, provider, operation, payload, payload_sha256, state) VALUES ($1,$2,$3,'meta','publish_short_video','{}',$4,'UNKNOWN_REMOTE')`,
      [s.tenantId, s.brandId, m.logicalEffectKey, sha256('{}')]);
    const campaignId = randomUUID();
    if (f('publication_canceled')) await c.query(`UPDATE oge.publications SET state='CANCELED_CONFIRMED' WHERE id=$1`, [pub.id]);
    if (f('capability_superseded')) await c.query(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, markets, paid, policy_version, valid_until, revision)
      VALUES ($1,$2,$3,'meta','instagram','publish_short_video','v-test-2','BLOCKED','{US}',false,1,$4,2)`, [s.tenantId, s.brandId, acct.id, new Date(now.getTime() + 24 * hour)]);
    if (f('campaign_stop')) await c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'campaign',$2,'t','u')`, [s.tenantId, campaignId]);
    if (f('bytes_tampered')) fs.writeFileSync(path.join(casRoot, stored.storageKey), Buffer.concat([bytes, Buffer.from('x')]));
    return { ...s, manifestId: man.id, approvalId: '', publicationId: pub.id, manifest: m, campaignId, ap };
  });
  const { ap, ...built } = b0;
  built.approvalId = (await asApprover(s, c => c.query(`INSERT INTO oge.approvals(tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at)
      VALUES ($1,$2,$3,$4,$5,1,1,$6,'policy-service',$7) RETURNING id`, [s.tenantId, s.brandId, built.manifestId, ap.digest, ap.scopeId, ap.sig, ap.expiresAt]))).rows[0].id as string;
  // H4 / 0037: the generated bytes are the output of a Guardian-completed generation job (real roles; 'generation_unproven' omits it)
  const isEdit = f('edited_no_lineage') || f('edited_proven');
  if (!f('owned_footage') && !f('asset_unregistered') && !f('generation_unproven') && !isEdit) await proveGeneration(pool, s, stored.sha256, stored.byteSize);
  if (f('edited_proven')) {   // the published bytes are an edit of one Guardian-proven generated clip (lineage written by the app role)
    const src = put(s.tenantId, s.brandId, crypto.randomBytes(128), casRoot);
    await withScope(pool, s, c => c.query(`INSERT INTO oge.media_assets(tenant_id, brand_id, sha256, byte_size, mime, storage_key, origin, synthetic) VALUES ($1,$2,$3,$4,'video/mp4',$5,'ai_generated',true)`, [s.tenantId, s.brandId, src.sha256, src.byteSize, src.storageKey]));
    await proveGeneration(pool, s, src.sha256, src.byteSize);
    await withScope(pool, s, c => c.query(`INSERT INTO oge.asset_lineage(tenant_id, brand_id, derived_sha256, source_sha256) VALUES ($1,$2,$3,$4)`, [s.tenantId, s.brandId, stored.sha256, src.sha256]));
  }
  // Brief approval is an operator (tenant-session) decision (0010) — after the brand transaction committed.
  if (!f('brief_missing')) await humanApproveBrief(op, { tenantId: s.tenantId }, (await withScope(pool, { tenantId: s.tenantId }, t => t.query(`SELECT creative_brief_id FROM oge.publications WHERE id=$1`, [built.publicationId]))).rows[0].creative_brief_id, 'operator');
  return built;
}

const gate = (b: Built, now?: Date) => withScope(pool, b, c => preflight(c, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, casRoot, campaignId: b.campaignId, ...(now && { now }) }));

class MockAdapter implements PublishAdapter {
  readonly provider = 'meta'; calls = 0; posts: { remoteId: string; m: Manifest }[] = [];
  /** ADR-025: when set and nothing was published, readback reports a provider-PROVEN absence with this basis. */
  absenceBasis: string | null = null;
  constructor(public mode: 'ok' | 'reject' | 'lost_after' | 'lost_before' = 'ok', private rb: Partial<Readback> = {}) {}
  async publish(m: Manifest) {
    this.calls++;
    if (this.mode === 'reject') return { kind: 'rejected' as const, code: 'MEDIA_INVALID' };
    if (this.mode === 'lost_before') throw new Error('timeout');
    const remoteId = `ig-media-${this.calls}`; this.posts.push({ remoteId, m });
    if (this.mode === 'lost_after') throw new Error('timeout after send');
    return { kind: 'accepted' as const, remoteId };
  }
  async readback(m: Manifest, remoteId: string | null): Promise<Readback> {
    const p = this.posts.find(x => remoteId ? x.remoteId === remoteId : x.m.logicalEffectKey === m.logicalEffectKey);
    if (!p) return this.absenceBasis ? { found: false, absence: { basis: this.absenceBasis } } : { found: false };
    return { found: true, matchedBy: remoteId ? 'remote_id' : 'idempotency_key', remoteId: p.remoteId, accountExternalId: m.accountExternalId, status: 'published', visibility: 'public', labels: { own_brand: m.disclosures.own_brand, synthetic: m.disclosures.synthetic, paid_partnership: m.disclosures.paid_partnership }, ...this.rb };
  }
}

describe('combined preflight gate', () => {
  it('fully valid publication is READY', async () => {
    const r = await gate(await build(new Set()));
    expect(r.findings).toEqual([]); expect(r.decision).toBe('READY');
  });
  const faultMap: Record<string, { decision: string; codes: string[] }> = {};
  it.each(FAULTS)('single fault %s blocks READY', async fault => {
    const r = await gate(await build(new Set([fault])));
    expect(r.decision).not.toBe('READY');
    expect(r.findings.map(x => x.code)).toContain(EXPECT[fault]);
    faultMap[fault] = { decision: r.decision, codes: r.findings.map(x => x.code) };
    if (Object.keys(faultMap).length === FAULTS.length && process.env.OGE_EVIDENCE_DIR)
      fs.writeFileSync(path.join(process.env.OGE_EVIDENCE_DIR, 'publish-fault-map.json'), JSON.stringify(faultMap, null, 1));
  });
  it('expected severity classes for representative faults', async () => {
    const dec = async (x: Fault) => (await gate(await build(new Set([x])))).decision;
    expect(await dec('capability_not_live')).toBe('ASSISTED');
    expect(await dec('automation_unknown')).toBe('ASSISTED'); // unknown never maps to true
    expect(await dec('ai_label_unknown')).toBe('HOLD');
    expect(await dec('stock_out')).toBe('HOLD');
    expect(await dec('not_due')).toBe('HOLD');
    expect(await dec('bytes_tampered')).toBe('DENIED');
    expect(await dec('epoch_bumped_after_approval')).toBe('DENIED');
    expect(await dec('capability_wrong_provider')).toBe('DENIED');
  });
  it('composition: random fault subsets — READY iff no fault (independent oracle)', async () => {
    await fc.assert(fc.asyncProperty(fc.subarray([...FAULTS], { maxLength: 4 }), async faults => {
      const r = await gate(await build(new Set(faults)));
      expect(r.decision === 'READY').toBe(faults.length === 0);
    }), { seed: 20261127, numRuns: 40 });
  }, 120_000);
});

describe('§18.2 regression register against the new gate', () => {
  it('V5 counterexample: invalid country ZZ is denied', async () => {
    const r = await gate(await build(new Set(), { marketId: 'ZZ' }));
    expect(r.decision).toBe('DENIED'); expect(r.findings.map(x => x.code)).toContain('market_unknown');
  });
  it('V5 counterexample: non-sha256 asset id is rejected at manifest schema', async () => {
    await expect(build(new Set(), { assetSha256: 'not-a-sha256' })).rejects.toThrow(/invalid manifest/);
  });
  it('truthy string "false" as AI label is rejected (exact booleans)', () => {
    const base = { disclosures: { own_brand: true, paid_partnership: false, synthetic: 'false' } };
    expect(validateManifest(base).some(e => e.includes('disclosures'))).toBe(true);
  });
  it('unknown platform / route rejected by schema', () => {
    expect(validateManifest({ platform: 'myspace' }).some(e => e.includes('platform'))).toBe(true);
  });
  it('infinite / over-long approval expiry cannot be signed', () => {
    const claims = { manifestDigest: 'a'.repeat(64), tenantId: 't', brandId: 'b', accountId: 'a', provider: 'meta', platform: 'instagram', operation: 'publish_short_video', scopeId: 's', permissionEpoch: 1, policyVersion: 1 };
    expect(() => sign({ ...claims, expiresAt: 'Infinity' }, APPROVER.privateKey)).toThrow();
    expect(() => sign({ ...claims, expiresAt: new Date(Date.now() + 3600_000).toISOString() }, crypto.createSecretKey(crypto.randomBytes(32)) as never)).toThrow(/Ed25519/);  // a symmetric (verifier-held) key cannot sign
    expect(() => sign({ ...claims, expiresAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString() }, APPROVER.privateKey)).toThrow(/TTL/);
  });
  it('file identifier instead of bytes: bytes that differ from the manifest hash are denied', async () => {
    const r = await gate(await build(new Set(['bytes_tampered'])));
    expect(r.findings.map(x => x.code)).toContain('asset_bytes_missing_or_tampered');
  });
  it('route capability for the wrong provider is denied', async () => {
    const r = await gate(await build(new Set(['capability_wrong_provider'])));
    expect(r.findings.map(x => x.code)).toContain('capability_binding_mismatch');
  });
  it('TikTok private Direct Post client is never allowed', async () => {
    const r = await gate(await build(new Set(), { platform: 'tiktok', provider: 'tiktok' }));
    expect(r.decision).toBe('DENIED');
  });
});

async function leaseFor(b: Built) {
  await enqueue(pool, b, { kind: 'publish', operation: 'publish_short_video', logicalId: b.manifest.logicalEffectKey, revision: 1, payload: { publicationId: b.publicationId }, autonomyClass: 'A2' });
  return (await claim(pool, b, 'publisher'))!;
}

describe('delivery + reconciliation', () => {
  it('happy path: dispatch once → ACK → readback → PUBLIC_VERIFIED; re-dispatch cannot post twice', async () => {
    const b = await build(new Set()); const ad = new MockAdapter('ok');
    const l = await leaseFor(b);
    const d = await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot });
    expect(d).toEqual({ status: 'ACKNOWLEDGED', remoteId: 'ig-media-1' });
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
    // A second job for the same logical effect is gated by the outbox.
    const pf = await gate(b);
    expect(pf.findings.map(x => x.code)).toContain('prior_effect:VERIFIED');
    expect(ad.calls).toBe(1);
  });
  it('lost response after send → UNKNOWN_REMOTE, no retry, readback later resolves it', async () => {
    const b = await build(new Set()); const ad = new MockAdapter('lost_after');
    const l = await leaseFor(b);
    expect((await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot })).status).toBe('UNKNOWN_REMOTE');
    expect(await claim(pool, b, 'other')).toBeNull(); // job not re-claimable
    expect((await gate(b)).decision).toBe('DENIED'); // prior_effect:UNKNOWN_REMOTE
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
    expect(ad.calls).toBe(1);
  });
  it('lost before send and not found remotely → stays unresolved (human/provider reconciliation), never auto re-post', async () => {
    const b = await build(new Set()); const ad = new MockAdapter('lost_before');
    const l = await leaseFor(b);
    expect((await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot })).status).toBe('UNKNOWN_REMOTE');
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('UNRESOLVED');
    expect(ad.calls).toBe(1);
  });
  it('rejection is terminal', async () => {
    const b = await build(new Set()); const ad = new MockAdapter('reject');
    const l = await leaseFor(b);
    expect(await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot })).toEqual({ status: 'REJECTED', code: 'MEDIA_INVALID' });
  });
  it.each([
    ['labels missing on remote', { labels: { own_brand: false, synthetic: true, paid_partnership: false } }],
    ['AI label string instead of boolean', { labels: { own_brand: true, synthetic: 'true' as unknown as boolean, paid_partnership: false } }],
    ['paid-partnership label not reported', { labels: { own_brand: true, synthetic: true } as unknown as Readback['labels'] }],
    ['paid-partnership label wrongly set', { labels: { own_brand: true, synthetic: true, paid_partnership: true } }],
    ['wrong account', { accountExternalId: 'ig-other' }],
    ['private visibility', { visibility: 'private' }],
  ])('readback mismatch (%s) → QUARANTINED, not verified', async (_n, rb) => {
    const b = await build(new Set()); const ad = new MockAdapter('ok', rb);
    const l = await leaseFor(b);
    await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot });
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('QUARANTINED');
  });
  it('review #1: a canceled publication with valid manifest + approval never reaches the adapter', async () => {
    const b = await build(new Set(['publication_canceled'])); const ad = new MockAdapter('ok');
    const l = await leaseFor(b);
    const d = await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot });
    expect(d.status).toBe('NOT_READY'); expect(ad.calls).toBe(0);
  });
  it('review #1: publication id paired with another manifest is denied', async () => {
    const a = await build(new Set()); const b = await build(new Set());
    const r = await withScope(pool, a, c => preflight(c, { publicationId: b.publicationId, manifestId: a.manifestId, approvalId: a.approvalId, signingKey: KEY, casRoot }));
    expect(r.decision).toBe('DENIED');
  });
  it('not-ready preflight never calls the adapter', async () => {
    const b = await build(new Set(['ai_label_unknown'])); const ad = new MockAdapter('ok');
    const l = await leaseFor(b);
    const d = await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot });
    expect(d.status).toBe('NOT_READY'); expect(ad.calls).toBe(0);
  });
});

// ---------------- review #10 / CAS: paid route binding, rate limit, byte handoff ----------------
/** Second publication for the same brand/account/scope (fresh logical effect), validly signed. */
async function sibling(b: Built): Promise<Built> {
  const m: Manifest = { ...b.manifest, logicalEffectKey: sha256(`sib-${randomUUID()}`) };
  const { canonical, digest } = canonicalize(m);
  const { ap0, man } = await withScope(pool, b, async c => {
    const q = (sql: string, p: unknown[]) => c.query(sql, p).then(r => r.rows[0]);
    return { ap0: await q(`SELECT scope_id, expires_at FROM oge.approvals WHERE id=$1`, [b.approvalId]),
      man: await q(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`, [b.tenantId, b.brandId, m.logicalEffectKey, canonical, digest]) };
  });
  const sig = sign({ manifestDigest: digest, tenantId: b.tenantId, brandId: b.brandId, accountId: m.accountId, provider: 'meta', platform: 'instagram', operation: 'publish_short_video',
    scopeId: ap0.scope_id, permissionEpoch: 1, policyVersion: 1, expiresAt: (ap0.expires_at as Date).toISOString() }, APPROVER.privateKey);
  const ap = await asApprover(b, c => c.query(`INSERT INTO oge.approvals(tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at) VALUES ($1,$2,$3,$4,$5,1,1,$6,'policy-service',$7) RETURNING id`,
    [b.tenantId, b.brandId, man.id, digest, ap0.scope_id, sig, ap0.expires_at]).then(r => r.rows[0]));   // 0038: approver role
  return withScope(pool, b, async c => {
    const q = (sql: string, p: unknown[]) => c.query(sql, p).then(r => r.rows[0]);
    const pub = await q(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, creative_brief_id) VALUES ($1,$2,$3,'RELEASED',(SELECT creative_brief_id FROM oge.publications WHERE id=$4)) RETURNING id`, [b.tenantId, b.brandId, man.id, b.publicationId]);
    return { ...b, manifestId: man.id, approvalId: ap.id, publicationId: pub.id, manifest: m };
  });
}
/**
 * Scopes are immutable once created (0007, audit H2): a changed scope is a NEW scope row and needs a NEW signed approval.
 * This helper does exactly that and repoints `b` at the new approval (the old approval keeps pointing at the old scope).
 */
async function setScope(b: Built, over: Record<string, unknown>) {
  const pending = await withScope(pool, b, async c => {
    const ap0 = (await c.query(`SELECT scope_id, expires_at, manifest_digest FROM oge.approvals WHERE id=$1`, [b.approvalId])).rows[0];
    const sc = (await c.query(`SELECT * FROM oge.permission_scopes WHERE id=$1`, [ap0.scope_id])).rows[0];
    const row = { ...sc, ...over }; delete row.id; delete row.created_at;
    const cols = Object.keys(row);
    const ns = (await c.query(`INSERT INTO oge.permission_scopes(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, cols.map(k => row[k]))).rows[0].id;
    const sig = sign({ manifestDigest: ap0.manifest_digest, tenantId: b.tenantId, brandId: b.brandId, accountId: b.manifest.accountId, provider: b.manifest.provider, platform: b.manifest.platform,
      operation: 'publish_short_video', scopeId: ns, permissionEpoch: 1, policyVersion: 1, expiresAt: (ap0.expires_at as Date).toISOString() }, APPROVER.privateKey);
    return [b.tenantId, b.brandId, b.manifestId, ap0.manifest_digest, ns, sig, ap0.expires_at];
  });
  b.approvalId = (await asApprover(b, c => c.query(`INSERT INTO oge.approvals(tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at) VALUES ($1,$2,$3,$4,$5,1,1,$6,'policy-service',$7) RETURNING id`,
    pending))).rows[0].id;   // 0038: approver role, after the new scope committed
}
async function brandReservation(b: Built, amount: number, brand = b.brandId, providerRef = 'meta') {
  const now = new Date(), end = new Date(Date.now() + 86400_000), T = { tenantId: b.tenantId };
  const root = await createAccount(pool, T, { parentId: null, scopeKind: 'overall', scopeRef: `all-${randomUUID()}`, currency: 'USD', limitMinor: 10_000, periodStart: now, periodEnd: end });
  const prov = await createAccount(pool, T, { parentId: root, scopeKind: 'provider', scopeRef: providerRef, currency: 'USD', limitMinor: 8_000, periodStart: now, periodEnd: end });
  const leaf = await createAccount(pool, T, { parentId: prov, scopeKind: 'brand', scopeRef: brand, brandId: brand, currency: 'USD', limitMinor: 5_000, periodStart: now, periodEnd: end });
  return (await reserve(pool, { tenantId: b.tenantId, brandId: brand }, { leafAccountId: leaf, idempotencyKey: newIdempotencyKey(), amountMinor: amount, currency: 'USD' })).reservationId!;
}
const gateR = (b: Built, budgetReservationId: string | null) => withScope(pool, b, c => preflight(c, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, casRoot, campaignId: b.campaignId, budgetReservationId }));
const codes = (r: { findings: { code: string }[] }) => r.findings.map(x => x.code);

describe('review #10: paid route reservation binding', () => {
  it('reservation within scope max + currency → READY; over max / wrong currency / unknown → blocked', async () => {
    const b = await build(new Set(['paid_no_reservation']));
    await setScope(b, { max_amount_minor: 100, currency: 'USD' });
    expect((await gateR(b, await brandReservation(b, 80))).decision).toBe('READY');
    expect(codes(await gateR(b, await brandReservation(b, 150)))).toContain('reservation_exceeds_scope_max');
    expect(codes(await gateR(b, randomUUID()))).toContain('paid_route_without_budget_reservation');
    expect(codes(await gateR(b, await brandReservation(b, 80, b.brandId, 'apify')))).toContain('reservation_provider_mismatch'); // audit M-3
    await setScope(b, { currency: 'EUR' });
    expect(codes(await gateR(b, await brandReservation(b, 80)))).toContain('reservation_currency_mismatch');
  });
  it('another brand’s reservation is invisible (HOLD); one reservation cannot back two effects', async () => {
    const b = await build(new Set(['paid_no_reservation']));
    await setScope(b, { max_amount_minor: 100, currency: 'USD' });
    const other = randomUUID();
    await withScope(pool, { tenantId: b.tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'o','USD','America/New_York')`, [other, b.tenantId, `o-${other.slice(0, 8)}`]));
    expect(codes(await gateR(b, await brandReservation(b, 50, other)))).toContain('paid_route_without_budget_reservation');
    const r = await brandReservation(b, 50);
    const ad = new MockAdapter('ok');
    const d = await dispatch(pool, b, await leaseFor(b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot, budgetReservationId: r });
    expect(d.status).toBe('ACKNOWLEDGED');
    const s2 = await sibling(b);
    expect(codes(await gateR(s2, r))).toContain('reservation_already_bound');
  });
});

describe('review #10: scope rate limit per day', () => {
  it('counts dispatched publications under the scope, including ambiguous ones', async () => {
    const b = await build(new Set()); await setScope(b, { rate_limit_per_day: 1 });
    const s2 = await sibling(b);
    expect((await gate(s2)).decision).toBe('READY');
    const ad = new MockAdapter('lost_after');
    expect((await dispatch(pool, b, await leaseFor(b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot })).status).toBe('UNKNOWN_REMOTE');
    expect(codes(await gate(s2))).toContain('scope_rate_limit_reached'); // UNKNOWN_REMOTE may be live → consumed
    await withScope(pool, b, c => c.query(`UPDATE oge.publications SET dispatched_at = now() - interval '25 hours' WHERE id=$1`, [b.publicationId]));
    expect((await gate(s2)).decision).toBe('READY');
  });
  it('the scope row lock serializes the count: a second gate waits for an uncommitted dispatch, then HOLDs', async () => {
    const b = await build(new Set()); await setScope(b, { rate_limit_per_day: 1 });
    const s2 = await sibling(b);
    const a = await pool.connect();
    try {
      await a.query('BEGIN');
      await a.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.brand_id',$2,true)`, [b.tenantId, b.brandId]);
      expect((await preflight(a, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, casRoot, campaignId: b.campaignId })).decision).toBe('READY');
      await a.query(`UPDATE oge.publications SET state='IN_FLIGHT', dispatched_at=now() WHERE id=$1`, [b.publicationId]);
      let settled = false;
      const second = gate(s2).then(r => { settled = true; return r; });
      await new Promise(r => setTimeout(r, 400));
      expect(settled).toBe(false); // blocked on the scope row lock held by the first dispatch
      await a.query('COMMIT');
      expect(codes(await second)).toContain('scope_rate_limit_reached');
    } finally { a.release(); }
  });
  // Smoke only: this also passed with the scope lock removed (scheduling serialized it), so it is NOT the race proof —
  // the deterministic 'scope row lock serializes the count' test above is.
  it('smoke: parallel dispatches under limit 1 → one reaches the adapter', async () => {
    const b = await build(new Set()); await setScope(b, { rate_limit_per_day: 1 });
    const sibs = [b, await sibling(b), await sibling(b), await sibling(b)];
    const leases: Awaited<ReturnType<typeof leaseFor>>[] = [];
    for (const x of sibs) leases.push(await leaseFor(x));
    const ad = new MockAdapter('ok');
    const out = await Promise.all(sibs.map((x, i) => dispatch(pool, x, leases[i]!, { publicationId: x.publicationId, manifestId: x.manifestId, approvalId: x.approvalId, signingKey: KEY, adapter: ad, casRoot })));
    expect(out.filter(o => o.status === 'ACKNOWLEDGED')).toHaveLength(1);
    expect(ad.calls).toBe(1);
  });
});

describe('CAS TOCTOU: adapter receives the verified bytes', () => {
  it('bytes handed to the adapter hash to the manifest asset', async () => {
    const b = await build(new Set());
    let got: Buffer | null = null;
    const ad = new MockAdapter('ok');
    const orig = ad.publish.bind(ad);
    ad.publish = async (m: Manifest, media?: { sha256: string; bytes: Buffer }) => { got = media!.bytes; return orig(m); };
    await dispatch(pool, b, await leaseFor(b), { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot });
    expect(got).not.toBeNull(); expect(sha256(got!)).toBe(b.manifest.assetSha256);
  });
});

// ---------------- Extension 001: Facebook as a fourth platform through the SAME gate ----------------
/** Same brand, same asset bytes, published to the brand's own Facebook Page (own account, capability, scope, approval). */
async function facebookSibling(b: Built, opts: { assetSha?: string } = {}): Promise<Built & { fbAccountId: string; igAccountId: string }> {
  const now = new Date(), hour = 3600_000, PAGE = `10${String(Date.now()).slice(-12)}`;
  const r0 = await withScope(pool, b, async c => {
    const q = (sql: string, p: unknown[]) => c.query(sql, p).then(r => r.rows[0]);
    const own = { id: await factEvidence(c, { tenantId: b.tenantId, brandId: b.brandId, kind: 'owner', subjectRef: PAGE, validUntil: new Date(now.getTime() + 24 * hour) }) };
    const acct = await q(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, token_ref, ownership_verified_at, ownership_evidence_id, created_at) VALUES ($1,$2,'facebook',$3,'ACTIVE','keychain:oge/meta/page-test',$4,$5, now() - interval '120 days') RETURNING id`, [b.tenantId, b.brandId, PAGE, now, own.id]);
    const cap = await q(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, allowed_automation, own_brand_label_supported, ai_label_supported, paid_partnership_label_supported, markets, paid, policy_version, valid_until)
      VALUES ($1,$2,$3,'meta','facebook','publish_short_video','v-test','LIVE_VERIFIED','true','true','true','true','{US}',false,1,$4) RETURNING id, revision`, [b.tenantId, b.brandId, acct.id, new Date(now.getTime() + 24 * hour)]);
    const m: Manifest = { ...b.manifest, logicalEffectKey: sha256(`fb-${randomUUID()}`), platform: 'facebook', capabilityId: cap.id, capabilityRevision: cap.revision, accountId: acct.id, accountExternalId: PAGE, ...(opts.assetSha && { assetSha256: opts.assetSha }) };
    const { canonical, digest } = canonicalize(m);
    const man = await q(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`, [b.tenantId, b.brandId, m.logicalEffectKey, canonical, digest]);
    const scope = await q(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, account_id, principal, operation, autonomy_class, allowed_providers, markets, permission_epoch, policy_version, approved_by, expires_at) VALUES ($1,$2,$3,'oge-runtime','publish_short_video','A2','{meta}','{US}',1,1,'user',$4) RETURNING id`, [b.tenantId, b.brandId, acct.id, new Date(now.getTime() + 24 * hour)]);
    const expiresAt = new Date(now.getTime() + 12 * hour);
    const sig = sign({ manifestDigest: digest, tenantId: b.tenantId, brandId: b.brandId, accountId: acct.id, provider: 'meta', platform: 'facebook', operation: 'publish_short_video', scopeId: scope.id, permissionEpoch: 1, policyVersion: 1, expiresAt: expiresAt.toISOString() }, APPROVER.privateKey, now);
    const pub = await q(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, creative_brief_id) VALUES ($1,$2,$3,'RELEASED',(SELECT creative_brief_id FROM oge.publications WHERE id=$4)) RETURNING id`, [b.tenantId, b.brandId, man.id, b.publicationId]);
    return { out: { ...b, manifestId: man.id, approvalId: '', publicationId: pub.id, manifest: m, fbAccountId: acct.id as string, igAccountId: b.manifest.accountId }, ap: [b.tenantId, b.brandId, man.id, digest, scope.id, sig, expiresAt] };
  });
  r0.out.approvalId = (await asApprover(b, c => c.query(`INSERT INTO oge.approvals(tenant_id, brand_id, manifest_id, manifest_digest, scope_id, permission_epoch, policy_version, signature, approved_by, expires_at) VALUES ($1,$2,$3,$4,$5,1,1,$6,'policy-service',$7) RETURNING id`, r0.ap))).rows[0].id;   // 0038
  return r0.out;
}
const linkOff = (b: Built, src: string, dst: string) => withScope(pool, b, async c => {
  const ev = await factEvidence(c, { tenantId: b.tenantId, brandId: b.brandId, kind: 'policy', subjectRef: crosspostSubject(src, dst, 'off'), validUntil: new Date(Date.now() + 30 * 86_400_000) });
  await c.query(`INSERT INTO oge.account_links(tenant_id, brand_id, source_account_id, target_account_id, link_kind, state, evidence_id) VALUES ($1,$2,$3,$4,'auto_crosspost','false',$5)`, [b.tenantId, b.brandId, src, dst, ev]);
});

describe('Extension 001: Facebook Page Reels through the same gate', () => {
  it('Facebook manifest is gated exactly like Instagram: unregistered bytes are denied (no special case)', async () => {
    const b = await build(new Set());
    const fb = await facebookSibling(b, { assetSha: 'e'.repeat(64) });
    // different bytes are not registered for the brand → the gate must still check bytes exactly like Instagram
    expect(codes(await gate(fb))).toContain('asset_not_registered');
  });
  it('same bytes on Instagram (RELEASED) + Facebook → HOLD possible_auto_crosspost_duplicate (link unknown)', async () => {
    const b = await build(new Set()); const fb = await facebookSibling(b);
    const r = await gate(fb);
    expect(r.decision).toBe('HOLD'); expect(codes(r)).toEqual(['possible_auto_crosspost_duplicate']);
    expect(codes(await gate(b))).toContain('possible_auto_crosspost_duplicate'); // symmetric: IG after/with FB is held too
  });
  it('link evidenced OFF (IG→FB) clears the hold for both directions that matter; "unknown" never counts as off', async () => {
    const b = await build(new Set()); const fb = await facebookSibling(b);
    await withScope(pool, b, c => c.query(`INSERT INTO oge.account_links(tenant_id, brand_id, source_account_id, target_account_id, link_kind, state) VALUES ($1,$2,$3,$4,'auto_crosspost','unknown')`, [b.tenantId, b.brandId, fb.igAccountId, fb.fbAccountId]));
    expect(codes(await gate(fb))).toContain('possible_auto_crosspost_duplicate');
    // An unrelated evidence row (here: an ownership record) must NOT unlock "off" — only PASS, unexpired policy evidence does.
    await withScope(pool, b, c => c.query(`UPDATE oge.account_links SET state='false', evidence_id=(SELECT id FROM oge.evidence_records WHERE kind='owner' AND brand_id=$1 LIMIT 1) WHERE source_account_id=$2`, [b.brandId, fb.igAccountId]));
    expect(codes(await gate(fb))).toContain('possible_auto_crosspost_duplicate');
    // policy evidence that is attested but about a DIFFERENT link / state must not unlock "off" either (exact subject binding, H3)
    const wrong = await withScope(pool, b, c => factEvidence(c, { tenantId: b.tenantId, brandId: b.brandId, kind: 'policy', subjectRef: crosspostSubject(fb.fbAccountId, fb.igAccountId, 'off') }));
    await withScope(pool, b, c => c.query(`UPDATE oge.account_links SET evidence_id=$2 WHERE source_account_id=$1`, [fb.igAccountId, wrong]));
    expect(codes(await gate(fb))).toContain('possible_auto_crosspost_duplicate');
    const pol = await withScope(pool, b, c => factEvidence(c, { tenantId: b.tenantId, brandId: b.brandId, kind: 'policy', subjectRef: crosspostSubject(fb.igAccountId, fb.fbAccountId, 'off') }));
    await withScope(pool, b, c => c.query(`UPDATE oge.account_links SET evidence_id=$2 WHERE source_account_id=$1`, [fb.igAccountId, pol]));
    // FB → IG link (Facebook can also auto-share into Instagram) still unknown → still held
    expect(codes(await gate(fb))).toContain('possible_auto_crosspost_duplicate');
    await linkOff(b, fb.fbAccountId, fb.igAccountId);
    expect((await gate(fb)).decision).toBe('READY');
    expect((await gate(b)).decision).toBe('READY');
  });
  it('"off" without evidence is refused by the schema', async () => {
    const b = await build(new Set()); const fb = await facebookSibling(b);
    await expect(withScope(pool, b, c => c.query(`INSERT INTO oge.account_links(tenant_id, brand_id, source_account_id, target_account_id, link_kind, state) VALUES ($1,$2,$3,$4,'auto_crosspost','false')`, [b.tenantId, b.brandId, fb.igAccountId, fb.fbAccountId]))).rejects.toThrow(/check constraint/);
  });
  it('a canceled / rejected Instagram publication does not hold the Facebook one', async () => {
    const b = await build(new Set()); const fb = await facebookSibling(b);
    await withScope(pool, b, c => c.query(`UPDATE oge.publications SET state='REJECTED' WHERE id=$1`, [b.publicationId]));
    expect((await gate(fb)).decision).toBe('READY');
  });
  it('Facebook Page without verified ownership is denied', async () => {
    const b = await build(new Set()); const fb = await facebookSibling(b);
    // 0007: the DB itself refuses an ACTIVE account without ownership; a Page that lost it (RECONNECT) is denied by the gate.
    await expect(withScope(pool, b, c => c.query(`UPDATE oge.account_registry SET ownership_verified_at=NULL, ownership_evidence_id=NULL WHERE id=$1`, [fb.fbAccountId]))).rejects.toThrow(/requires verified ownership/);
    await withScope(pool, b, c => c.query(`UPDATE oge.account_registry SET status='RECONNECT', ownership_verified_at=NULL, ownership_evidence_id=NULL WHERE id=$1`, [fb.fbAccountId]));
    expect(codes(await gate(fb))).toEqual(expect.arrayContaining(['account_ownership_unverified', 'account_status:RECONNECT']));
  });
});

// ---------------- T22 (contract): Facebook Reels adapter against a fake Graph (NOT live) ----------------
import { FacebookReelsAdapter } from '../../integrations/meta/facebook-reels.js';
import { FakeGraph, type Faults } from '../fakes/fake-graph.js';
import { classifyGraphError, usagePercent } from '../../integrations/meta/graph.js';

async function fbReady(faults: Faults = {}) {
  const b = await build(new Set());
  await withScope(pool, b, c => c.query(`UPDATE oge.publications SET state='REJECTED' WHERE id=$1`, [b.publicationId])); // no IG twin in play
  const fb = await facebookSibling(b);
  const g = new FakeGraph(fb.manifest.accountExternalId, 'page-token-test', faults);
  const ad = new FacebookReelsAdapter(g, { tokenFor: async () => 'page-token-test' });
  const go = async () => dispatch(pool, fb, await leaseFor(fb), { publicationId: fb.publicationId, manifestId: fb.manifestId, approvalId: fb.approvalId, signingKey: KEY, adapter: ad, casRoot });
  const ob = () => withScope(pool, fb, c => c.query(`SELECT o.state, o.remote_handle, o.remote_id, p.state AS pub FROM oge.outbox o JOIN oge.publications p ON p.id=$2 WHERE o.logical_effect_key=$1`, [fb.manifest.logicalEffectKey, fb.publicationId]).then(r => r.rows[0]));
  return { b, fb, g, ad, go, ob };
}

describe('T22 contract: Facebook Reels START → upload → FINISH → readback', () => {
  it('happy path: CAS bytes uploaded exactly, handle durable before FINISH, AI self-claim sent, PUBLIC verified only via Page listing', async () => {
    const t = await fbReady();
    expect(await t.go()).toMatchObject({ status: 'ACKNOWLEDGED' });
    const v = [...t.g.videos.values()][0]!;
    expect(v.sha).toBe(t.fb.manifest.assetSha256); expect(v.ai).toBe('true'); expect(v.desc).toBe(t.fb.manifest.caption);
    const o = await t.ob(); expect(o.remote_handle).toBe(o.remote_id);
    // synthetic=true but the AI label is request-only (not readable) → human label check, never silently "verified"
    expect(await reconcile(pool, t.fb, { publicationId: t.fb.publicationId, adapter: t.ad })).toBe('QUARANTINED');
  });
  it('non-synthetic reel: readback via status + Page membership → PUBLIC_VERIFIED', async () => {
    const b = await build(new Set(['synthetic_undisclosed', 'owned_footage']));
    // synthetic_undisclosed fault makes the IG gate deny; we only need its rows. FB manifest declares synthetic=false on non-AI bytes (registered as owned footage).
    await withScope(pool, b, c => c.query(`UPDATE oge.publications SET state='REJECTED' WHERE id=$1`, [b.publicationId]));
    const fb = await facebookSibling(b);
    const g = new FakeGraph(fb.manifest.accountExternalId, 'tok', {}); const ad = new FacebookReelsAdapter(g, { tokenFor: async () => 'tok' });
    expect((await dispatch(pool, fb, await leaseFor(fb), { publicationId: fb.publicationId, manifestId: fb.manifestId, approvalId: fb.approvalId, signingKey: KEY, adapter: ad, casRoot })).status).toBe('ACKNOWLEDGED');
    expect(await reconcile(pool, fb, { publicationId: fb.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
    expect([...g.videos.values()][0]!.ai).toBe('false');
  });
  it('reel published but not listed on OUR Page → QUARANTINED (account proof)', async () => {
    const b = await build(new Set(['synthetic_undisclosed', 'owned_footage']));
    await withScope(pool, b, c => c.query(`UPDATE oge.publications SET state='REJECTED' WHERE id=$1`, [b.publicationId]));
    const fb = await facebookSibling(b);
    const g = new FakeGraph(fb.manifest.accountExternalId, 'tok', { hideFromPage: true }); const ad = new FacebookReelsAdapter(g, { tokenFor: async () => 'tok' });
    await dispatch(pool, fb, await leaseFor(fb), { publicationId: fb.publicationId, manifestId: fb.manifestId, approvalId: fb.approvalId, signingKey: KEY, adapter: ad, casRoot });
    expect(await reconcile(pool, fb, { publicationId: fb.publicationId, adapter: ad })).toBe('QUARANTINED');
  });
  it.each([
    ['START network timeout', { start: 'throw' } as Faults, 'start:network', 'RETRYABLE'],
    ['START rate limited (4)', { start: { status: 400, code: 4 } } as Faults, 'start:rate_limit:4', 'RETRYABLE'],
    ['upload socket error', { upload: 'throw' } as Faults, 'upload:network', 'RETRYABLE'],
    ['upload success=false', { upload: 'short' } as Faults, 'upload:no_success', 'RETRYABLE'],
    ['FINISH rate limited (80001 BUC)', { finish: { status: 400, code: 80001 } } as Faults, 'finish:rate_limit:80001', 'RETRYABLE'],
    ['token expired (190/463)', { tokenInvalid: true } as Faults, 'start:auth:190', 'FAILED_TERMINAL'],
    ['FINISH permission revoked (200)', { finish: { status: 403, code: 200 } } as Faults, 'finish:permission:200', 'FAILED_TERMINAL'],
  ])('pre-effect / definitive refusal (%s) → NOT_SENT, nothing published, effect released for a later attempt', async (_n, faults, code, job) => {
    const t = await fbReady(faults);
    const d = await t.go();
    expect(d).toMatchObject({ status: 'NOT_SENT', code, job });
    expect(t.g.published).toBe(0);
    expect(await t.ob()).toMatchObject({ state: 'PENDING', pub: 'RELEASED' });
    expect((await gate(t.fb)).findings.map(x => x.code)).not.toContain('prior_effect:PENDING');
  });
  it.each([
    ['FINISH connection reset', { finish: 'throw' } as Faults, 0],
    ['FINISH published, response lost', { finish: 'publish_then_throw' } as Faults, 1],
    ['FINISH 2xx without success', { finish: 'success_false' } as Faults, 1],
    ['FINISH 5xx transient (2)', { finish: { status: 500, code: 2 } } as Faults, 0],
  ])('ambiguous FINISH (%s) → UNKNOWN_REMOTE, never retried; reconcile by recorded handle', async (_n, faults, publishedRemotely) => {
    const t = await fbReady(faults);
    expect((await t.go()).status).toBe('UNKNOWN_REMOTE');
    expect(t.g.published).toBe(publishedRemotely);
    const o = await t.ob(); expect(o.state).toBe('UNKNOWN_REMOTE'); expect(o.remote_handle).toMatch(/^\d+$/);
    expect(await claim(pool, t.fb, 'other')).toBeNull();
    const finishCalls = () => t.g.calls.filter(c => c.body instanceof URLSearchParams && c.body.get('upload_phase') === 'finish').length;
    expect(finishCalls()).toBe(1);
    const rec = await reconcile(pool, t.fb, { publicationId: t.fb.publicationId, adapter: t.ad });
    // published remotely → found by handle (synthetic → label check quarantine); not published → stays unresolved
    expect(rec).toBe(publishedRemotely ? 'QUARANTINED' : 'UNRESOLVED');
    expect(finishCalls()).toBe(1); // reconciliation never re-posts
  });
  it.each([
    ['invalid parameter (100)', { finish: { status: 400, code: 100 } } as Faults, 'finish:invalid:100'],
    ['policy block (368)', { finish: { status: 400, code: 368 } } as Faults, 'finish:policy:368'],
  ])('content refusal (%s) → REJECTED (terminal)', async (_n, faults, code) => {
    const t = await fbReady(faults);
    expect(await t.go()).toEqual({ status: 'REJECTED', code });
  });
  it('lease lost between START and FINISH → no FINISH call (fencing at the effect boundary)', async () => {
    const t = await fbReady();
    const l = await leaseFor(t.fb);
    const orig = t.g.request.bind(t.g);
    t.g.request = async r => {
      const res = await orig(r);
      if (r.body instanceof URLSearchParams && r.body.get('upload_phase') === 'start') // steal the lease (another worker took over)
        await withScope(pool, t.fb, c => c.query(`UPDATE oge.jobs SET fencing_token = nextval('oge.fencing_seq') WHERE id=$1`, [l.jobId]));
      return res;
    };
    // The worker no longer owns the job: it records nothing as "known", leaves the outbox IN_FLIGHT for lease recovery
    // (conservatively ambiguous) and — the point — never sends FINISH.
    expect(await dispatch(pool, t.fb, l, { publicationId: t.fb.publicationId, manifestId: t.fb.manifestId, approvalId: t.fb.approvalId, signingKey: KEY, adapter: t.ad, casRoot })).toEqual({ status: 'UNKNOWN_REMOTE' });
    expect(t.g.calls.some(c => c.body instanceof URLSearchParams && c.body.get('upload_phase') === 'finish')).toBe(false);
    expect(t.g.published).toBe(0);
  });
  it('30 API-published reels per Page per 24 h are enforced locally before Meta does', async () => {
    const t = await fbReady();
    await withScope(pool, t.fb, async c => {
      for (let i = 0; i < 30; i++) {
        const man = await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`,
          [t.fb.tenantId, t.fb.brandId, sha256(`cap-${i}-${randomUUID()}`), JSON.stringify({ accountId: t.fb.fbAccountId, platform: 'facebook', assetSha256: 'a'.repeat(64) }), sha256(String(i))]);
        await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, dispatched_at) VALUES ($1,$2,$3,'PUBLIC_VERIFIED', now() - interval '1 hour')`, [t.fb.tenantId, t.fb.brandId, man.rows[0].id]);
      }
    });
    expect(codes(await gate(t.fb))).toContain('platform_daily_publish_cap');
  });
  it('paid partnership on a Facebook Reel is denied (no branded-content parameter on video_reels)', async () => {
    const b = await build(new Set());
    await withScope(pool, b, c => c.query(`UPDATE oge.publications SET state='REJECTED' WHERE id=$1`, [b.publicationId]));
    const fb = await facebookSibling(b);
    const m: Manifest = { ...fb.manifest, logicalEffectKey: sha256(`pp-${randomUUID()}`), disclosures: { ...fb.manifest.disclosures, paid_partnership: true } };
    const { canonical, digest } = canonicalize(m);
    const man = await withScope(pool, fb, c => c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`, [fb.tenantId, fb.brandId, m.logicalEffectKey, canonical, digest]).then(r => r.rows[0].id));
    const pub = await withScope(pool, fb, c => c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state) VALUES ($1,$2,$3,'RELEASED') RETURNING id`, [fb.tenantId, fb.brandId, man]).then(r => r.rows[0].id));
    const r = await withScope(pool, fb, c => preflight(c, { publicationId: pub, manifestId: man, approvalId: fb.approvalId, signingKey: KEY, casRoot }));
    expect(codes(r)).toContain('paid_partnership_unsupported_on_platform');
  });
});

describe('Graph error classification + usage headers (unit)', () => {
  const R = (status: number, error?: object, headers: Record<string, string> = {}) => ({ status, headers, json: error ? { error } : { ok: 1 } });
  it.each([
    [R(400, { code: 4 }), 'rate_limit', true], [R(400, { code: 32 }), 'rate_limit', true], [R(400, { code: 80001 }), 'rate_limit', true],
    [R(400, { code: 190, error_subcode: 460 }), 'auth', false], [R(403, { code: 10 }), 'permission', false], [R(403, { code: 230 }), 'permission', false],
    [R(400, { code: 368 }), 'policy', false], [R(400, { code: 100 }), 'invalid', false], [R(500, { code: 2 }), 'transient', true],
    [R(400, { code: 1, is_transient: true }), 'transient', true], [R(400, { code: 99999 }), 'invalid', false], [R(418, { code: 99999 }), 'unknown', false],
  ])('%j → %s', (res, klass, retry) => { const e = classifyGraphError(res)!; expect(e.klass).toBe(klass); expect(e.retryable).toBe(retry); });
  it('Retry-After and BUC estimated_time_to_regain_access are honoured; usage % parsed', () => {
    expect(classifyGraphError(R(400, { code: 4 }, { 'retry-after': '120' }))!.retryAfterMs).toBe(120_000);
    expect(classifyGraphError(R(400, { code: 80001 }, { 'x-business-use-case-usage': JSON.stringify({ '1': [{ call_count: 95, estimated_time_to_regain_access: 7 }] }) }))!.retryAfterMs).toBe(420_000);
    expect(usagePercent({ 'x-app-usage': JSON.stringify({ call_count: 12, total_time: 88 }) })).toBe(88);
    expect(usagePercent({ 'x-app-usage': '{bad' })).toBeNull();
  });
  it('no token or secret is ever placed in a URL; messages are redacted', () => {
    const e = classifyGraphError(R(400, { code: 190, message: 'Invalid OAuth access token EAABwzLixnjYBO1234567890abcdefghijk' }))!;
    expect(e.message).not.toContain('EAABwzLixnjYBO1234567890abcdefghijk');
  });
});

// ---------------- audit H3 / M-2 regressions ----------------
describe('audit H3: slow upload, lease expiry, job completion from remote truth', () => {
  it('ack arriving after the lease expired is still recorded (outbox fencing token); recovery then sees ACKNOWLEDGED, not a lost ack', async () => {
    const b = await build(new Set());
    const l = await claimFor(b, 1000);
    const slow: PublishAdapter = { provider: 'meta', async publish() { await new Promise(r => setTimeout(r, 50));
      await withScope(pool, b, c => c.query(`UPDATE oge.jobs SET lease_expires_at = now() - interval '1 second' WHERE id=$1`, [l.jobId])); // lease runs out mid-call
      return { kind: 'accepted', remoteId: 'ig-media-late' }; }, async readback() { return { found: false }; } };
    const d = await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: slow, casRoot, leaseMs: 60_000 });
    expect(d).toEqual({ status: 'ACKNOWLEDGED', remoteId: 'ig-media-late' });
    const o = await withScope(pool, b, c => c.query(`SELECT state, remote_id FROM oge.outbox WHERE logical_effect_key=$1`, [b.manifest.logicalEffectKey]).then(r => r.rows[0]));
    expect(o).toEqual({ state: 'ACKNOWLEDGED', remote_id: 'ig-media-late' });
  });
  it('heartbeat keeps a slow upload alive (no lease expiry while the adapter works)', async () => {
    const b = await build(new Set()); const l = await claimFor(b, 1500);
    const slow: PublishAdapter = { provider: 'meta', async publish() { await new Promise(r => setTimeout(r, 2500)); return { kind: 'accepted', remoteId: 'ig-media-slow' }; }, async readback() { return { found: false }; } };
    expect((await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: slow, casRoot, leaseMs: 1500 })).status).toBe('ACKNOWLEDGED');
    expect(await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [l.jobId]).then(r => r.rows[0].state))).toBe('WAIT_REMOTE');
  }, 20_000);
  it('WAIT_REMOTE is not lease-held: lease recovery never flips an acknowledged job to UNKNOWN_REMOTE; reconcile → SUCCEEDED', async () => {
    const b = await build(new Set()); const ad = new MockAdapter('ok'); const l = await leaseFor(b);
    await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot });
    await withScope(pool, b, c => c.query(`UPDATE oge.jobs SET lease_expires_at = now() - interval '1 second' WHERE id=$1`, [l.jobId])); // as if the lease ran out
    await recoverExpiredLeases(pool, b);
    const st = () => withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [l.jobId]).then(r => r.rows[0].state));
    expect(await st()).toBe('WAIT_REMOTE');
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
    expect(await st()).toBe('SUCCEEDED');
  });
  it('UNKNOWN_REMOTE resolved by readback → job SUCCEEDED; quarantine → job QUARANTINED', async () => {
    const b = await build(new Set()); const ad = new MockAdapter('lost_after'); const l = await leaseFor(b);
    await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot });
    await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad });
    expect(await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [l.jobId]).then(r => r.rows[0].state))).toBe('SUCCEEDED');
    const b2 = await build(new Set()); const ad2 = new MockAdapter('ok', { visibility: 'private' }); const l2 = await leaseFor(b2);
    await dispatch(pool, b2, l2, { publicationId: b2.publicationId, manifestId: b2.manifestId, approvalId: b2.approvalId, signingKey: KEY, adapter: ad2, casRoot });
    expect(await reconcile(pool, b2, { publicationId: b2.publicationId, adapter: ad2 })).toBe('QUARANTINED');
    expect(await withScope(pool, b2, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [l2.jobId]).then(r => r.rows[0].state))).toBe('QUARANTINED');
  });
  it('audit M-2: "accepted" without a remote id is treated as ambiguous, not acknowledged', async () => {
    const b = await build(new Set()); const l = await leaseFor(b);
    const bad: PublishAdapter = { provider: 'meta', async publish() { return { kind: 'accepted', remoteId: undefined as unknown as string }; }, async readback() { return { found: false }; } };
    expect((await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: bad, casRoot })).status).toBe('UNKNOWN_REMOTE');
  });
  it('audit M-2: with a recorded handle, readback of a DIFFERENT object is quarantined, not adopted', async () => {
    const t = await fbReady({ finish: 'throw' }); await t.go();
    const other: PublishAdapter = { provider: 'meta', publish: t.ad.publish.bind(t.ad),
      async readback(m) { return { found: true, remoteId: '999999999999999', accountExternalId: m.accountExternalId, status: 'published', visibility: 'public', labels: { own_brand: true, synthetic: true, paid_partnership: false } }; } };
    expect(await reconcile(pool, t.fb, { publicationId: t.fb.publicationId, adapter: other })).toBe('QUARANTINED');
  });
  it('audit M-1: a cancel flag survives worker death — recovery cancels instead of retrying, claim skips flagged jobs', async () => {
    const b = await build(new Set()); const l = await claimFor(b, 1000);
    await requestCancel(pool, b, l.jobId);
    await withScope(pool, b, c => c.query(`UPDATE oge.jobs SET lease_expires_at = now() - interval '1 second' WHERE id=$1`, [l.jobId]));
    await recoverExpiredLeases(pool, b);
    expect(await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [l.jobId]).then(r => r.rows[0].state))).toBe('CANCELED_CONFIRMED');
  });
});
async function claimFor(b: Built, leaseMs: number) {
  await enqueue(pool, b, { kind: 'publish', operation: 'publish_short_video', logicalId: b.manifest.logicalEffectKey, revision: 1, payload: { publicationId: b.publicationId }, autonomyClass: 'A2' });
  return (await claim(pool, b, 'publisher', leaseMs))!;
}

// ---------------- Directive 003 §2: AI-disclosure verification route (fake renderer; NOT live) ----------------
import { auditSampled, pilotCheck, verifyForAutoCompletion, type VerifierConfig } from '../../integrations/meta/disclosure-verifier.js';
describe('AI disclosure: validated route lets AI-labelled Facebook reels complete automatically; anything else → review', () => {
  const cfgFor = (seen: () => boolean): VerifierConfig => ({ route: 'public_page_render', apiVersion: 'v27.0', policyVersion: 1, labelPatterns: [/\bAI info\b/i], auditSamplePercent: 0,
    render: async url => ({ finalUrl: url, visibleText: seen() ? 'Reel · AI info · Page' : 'Reel · Page', snapshot: Buffer.from(url + seen()) }) });
  it('unvalidated route → QUARANTINED; 5 agreeing pilot checks validate it → PUBLIC_VERIFIED; a disagreement suspends it', async () => {
    let labelVisible = true; const cfg = cfgFor(() => labelVisible);
    const checkFor = (tenantId: string) => (m: Manifest, rid: string) => verifyForAutoCompletion(pool, { tenantId }, cfg, { platform: 'facebook', pageId: m.accountExternalId, remoteId: rid, publicUrl: `https://www.facebook.com/reel/${rid}` });
    const t1 = await fbReady(); await t1.go();
    expect(await reconcile(pool, t1.fb, { publicationId: t1.fb.publicationId, adapter: t1.ad, disclosureCheck: checkFor(t1.fb.tenantId) })).toBe('QUARANTINED'); // route not validated
    const t2 = await fbReady(); await t2.go(); const T = { tenantId: t2.fb.tenantId };
    for (let i = 0; i < 5; i++) expect((await pilotCheck(op, T, cfg, { platform: 'facebook', pageId: '1', remoteId: `10000000000${i}`, publicUrl: `https://www.facebook.com/reel/10000000000${i}`, humanSaw: 'present' })).agree).toBe(true);
    expect(await reconcile(pool, t2.fb, { publicationId: t2.fb.publicationId, adapter: t2.ad, disclosureCheck: checkFor(t2.fb.tenantId) })).toBe('PUBLIC_VERIFIED');
    const ev = await withScope(pool, T, c => c.query(`SELECT verifier_result, evidence_sha256 IS NOT NULL AS has_ev, api_version FROM oge.disclosure_checks WHERE human_result IS NULL`).then(r => r.rows));
    expect(ev).toEqual([{ verifier_result: 'present', has_ev: true, api_version: 'v27.0' }]);   // evidence of the auto confirmation kept
    labelVisible = false;                                                                        // the platform changed something
    expect(await pilotCheck(op, T, cfg, { platform: 'facebook', pageId: '1', remoteId: '199999999999', publicUrl: 'https://www.facebook.com/reel/199999999999', humanSaw: 'present' })).toMatchObject({ agree: false, route: { status: 'suspended' } });
    labelVisible = true;
    expect(await checkFor(t2.fb.tenantId)(t2.fb.manifest, '100000000001')).toBeNull();          // suspended → exception review
  });
  it('a validated route still returns review (null) on login walls / redirects / absent labels', async () => {
    const b = await freshBrand(pool, 'disc'); const T = { tenantId: b.tenantId };
    const cfg: VerifierConfig = { route: 'public_page_render', apiVersion: 'v27.0', policyVersion: 1, labelPatterns: [/\bAI info\b/i], auditSamplePercent: 0,
      render: async url => url.endsWith('3') ? { finalUrl: 'https://www.facebook.com/login', visibleText: 'Log in', snapshot: Buffer.from('l') } : { finalUrl: url, visibleText: url.endsWith('4') ? 'Reel' : 'AI info', snapshot: Buffer.from(url) } };
    for (let i = 0; i < 5; i++) await pilotCheck(op, T, cfg, { platform: 'facebook', pageId: '1', remoteId: '200000000001', publicUrl: 'https://www.facebook.com/reel/200000000001', humanSaw: 'present' }); // validate on clean pages
    const v = (rid: string) => verifyForAutoCompletion(pool, T, cfg, { platform: 'facebook', pageId: '1', remoteId: rid, publicUrl: `https://www.facebook.com/reel/${rid}` });
    expect(await v('300000000001')).toBe(true); expect(await v('300000000003')).toBeNull(); expect(await v('300000000004')).toBeNull();
  });
  it('calibration is not permanent: validation expires and can be re-earned; a sampled share of posts always goes to humans', async () => {
    const b = await freshBrand(pool, 'disc-exp'); const T = { tenantId: b.tenantId };
    const base: VerifierConfig = { route: 'public_page_render', apiVersion: 'v27.0', policyVersion: 1, labelPatterns: [/\bAI info\b/i], auditSamplePercent: 0,
      render: async url => ({ finalUrl: url, visibleText: 'AI info', snapshot: Buffer.from(url) }) };
    const pilot = (cfg: VerifierConfig) => pilotCheck(op, T, cfg, { platform: 'facebook', pageId: '1', remoteId: '400000000001', publicUrl: 'https://www.facebook.com/reel/400000000001', humanSaw: 'present' });
    const v = (cfg: VerifierConfig, rid: string) => verifyForAutoCompletion(pool, T, cfg, { platform: 'facebook', pageId: '1', remoteId: rid, publicUrl: `https://www.facebook.com/reel/${rid}` });
    for (let i = 0; i < 5; i++) await pilot(base);
    expect(await v(base, '400000000002')).toBe(true);
    await withScope(op, T, c => c.query(`UPDATE oge.disclosure_routes SET validated_at = now() - interval '31 days'`));   // time passes (simulated by the operator role)
    expect(await v(base, '400000000002')).toBeNull();                                             // expired → review
    const r = await withScope(pool, T, c => c.query(`SELECT status, consecutive_agreements FROM oge.disclosure_routes`).then(x => x.rows[0]));
    expect(r).toEqual({ status: 'unvalidated', consecutive_agreements: 0 });
    for (let i = 0; i < 4; i++) await pilot(base);
    expect(await v(base, '400000000002')).toBeNull();                                             // 4 < 5: not yet re-validated
    expect((await pilot(base)).route.status).toBe('validated');
    expect(await v(base, '400000000002')).toBe(true);                                             // re-earned
    // audit sampling: with 10 %, sampled ids always return null even though the label is visible; the rest auto-complete
    const ids = Array.from({ length: 200 }, (_, i) => String(500000000000 + i));
    const sampled = ids.filter(id => auditSampled(id, 10));
    expect(sampled.length).toBeGreaterThan(5); expect(sampled.length).toBeLessThan(40);
    const cfg10 = { ...base, auditSamplePercent: 10 };
    for (const id of ids.slice(0, 40)) expect(await v(cfg10, id)).toBe(auditSampled(id, 10) ? null : true);
  });
});

describe('autonomous publishing through the worker runtime (no direct dispatch calls)', () => {
  it('publish job → runner → dispatch → ACK; scheduled reconcile → PUBLIC_VERIFIED; a DENIED gate fails the job terminally', async () => {
    const { Runner } = await import('../../apps/worker/runner.js');
    const { builtinHandlers, publishHandler, ADAPTERS } = await import('../../apps/worker/handlers.js');
    const b = await build(new Set()); const ad = new MockAdapter('ok');
    await enqueue(pool, b, { kind: 'publish', operation: 'publish_short_video', logicalId: b.manifest.logicalEffectKey, revision: 1, payload: { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId }, autonomyClass: 'A2' });
    const bad = await build(new Set(['approval_tampered']));
    await enqueue(pool, bad, { kind: 'publish', operation: 'publish_short_video', logicalId: bad.manifest.logicalEffectKey, revision: 1, payload: { publicationId: bad.publicationId, manifestId: bad.manifestId, approvalId: bad.approvalId }, autonomyClass: 'A2' });
    ADAPTERS[ad.provider] = ad;
    try {
      for (const t of [b, bad]) {
        const r = new Runner(pool, { tenantId: t.tenantId, handlers: { ...builtinHandlers(), publish: publishHandler({ signingKey: () => KEY, casRoot }) }, pollMs: 100, maxCycles: 6,
          schedules: [{ name: 'rec', everyMs: 300, kind: 'reconcile_publications', operation: 'reconcile' }] });
        await r.run();
      }
    } finally { delete ADAPTERS[ad.provider]; }
    const pub = await withScope(pool, b, c => c.query(`SELECT state FROM oge.publications WHERE id=$1`, [b.publicationId]).then(r => r.rows[0].state));
    expect(pub).toBe('PUBLIC_VERIFIED'); expect(ad.calls).toBe(1);
    const job = await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE kind='publish'`).then(r => r.rows[0].state));
    expect(job).toBe('SUCCEEDED');
    const badJob = await withScope(pool, bad, c => c.query(`SELECT state, last_error FROM oge.jobs WHERE kind='publish'`).then(r => r.rows[0]));
    expect(badJob.state).toBe('FAILED_TERMINAL'); expect(badJob.last_error).toMatch(/approval_signature_mismatch/);
  }, 60_000);
});


describe('forged automatic brief approval (re-audit H1 → ADR-022)', () => {
  const forge = async (b: Built, who: Pool, sig: string) => withScope(who, b, async c => {
    const br = (await c.query(`SELECT b.id, oge.brief_digest(b) AS d FROM oge.creative_briefs b JOIN oge.publications p ON p.creative_brief_id=b.id WHERE p.id=$1`, [b.publicationId])).rows[0];
    await c.query(`INSERT INTO oge.brief_approvals(tenant_id, brand_id, brief_id, mode, risk_class, content_digest, checks, decided_by, signature) VALUES ($1,$2,$3,'auto','low',$4,'{"forged":true}'::jsonb,'guardian-signer',$5)`, [b.tenantId, b.brandId, br.id, br.d, sig]);
    await c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [br.id]);
  });
  it('a production (oge_app) session can no longer insert an automatic decision at all, whatever the signature', async () => {
    const b = await build(new Set(['brief_missing']));
    await expect(forge(b, pool, 'a'.repeat(128))).rejects.toThrow(/row-level security/);
  });
  it('even a row inserted by the guardian ROLE with a signature that does not verify cannot publish (preflight verifies Ed25519)', async () => {
    const b = await build(new Set(['brief_missing'])); await registerGuardian(b.tenantId);
    const gp = guardianPool(1);
    try { await forge(b, gp, 'a'.repeat(128)); } finally { await gp.end(); }
    const r = await gate(b);
    expect(r.decision).toBe('DENIED'); expect(r.findings.map(x => x.code)).toContain('creative_brief_approval_invalid');
  });
});

describe('ADR-022: genuine Guardian decisions and attested facts at the publish gate', () => {
  it('positive control: a decision signed by the registered Guardian key, inserted by the guardian role, plus an attested independent review of the same digest passes', async () => {
    const b = await build(new Set(['brief_missing'])); await registerGuardian(b.tenantId);
    const br = await withScope(pool, b, c => c.query(`SELECT b.id, oge.brief_digest(b) AS d FROM oge.creative_briefs b JOIN oge.publications p ON p.creative_brief_id=b.id WHERE p.id=$1`, [b.publicationId]).then(r => r.rows[0] as { id: string; d: string }));
    const checks = { positive_control: true };
    const sig = signBriefDecision({ tenantId: b.tenantId, brandId: b.brandId, briefId: br.id, digest: br.d, risk: 'low', checks, decidedBy: GUARDIAN_PRINCIPAL }, GUARDIAN.privateKey);
    const gp = guardianPool(1);
    try { await withScope(gp, b, async c => {
      await c.query(`INSERT INTO oge.brief_approvals(tenant_id, brand_id, brief_id, mode, risk_class, content_digest, checks, decided_by, signature) VALUES ($1,$2,$3,'auto','low',$4,$5::jsonb,$6,$7)`, [b.tenantId, b.brandId, br.id, br.d, JSON.stringify(checks), GUARDIAN_PRINCIPAL, sig]);
      await c.query(`UPDATE oge.creative_briefs SET status='approved' WHERE id=$1`, [br.id]);
    }); } finally { await gp.end(); }
    expect(codes(await gate(b))).toContain('creative_brief_approval_invalid');          // the Guardian signature alone is not enough: no attested independent review yet
    const until = new Date(Date.now() + 86_400_000);
    await asReviewer(b, c => c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_until, attestation) VALUES ($1,$2,'quality_independent','brief',$3,'review','independent-reviewer','PASS',$4,$5)`,
      [b.tenantId, b.brandId, br.d, until, attest({ tenantId: b.tenantId, brandId: b.brandId, kind: 'quality_independent', subjectRef: br.d, verdict: 'PASS', validUntil: until.toISOString(), verifiedBy: 'independent-reviewer' }, REVIEWER.privateKey)]));
    const r = await gate(b); expect(codes(r)).not.toContain('creative_brief_approval_invalid'); expect(r.decision).toBe('READY');
  });
  it('owner evidence: unregistered/rogue key, unattested, another account\'s subject or another brand are all DENIED at preflight', async () => {
    const b = await build(new Set()); expect((await gate(b)).decision).toBe('READY');
    const acc = b.manifest.accountId, sub = b.manifest.accountExternalId;
    const point = (id: string) => withScope(pool, b, c => c.query(`UPDATE oge.account_registry SET ownership_evidence_id=$2 WHERE id=$1`, [acc, id]));
    const mk = (o: Parameters<typeof factEvidence>[1]) => withScope(pool, b, c => factEvidence(c, o));
    await point(await mk({ ...b, kind: 'owner', subjectRef: sub, key: crypto.generateKeyPairSync('ed25519').privateKey }));
    expect(codes(await gate(b))).toContain('account_ownership_evidence_unattested');
    await point(await mk({ ...b, kind: 'owner', subjectRef: sub, verifiedBy: 'unregistered-principal' }));
    expect(codes(await gate(b))).toContain('account_ownership_evidence_unattested');
    await point(await mk({ ...b, kind: 'owner', subjectRef: 'ig-someone-else' }));       // genuinely attested, but about another account
    expect(codes(await gate(b))).toContain('account_ownership_evidence_invalid');
    await point(await mk({ ...b, kind: 'owner', subjectRef: sub }));                       // genuine again → back to READY
    expect((await gate(b)).decision).toBe('READY');
  });
  it('crosspost "off": a Guardian provider readback clears the hold; an "on" readback or a forged attestation does not', async () => {
    const b = await build(new Set()); const fb = await facebookSibling(b);
    const sc = { tenantId: b.tenantId, brandId: b.brandId };
    let setting: 'on' | 'off' = 'on';
    const g = guardianService({ readCrosspostSetting: async () => setting } as never, { pool: guardianPool(2) });
    try {
      await registerGuardian(b.tenantId);
      await g.attestCrosspostPolicy(sc, fb.igAccountId, fb.fbAccountId); await g.attestCrosspostPolicy(sc, fb.fbAccountId, fb.igAccountId);
      expect(codes(await gate(fb))).toContain('possible_auto_crosspost_duplicate');          // provider says ON
      setting = 'off';
      await g.attestCrosspostPolicy(sc, fb.igAccountId, fb.fbAccountId); await g.attestCrosspostPolicy(sc, fb.fbAccountId, fb.igAccountId);
      expect((await gate(fb)).decision).toBe('READY');
      // a brand session re-pointing the link at forged "off" evidence (rogue key) re-opens the hold
      const forged = await withScope(pool, b, c => factEvidence(c, { ...sc, kind: 'policy', subjectRef: crosspostSubject(fb.igAccountId, fb.fbAccountId, 'off'), key: crypto.generateKeyPairSync('ed25519').privateKey }));
      await withScope(pool, b, c => c.query(`UPDATE oge.account_links SET evidence_id=$2 WHERE source_account_id=$1`, [fb.igAccountId, forged]));
      expect(codes(await gate(fb))).toContain('possible_auto_crosspost_duplicate');
    } finally { await g.pool.end(); }
  });
});

describe('ADR-025: safe UNKNOWN_REMOTE reconciliation (proven absence only, same logical effect, bounded)', () => {
  const later = (min: number) => new Date(Date.now() + min * 60_000);
  const lostBefore = async () => {
    const b = await build(new Set()); const ad = new MockAdapter('lost_before'); const l = await leaseFor(b);
    expect((await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot })).status).toBe('UNKNOWN_REMOTE');
    return { b, ad, jobId: l.jobId };
  };
  const state = (b: Built) => withScope(pool, b, async c => ({
    pub: (await c.query(`SELECT state, remote_id, dispatched_at FROM oge.publications WHERE id=$1`, [b.publicationId])).rows[0],
    outbox: (await c.query(`SELECT state, remote_status FROM oge.outbox WHERE logical_effect_key=$1`, [b.manifest.logicalEffectKey])).rows,
  }));
  it('"not found" WITHOUT a provider proof never re-opens the effect', async () => {
    const { b, ad } = await lostBefore();
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad, now: later(60) })).toBe('UNRESOLVED');
    expect((await state(b)).pub.state).toBe('UNKNOWN_REMOTE');
  });
  it('a proven absence inside the settle window is not acted on', async () => {
    const { b, ad } = await lostBefore(); ad.absenceBasis = 'ig_container_EXPIRED';
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('UNRESOLVED');
    expect((await state(b)).pub.state).toBe('UNKNOWN_REMOTE');
  });
  it('after the settle window the SAME logical effect is re-attempted once through a fresh dispatch → exactly one post exists', async () => {
    const { b, ad, jobId } = await lostBefore(); ad.absenceBasis = 'ig_container_EXPIRED';
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad, now: later(16) })).toBe('ABSENT_RETRY');
    const s1 = await state(b);
    expect(s1.pub).toMatchObject({ state: 'RELEASED', remote_id: null, dispatched_at: null });
    expect(s1.outbox).toEqual([{ state: 'PENDING', remote_status: 'absence_proven:ig_container_EXPIRED' }]);   // one row per logical effect, reused
    const l2 = (await claim(pool, b, 'publisher-2'))!; expect(l2.jobId).toBe(jobId);                       // the same job, one more attempt
    ad.mode = 'ok';
    expect((await dispatch(pool, b, l2, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot })).status).toBe('ACKNOWLEDGED');
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad })).toBe('PUBLIC_VERIFIED');
    expect(ad.posts).toHaveLength(1);                                                                         // the lost attempt created nothing; exactly one effect
    const audit = await withScope(pool, b, c => c.query(`SELECT action, detail->>'basis' AS basis FROM oge.audit_events WHERE object_id=$1 AND action LIKE 'publication.absence%'`, [b.publicationId]));
    expect(audit.rows).toEqual([{ action: 'publication.absence_reopened', basis: 'ig_container_EXPIRED' }]);
  });
  it('the retry budget is bounded: the third proven absence goes to a human (QUARANTINED), never a third automatic attempt', async () => {
    const { b, ad } = await lostBefore(); ad.absenceBasis = 'ig_container_ERROR';
    for (let i = 0; i < 2; i++) {
      expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad, now: later(16) })).toBe('ABSENT_RETRY');
      const l = (await claim(pool, b, `p-${i}`))!;
      expect((await dispatch(pool, b, l, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot })).status).toBe('UNKNOWN_REMOTE');
    }
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad, now: later(16) })).toBe('QUARANTINED');
    expect((await state(b)).pub.state).toBe('QUARANTINED');
    expect(await claim(pool, b, 'nobody')).toBeNull();
  });
  it('a proven absence changes NOTHING when the publish job is no longer re-runnable (no orphaned RELEASED publication)', async () => {
    const { b, ad, jobId } = await lostBefore(); ad.absenceBasis = 'ig_container_EXPIRED';
    await withScope(pool, b, c => c.query(`UPDATE oge.jobs SET state='WAIT_USER' WHERE id=$1`, [jobId]));   // e.g. a human took it over
    expect(await reconcile(pool, b, { publicationId: b.publicationId, adapter: ad, now: later(16) })).toBe('UNRESOLVED');
    const s = await state(b);
    expect(s.pub.state).toBe('UNKNOWN_REMOTE'); expect(s.outbox.map(o => o.state)).toEqual(['UNKNOWN_REMOTE']);
  });
  it('H4 provenance: generated bytes without a Guardian-completed generation job → DENIED asset_generation_unproven', async () => {
    expect(codes(await gate(await build(new Set(['generation_unproven']))))).toContain('asset_generation_unproven');
  });
  it('H4 provenance: an edit with no recorded sources → DENIED; an edit of a proven generated clip → no provenance finding', async () => {
    expect(codes(await gate(await build(new Set(['edited_no_lineage']))))).toContain('asset_edit_without_lineage');
    const ok = codes(await gate(await build(new Set(['edited_proven']))));
    expect(ok.filter(c => c.startsWith('asset_'))).toEqual([]);
  });
  it('still unclear after the hold window → exactly ONE human task per publication (not before the window, never twice)', async () => {
    const { b } = await lostBefore();
    const pub = async () => (await withScope(pool, b, c => c.query(`SELECT id, brand_id, state, dispatched_at FROM oge.publications WHERE id=$1`, [b.publicationId]))).rows[0];
    const tasks = async () => (await withScope(pool, b, c => c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='human_task' AND payload->>'type'='publication_outcome_unclear' AND payload->>'subject'=$1`, [b.publicationId]))).rows[0].n;
    expect(await escalateUnclearPublication(pool, b.tenantId, await pub(), 'readback_unresolved', UNCLEAR_HOLD_MS)).toBe(false);   // inside the window
    expect(await tasks()).toBe(0);
    const late = Date.now() + UNCLEAR_HOLD_MS + 60_000;
    expect(await escalateUnclearPublication(pool, b.tenantId, await pub(), 'readback_unresolved', UNCLEAR_HOLD_MS, late)).toBe(true);
    expect(await escalateUnclearPublication(pool, b.tenantId, await pub(), 'route_denied:x', UNCLEAR_HOLD_MS, late)).toBe(false);   // idempotent
    expect(await tasks()).toBe(1);
  });
  it('WP-2 operator: "exists" needs the observed remote id + a note; then QUARANTINED, and only the quarantine review verifies it', async () => {
    const { b } = await lostBefore(); const op = operatorPool(1);
    try {
      const late = Date.now() + UNCLEAR_HOLD_MS + 60_000;
      const pub = (await withScope(pool, b, c => c.query(`SELECT id, brand_id, state, dispatched_at FROM oge.publications WHERE id=$1`, [b.publicationId]))).rows[0];
      await escalateUnclearPublication(pool, b.tenantId, pub, 'readback_unresolved', UNCLEAR_HOLD_MS, late);
      expect((await openTasks(op, { tenantId: b.tenantId })).map(t => t.type)).toEqual(['publication_outcome_unclear']);
      const T = { tenantId: b.tenantId };
      await expect(resolveUnclearPublication(op, T, { publicationId: b.publicationId, decision: 'exists', operator: 'suat', evidence: { note: 'short' } })).rejects.toThrow(/evidence.note/);
      await expect(resolveUnclearPublication(op, T, { publicationId: b.publicationId, decision: 'exists', operator: 'suat', evidence: { note: 'saw the reel on the account grid' } })).rejects.toThrow(/remoteId/);
      expect(await resolveUnclearPublication(op, T, { publicationId: b.publicationId, decision: 'exists', operator: 'suat', evidence: { note: 'saw the reel on the account grid', remoteId: '17900000000042' } }))
        .toEqual({ decision: 'exists', outcome: 'QUARANTINED' });
      expect((await state(b)).pub).toMatchObject({ state: 'QUARANTINED', remote_id: '17900000000042' });
      expect(await openTasks(op, T)).toEqual([]);                                                          // task closed, not deleted
      const d = b.manifest.disclosures;
      expect((await resolveQuarantinedPublication(op, T, { publicationId: b.publicationId, decision: 'confirm', operator: 'suat',
        evidence: { note: 'labels checked on the live post', observed: { accountExternalId: b.manifest.accountExternalId, visibility: b.manifest.visibility, labels: { own_brand: d.own_brand, synthetic: d.synthetic, paid_partnership: d.paid_partnership } } } })).state)
        .toMatch(/VERIFIED$/);
      const audit = await withScope(pool, b, c => c.query(`SELECT actor FROM oge.audit_events WHERE object_id=$1 AND action='publication.unclear_resolved'`, [b.publicationId]));
      expect(audit.rows).toEqual([{ actor: 'operator:suat' }]);
    } finally { await op.end(); }
  });
  it('WP-2 operator: the "absent" reopen and its follow-up (task close + audit) commit in ONE transaction — a failing follow-up rolls the reopen back', async () => {
    const { b, jobId } = await lostBefore(); const before = await state(b);
    const pub = (await withScope(pool, b, c => c.query(`SELECT dispatched_at FROM oge.publications WHERE id=$1`, [b.publicationId]))).rows[0];
    await expect(reopenAfterProvenAbsence(pool, b, { publicationId: b.publicationId, m: b.manifest, jobId, dispatchedAt: pub.dispatched_at, basis: 'operator:test',
      settleMs: ABSENCE_SETTLE_MS, now: later(16), actor: 'operator:test', onApplied: async () => { throw new Error('follow-up failed'); } })).rejects.toThrow(/follow-up failed/);
    expect(await state(b)).toEqual(before);                                                               // publication + outbox untouched
    const job = await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [jobId]));
    expect(['UNKNOWN_REMOTE', 'WAIT_REMOTE']).toContain(job.rows[0].state);                              // still re-runnable later
    const audit = await withScope(pool, b, c => c.query(`SELECT count(*)::int n FROM oge.audit_events WHERE object_id=$1 AND action='publication.absence_reopened'`, [b.publicationId]));
    expect(audit.rows[0].n).toBe(0);
  });
  it('WP-2 operator: "absent" re-opens the SAME logical effect (shared retry budget) → exactly one post after a fresh dispatch', async () => {
    const { b, ad, jobId } = await lostBefore(); const op = operatorPool(1);
    try {
      expect(await resolveUnclearPublication(op, { tenantId: b.tenantId }, { publicationId: b.publicationId, decision: 'absent', operator: 'suat', evidence: { note: 'account grid and drafts checked: no reel' }, now: later(16) }))
        .toEqual({ decision: 'absent', outcome: 'ABSENT_RETRY' });
      expect((await state(b)).pub.state).toBe('RELEASED');
      const l2 = (await claim(pool, b, 'publisher-op'))!; expect(l2.jobId).toBe(jobId); ad.mode = 'ok';
      expect((await dispatch(pool, b, l2, { publicationId: b.publicationId, manifestId: b.manifestId, approvalId: b.approvalId, signingKey: KEY, adapter: ad, casRoot })).status).toBe('ACKNOWLEDGED');
      expect(ad.posts).toHaveLength(1);
      const basis = await withScope(pool, b, c => c.query(`SELECT actor, detail->>'basis' AS basis FROM oge.audit_events WHERE object_id=$1 AND action='publication.absence_reopened'`, [b.publicationId]));
      expect(basis.rows).toEqual([{ actor: 'operator:suat', basis: 'operator:suat' }]);
      // a second decision on a publication that is no longer unclear is refused
      await expect(resolveUnclearPublication(op, { tenantId: b.tenantId }, { publicationId: b.publicationId, decision: 'absent', operator: 'suat', evidence: { note: 'again again again' } })).rejects.toThrow(/not_unclear|publication is/);
    } finally { await op.end(); }
  });
  it('an unclear outcome HOLDS the account\'s next post, but only for the bounded window (no permanent lockout)', async () => {
    const { b } = await lostBefore();
    const next = await sibling(b);
    expect(codes(await gate(next))).toContain('account_outcome_unclear');
    expect((await gate(next)).decision).toBe('HOLD');
    expect(codes(await gate(next, new Date(Date.now() + 7 * 3_600_000)))).not.toContain('account_outcome_unclear');
  });
});


describe('WP-5: Command Wall publish eligibility == preflight (one account-level source of truth)', () => {
  /** Findings preflight can only produce from the manifest / the single publication (the account view cannot know them). */
  const PER_PUBLICATION = new Set(['capability_binding_mismatch', 'capability_market_not_covered', 'own_brand_label_unverified', 'ai_label_unverified', 'paid_partnership_label_unverified',
    'paid_partnership_unsupported_on_platform', 'ai_label_unsupported_on_platform', 'account_brand_mismatch', 'account_platform_mismatch', 'account_subject_mismatch', 'permission_epoch_changed']);
  const ACCOUNT_LEVEL = /^(brand_not_active|reference_brand_not_publishable|brand_not_visible|stopped:|account_|no_credential_ref|platform_daily_publish_cap|capability_|automation_|tiktok_)/;
  const codes = (fs: { level: string; code: string }[]) => fs.filter(x => ACCOUNT_LEVEL.test(x.code) && !PER_PUBLICATION.has(x.code)).map(x => `${x.level}:${x.code}`).sort();
  /** Extra account states that are not build() faults. The wall excludes no publication from its counts, preflight excludes the one under decision: both must still agree. */
  const EXTRA: Record<string, (b: Built) => Promise<unknown>> = {
    no_token: b => withScope(pool, b, c => c.query(`UPDATE oge.account_registry SET token_ref=NULL WHERE id=$1`, [b.manifest.accountId])),
    unclear_outcome: b => withScope(pool, b, async c => {   // ADR-025: another post of this account, UNKNOWN_REMOTE, dispatched a minute ago
      const canonical = JSON.stringify({ accountId: b.manifest.accountId, dueAtUtc: new Date().toISOString(), schema: 'oge.publication.v1' });
      const m = (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`,
        [b.tenantId, b.brandId, sha256(`unclear-${randomUUID()}`), canonical, sha256(canonical)])).rows[0].id;
      return c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, dispatched_at) VALUES ($1,$2,$3,'UNKNOWN_REMOTE',$4)`, [b.tenantId, b.brandId, m, new Date(Date.now() - 60_000)]);
    }),
  };
  const STATES: (Fault | keyof typeof EXTRA | 'none')[] = ['none', 'brand_paused', 'reference_brand', 'brand_stop', 'account_stop', 'account_challenge', 'ownership_unverified',
    'capability_expired', 'capability_not_live', 'automation_unknown', 'no_token', 'unclear_outcome'];   // capability_superseded is manifest-pinned (stale revision), not an account state; the 30/24h cap exists for Facebook only (covered in its own test)
  for (const st of STATES) {
    it(`state ${st}: wall eligibility carries exactly preflight's account-level decision codes`, async () => {
      const now = new Date();
      const isExtra = st in EXTRA;
      const b = await build(new Set(st === 'none' || isExtra ? [] : [st as Fault]), {}, now);
      if (isExtra) await EXTRA[st]!(b);
      const pf = await gate(b, now);
      const wall = await loadWall(pool, { tenantId: b.tenantId, brandId: b.brandId }, now);
      const card = wall.accounts.find(a => a.id === b.manifest.accountId)!;
      expect(card).toBeTruthy();
      expect(codes(card.eligibility.findings)).toEqual(codes(pf.findings));
      // and it can never be MORE permissive than preflight's account-level result
      if (st !== 'none') expect(card.eligibility.eligible).toBe(false); else expect(card.eligibility.decision).toBe('READY');
      expect(card.eligibility.eligible).toBe(card.eligibility.decision === 'READY');
    });
  }
});
