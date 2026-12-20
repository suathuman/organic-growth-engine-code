/**
 * Go-live capability provisioning (blocker 2). After an OAuth connection, an OPERATOR (oge_operator role, A3 act) lets OGE write the two
 * rows preflight needs before an account can publish: a `capability_registry` revision and a `permission_scopes` row.
 *
 * Nothing is trusted from the caller except explicit operator decisions (status, labels, markets, expiry, basis). Facts come from:
 *  - the database (account row, Guardian-attested ownership evidence, active policy version, brand markets), and
 *  - the PROVIDER, re-read live with the account's own credential (`selfReadback`, the same function the Guardian uses).
 * It refuses unless ownership matches both ways: the stored evidence verifies (`verifyEvidenceRow`, exactly like `accountReadiness`)
 * AND the live readback shows exactly the registered subject (and owning business for Pages).
 *
 * Dry-run by default (no write, no audit row). `apply` writes both rows + one audit event in ONE transaction. Idempotent: if the latest
 * capability revision / an unrevoked unexpired scope already says the same thing, nothing is inserted (a needless new revision would
 * supersede queued manifests: `capability_revision_superseded`).
 *
 * What this does NOT do (by design): move the account to READY_FOR_PILOT/ACTIVE (needs Guardian-attested `policy` evidence; no
 * production writer exists yet, see docs/runbooks/go-live-scalpriva.md), mint policy versions, or write TikTok / Instagram-Login rows.
 * `permission_scopes` has no signature column: the scope carries `approved_by=<operator>`, the account's current permission epoch and the
 * active policy version; the Guardian-signed ownership evidence id is recorded in the audit row.
 */
import { withScope, type Client, type Pool } from '../../infrastructure/database/db.js';
import { verifyEvidenceRow } from '../../guardian/permissions/evidence-attest.js';
import { selfReadback } from '../../engines/account-manager/guardian-deps.js';
import { META_VERSION, PROVIDERS } from '../../integrations/oauth/providers.js';
import { PLATFORM_SPECS } from '../../engines/publishing-engine/platforms.js';
import { OAuthError, type AccountPlatform, type OAuthHttp, type ProviderId, type SecretStore } from '../../integrations/oauth/types.js';
import { redactString } from '../../infrastructure/security/redact.js';

export const OPERATION = 'publish_short_video';
export type Tri = 'true' | 'false' | 'unknown';
export type CapStatus = 'DOC_VERIFIED' | 'LIVE_VERIFIED' | 'OPERATIONAL';
const TRI: readonly Tri[] = ['true', 'false', 'unknown'];
/** Account states in which ownership is already Guardian-verified (OAUTH_CONNECTED and beyond). */
export const CONNECTED_STATES = ['OAUTH_CONNECTED', 'PROFILE_VERIFIED', 'READY_FOR_PILOT', 'ACTIVE'] as const;

export class CapabilityError extends Error { constructor(public code: string, msg = '') { super(msg ? `${code}: ${msg}` : code); this.name = 'CapabilityError'; } }

/** capability provider (= adapter route key part) + the OAuth provider whose connection must back the account. */
export interface Route { provider: 'meta' | 'google'; oauth: ProviderId; routeKey: string }
/**
 * Path B (owner decision K1): Instagram is published through Facebook Login → capability provider `meta`, adapter `meta/instagram`.
 * YouTube: the registered adapter is `google/youtube` (apps/worker/launch/main.ts); a literal provider `youtube` would never route
 * (`no_adapter_for_provider_platform`). TikTok (Studio scheduler, K2) and Instagram-Login (`instagram_login`) are NOT provisioned here.
 */
export function routeFor(platform: string, connectionProvider: string | null): Route {
  if (platform === 'facebook' && connectionProvider === 'meta_facebook') return { provider: 'meta', oauth: 'meta_facebook', routeKey: 'meta/facebook' };
  if (platform === 'instagram' && connectionProvider === 'meta_facebook') return { provider: 'meta', oauth: 'meta_facebook', routeKey: 'meta/instagram' };
  if (platform === 'youtube' && connectionProvider === 'google') return { provider: 'google', oauth: 'google', routeKey: 'google/youtube' };
  if (platform === 'instagram' && connectionProvider === 'meta_instagram') throw new CapabilityError('instagram_login_not_supported', 'the Instagram account is connected through Instagram Login (path A); path B needs it connected through meta_facebook');
  if (platform === 'tiktok') throw new CapabilityError('platform_not_supported', 'TikTok is not provisioned through the API (owner decision K2: Studio scheduler)');
  throw new CapabilityError('no_route', `no capability route for ${platform} via ${connectionProvider ?? 'no connection'}`);
}

export interface Labels { ai: Tri; ownBrand: Tri; paid: Tri }
/** Where each default came from (shown in dry-run and written to the audit row). Flags always win. */
export function labelDefaults(platform: AccountPlatform): { labels: Labels; source: Record<keyof Labels, string> } {
  const d = (PLATFORM_SPECS as Record<string, (typeof PLATFORM_SPECS)['facebook'] | undefined>)[platform]?.disclosure;
  const tri = (x: string | undefined): Tri => x === 'api' ? 'true' : x === 'none' ? 'false' : 'unknown';
  return {
    labels: { ai: tri(d?.ai_label), ownBrand: 'unknown', paid: tri(d?.paid_partnership) },
    source: { ai: `PLATFORM_SPECS.${platform}.disclosure.ai_label=${d?.ai_label ?? 'n/a'}`, ownBrand: 'no platform fact: operator must state it (--own-brand-label)', paid: `PLATFORM_SPECS.${platform}.disclosure.paid_partnership=${d?.paid_partnership ?? 'n/a'}` },
  };
}

export interface ProvisionInput {
  tenantId: string; accountId: string; operator: string; apply: boolean;
  /** Explicit: there is no LIVE default. LIVE_VERIFIED/OPERATIONAL need `basis` (the proof or the owner's pilot acceptance). */
  status: CapStatus; basis?: string;
  markets: string[]; validDays?: number; scopeDays?: number; rateLimitPerDay?: number | null; automation?: Tri;
  labels?: Partial<Labels>; note?: string; now?: Date;
}
export interface ProvisionDeps {
  /** Provider readback with the account's own credential. Default: `selfReadback` over the injected http + secret store. */
  http: OAuthHttp; secrets: Pick<SecretStore, 'read'>;
  readback?: typeof selfReadback;
}
export interface Plan {
  account: { id: string; brandId: string; platform: string; subject: string; status: string; permissionEpoch: number };
  route: Route; ownership: { evidenceId: string; readbackSubject: string; ownerBusinessMatches: boolean | null; grantedScopesCover: string[] };
  policyVersion: number;
  capability: { action: 'insert' | 'noop'; revision: number; status: CapStatus; basis: string | null; allowedAutomation: Tri; labels: Labels; labelSource: Record<keyof Labels, string>; markets: string[]; validUntil: string; apiVersion: string };
  scope: { action: 'insert' | 'noop'; principal: string; autonomyClass: 'A2'; allowedProviders: string[]; markets: string[]; permissionEpoch: number; policyVersion: number; approvedBy: string; expiresAt: string; rateLimitPerDay: number | null };
  warnings: string[];
}
export interface ProvisionResult { mode: 'dry-run' | 'applied'; plan: Plan; written?: { capabilityId?: string; scopeId?: string; auditId: string } }

const DAY = 86_400_000;
/** A row only counts as "already says the same" while at least HALF of the requested horizon is left: a 2-day pilot row must not make a 30-day request a silent no-op. */
const horizonLeft = (until: number, now: Date, days: number) => until - now.getTime() >= (days * DAY) / 2;
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');

/** Pure: validates the operator's explicit decisions. */
export function validateInput(i: ProvisionInput): void {
  if (i.operator.trim().length < 2) throw new CapabilityError('operator_required', 'set OGE_OPERATOR=<your name>');
  if (!['DOC_VERIFIED', 'LIVE_VERIFIED', 'OPERATIONAL'].includes(i.status)) throw new CapabilityError('bad_status', 'status must be DOC_VERIFIED, LIVE_VERIFIED or OPERATIONAL');
  if (i.status !== 'DOC_VERIFIED' && (i.basis ?? '').trim().length < 8) throw new CapabilityError('basis_required', `${i.status} needs --basis "<evidence run id or the owner's written pilot acceptance>" (CLAUDE.md: status = what is proven)`);
  if (!i.markets.length || !i.markets.every(m => /^[A-Z]{2}$/.test(m))) throw new CapabilityError('markets_required', '--markets must be a comma list of ISO country codes, e.g. US');
  for (const [k, v] of Object.entries({ ai: i.labels?.ai, ownBrand: i.labels?.ownBrand, paid: i.labels?.paid, automation: i.automation })) if (v !== undefined && !TRI.includes(v)) throw new CapabilityError('bad_flag', `${k} must be true|false|unknown`);
  for (const [k, v] of Object.entries({ validDays: i.validDays, scopeDays: i.scopeDays })) if (v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= 90)) throw new CapabilityError('bad_flag', `${k} must be an integer 1..90`);
  if (i.rateLimitPerDay != null && !(Number.isInteger(i.rateLimitPerDay) && i.rateLimitPerDay > 0)) throw new CapabilityError('bad_flag', 'rate limit must be a positive integer');
}

/** Pure idempotency decision against the newest stored rows. */
export function capabilityUnchanged(latest: Record<string, unknown> | undefined, want: { status: CapStatus; allowedAutomation: Tri; labels: Labels; markets: string[]; policyVersion: number; apiVersion: string; validDays: number }, now: Date): boolean {
  if (!latest) return false;
  const vu = latest.valid_until instanceof Date ? latest.valid_until.getTime() : 0;
  return latest.status === want.status && latest.allowed_automation === want.allowedAutomation && latest.ai_label_supported === want.labels.ai && latest.own_brand_label_supported === want.labels.ownBrand
    && latest.paid_partnership_label_supported === want.labels.paid && latest.policy_version === want.policyVersion && latest.api_version === want.apiVersion
    && sameSet(latest.markets as string[], want.markets) && horizonLeft(vu, now, want.validDays);
}
export function scopeUnchanged(rows: Record<string, unknown>[], want: { provider: string; markets: string[]; epoch: number; policyVersion: number; rateLimit: number | null; approvedBy: string; scopeDays: number }, now: Date): boolean {
  return rows.some(r => !r.revoked_at && r.autonomy_class === 'A2' && r.principal === 'oge-runtime' && sameSet(r.allowed_providers as string[], [want.provider]) && sameSet(r.markets as string[], want.markets)
    && r.permission_epoch === want.epoch && r.policy_version === want.policyVersion && (r.rate_limit_per_day ?? null) === want.rateLimit && r.approved_by === want.approvedBy
    && r.expires_at instanceof Date && horizonLeft(r.expires_at.getTime(), now, want.scopeDays));
}

const apiVersionFor = (platform: string) => platform === 'youtube' ? 'youtube-data-v3' : `graph-${META_VERSION}`;
const safe = (e: unknown) => redactString(String((e as Error)?.message ?? e)).slice(0, 240);

/** Reads everything, runs every gate and returns the plan. `c` is a brand-scoped transaction on the operator role. */
async function gather(c: Client, i: ProvisionInput, deps: ProvisionDeps, now: Date) {
  const a = (await c.query(`SELECT a.id, a.brand_id, a.platform, a.provider_subject_id, a.status, a.token_ref, a.owner_business_ref, a.ownership_verified_at, a.ownership_evidence_id, a.permission_epoch, a.granted_permissions, a.challenge_open
      FROM oge.account_registry a WHERE a.id=$1${i.apply ? ' FOR UPDATE OF a' : ''}`, [i.accountId])).rows[0];   // apply: serialize concurrent provisioning of one account
  if (!a) throw new CapabilityError('account_not_visible');
  if (!(CONNECTED_STATES as readonly string[]).includes(a.status)) throw new CapabilityError('account_not_connected', `status ${a.status}: finish the OAuth connection and Guardian ownership attestation first`);
  if (a.challenge_open) throw new CapabilityError('account_challenge_open');
  if (!a.token_ref) throw new CapabilityError('no_credential_ref');
  const conn = (await c.query(`SELECT oc.provider, oc.status FROM oge.account_credentials ac JOIN oge.oauth_connections oc ON oc.id=ac.connection_id WHERE ac.account_id=$1`, [a.id])).rows[0];
  if (!conn || conn.status !== 'active') throw new CapabilityError('connection_not_active', conn ? `connection is ${conn.status}` : 'no connection');
  const route = routeFor(a.platform, conn.provider);

  // ---- ownership gate 1: the stored evidence (same predicate as accountReadiness)
  if (!a.ownership_verified_at || !a.ownership_evidence_id) throw new CapabilityError('account_ownership_unverified');
  const ev = (await c.query(`SELECT id, tenant_id, brand_id, kind, subject_ref, verdict, valid_until, verified_by, attestation FROM oge.evidence_records WHERE id=$1`, [a.ownership_evidence_id])).rows[0];
  if (!ev || ev.kind !== 'owner' || ev.verdict !== 'PASS' || !(ev.valid_until instanceof Date) || ev.valid_until.getTime() <= now.getTime()) throw new CapabilityError('account_ownership_evidence_invalid');
  if (ev.brand_id !== a.brand_id || ev.subject_ref !== a.provider_subject_id) throw new CapabilityError('account_ownership_evidence_invalid', 'evidence is about another subject/brand');
  if (!(await verifyEvidenceRow(c, ev))) throw new CapabilityError('account_ownership_evidence_unattested');
  // ---- ownership gate 2: the provider, now, with the account's own credential
  let rb: Awaited<ReturnType<typeof selfReadback>>;
  try { rb = await (deps.readback ?? selfReadback)(deps.http, a.platform as AccountPlatform, a.provider_subject_id, deps.secrets.read(a.token_ref)); }
  catch (e) { throw new CapabilityError('provider_readback_failed', e instanceof OAuthError ? e.klass : safe(e)); }
  if (!rb) throw new CapabilityError('ownership_readback_mismatch', 'the provider does not show this account for the stored credential');
  if (rb.subjectId !== a.provider_subject_id) throw new CapabilityError('ownership_readback_mismatch', 'provider readback shows a different subject');
  let bizOk: boolean | null = null;
  if (a.owner_business_ref) { bizOk = rb.ownerBusinessId === a.owner_business_ref; if (!bizOk) throw new CapabilityError('ownership_readback_mismatch', 'provider readback shows a different owning business'); }
  // ---- permissions: the publish scopes of the provider spec must have been granted
  const required = PROVIDERS[route.oauth].scopesFor(['publish'], a.platform as AccountPlatform).scopes;
  const granted = new Set<string>(a.granted_permissions ?? []); const missing = required.filter(s => !granted.has(s));
  if (missing.length) throw new CapabilityError('permissions_missing', missing.join(','));

  const pol = (await c.query(`SELECT version FROM oge.policy_versions WHERE active ORDER BY version DESC LIMIT 1`)).rows[0];
  if (!pol) throw new CapabilityError('no_active_policy', 'no active policy_versions row for this tenant; the operator must activate one first (nothing is seeded here)');
  const bm = (await c.query(`SELECT market_id FROM oge.brand_markets WHERE status='VALIDATED'`)).rows.map(r => r.market_id as string);
  const unknownMk = i.markets.filter(m => !bm.includes(m)); if (unknownMk.length) throw new CapabilityError('market_not_validated', `${unknownMk.join(',')} is not a VALIDATED market of this brand`);

  const caps = (await c.query(`SELECT * FROM oge.capability_registry WHERE account_id=$1 AND provider=$2 AND operation=$3 ORDER BY revision DESC LIMIT 1`, [a.id, route.provider, OPERATION])).rows[0];
  const scopes = (await c.query(`SELECT * FROM oge.permission_scopes WHERE account_id=$1 AND operation=$2 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 5`, [a.id, OPERATION])).rows;
  return { a, ev, route, rb, bizOk, required, pol: pol.version as number, caps, scopes };
}

function buildPlan(g: Awaited<ReturnType<typeof gather>>, i: ProvisionInput, now: Date): Plan {
  const d = labelDefaults(g.a.platform);
  const labels: Labels = { ai: i.labels?.ai ?? d.labels.ai, ownBrand: i.labels?.ownBrand ?? d.labels.ownBrand, paid: i.labels?.paid ?? d.labels.paid };
  const source = { ai: i.labels?.ai ? 'operator flag' : d.source.ai, ownBrand: i.labels?.ownBrand ? 'operator flag' : d.source.ownBrand, paid: i.labels?.paid ? 'operator flag' : d.source.paid };
  const automation: Tri = i.automation ?? 'true';
  const apiVersion = apiVersionFor(g.a.platform);
  const validUntil = new Date(now.getTime() + (i.validDays ?? 14) * 86_400_000); const expiresAt = new Date(now.getTime() + (i.scopeDays ?? 30) * 86_400_000);
  const rate = i.rateLimitPerDay ?? null;
  const capSame = capabilityUnchanged(g.caps, { status: i.status, allowedAutomation: automation, labels, markets: i.markets, policyVersion: g.pol, apiVersion, validDays: i.validDays ?? 14 }, now);
  const scSame = scopeUnchanged(g.scopes, { provider: g.route.provider, markets: i.markets, epoch: g.a.permission_epoch, policyVersion: g.pol, rateLimit: rate, approvedBy: i.operator, scopeDays: i.scopeDays ?? 30 }, now);
  const warnings: string[] = [];
  if (g.a.status !== 'ACTIVE') warnings.push(`account is ${g.a.status}, not ACTIVE: preflight denies publishing until it is (no production writer for READY_FOR_PILOT/ACTIVE yet; see runbook step A)`);
  if (i.status === 'DOC_VERIFIED') warnings.push('status DOC_VERIFIED: preflight answers ASSISTED (capability_not_live) and the dispatcher only sends on READY; re-run with LIVE_VERIFIED + --basis once the proof exists');
  if (labels.ai !== 'true') warnings.push(`ai_label_supported=${labels.ai}: synthetic posts are held (ai_label_unverified)`);
  if (labels.ownBrand !== 'true') warnings.push(`own_brand_label_supported=${labels.ownBrand}: every production manifest sets own_brand=true, so posts are held (own_brand_label_unverified)`);
  if (automation !== 'true') warnings.push(`allowed_automation=${automation}: preflight answers ASSISTED`);
  return {
    account: { id: g.a.id, brandId: g.a.brand_id, platform: g.a.platform, subject: g.a.provider_subject_id, status: g.a.status, permissionEpoch: g.a.permission_epoch },
    route: g.route, ownership: { evidenceId: g.ev.id, readbackSubject: g.rb.subjectId, ownerBusinessMatches: g.bizOk, grantedScopesCover: g.required }, policyVersion: g.pol,
    capability: { action: capSame ? 'noop' : 'insert', revision: capSame ? g.caps.revision : (g.caps?.revision ?? 0) + 1, status: i.status, basis: i.basis?.trim() ?? null, allowedAutomation: automation, labels, labelSource: source, markets: [...i.markets].sort(), validUntil: validUntil.toISOString(), apiVersion },
    scope: { action: scSame ? 'noop' : 'insert', principal: 'oge-runtime', autonomyClass: 'A2', allowedProviders: [g.route.provider], markets: [...i.markets].sort(), permissionEpoch: g.a.permission_epoch, policyVersion: g.pol, approvedBy: i.operator, expiresAt: expiresAt.toISOString(), rateLimitPerDay: rate },
    warnings,
  };
}

/** Entry point. `pool` must be the oge_operator pool (A3 act). Dry-run writes NOTHING (not even an audit row). */
export async function provisionCapabilities(pool: Pool, deps: ProvisionDeps, i: ProvisionInput): Promise<ProvisionResult> {
  validateInput(i); const now = i.now ?? new Date();
  const brandId = (await withScope(pool, { tenantId: i.tenantId }, c => c.query(`SELECT brand_id FROM oge.account_registry WHERE id=$1`, [i.accountId]))).rows[0]?.brand_id as string | undefined;
  if (!brandId) throw new CapabilityError('account_not_visible');
  const S = { tenantId: i.tenantId, brandId };
  try {
    return await withScope(pool, S, async c => {
      const g = await gather(c, i, { ...deps }, now); const plan = buildPlan(g, i, now);
      if (!i.apply) return { mode: 'dry-run' as const, plan };
      const written: { capabilityId?: string; scopeId?: string } = {};
      if (plan.capability.action === 'insert') {
        const k = plan.capability;
        written.capabilityId = (await c.query(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, allowed_automation, own_brand_label_supported, ai_label_supported, paid_partnership_label_supported, markets, paid, policy_version, valid_until, revision)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,false,$14,$15,$16) RETURNING id`,
          [S.tenantId, S.brandId, g.a.id, g.route.provider, g.a.platform, OPERATION, k.apiVersion, k.status, k.allowedAutomation, k.labels.ownBrand, k.labels.ai, k.labels.paid, k.markets, g.pol, k.validUntil, k.revision])).rows[0].id as string;
      }
      if (plan.scope.action === 'insert') {
        const s = plan.scope;
        written.scopeId = (await c.query(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, account_id, principal, operation, autonomy_class, allowed_providers, markets, rate_limit_per_day, permission_epoch, policy_version, approved_by, expires_at)
          VALUES ($1,$2,$3,$4,$5,'A2',$6,$7,$8,$9,$10,$11,$12) RETURNING id`, [S.tenantId, S.brandId, g.a.id, s.principal, OPERATION, s.allowedProviders, s.markets, s.rateLimitPerDay, s.permissionEpoch, s.policyVersion, s.approvedBy, s.expiresAt])).rows[0].id as string;
      }
      const audit = (await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,$4,'account',$5,$6::jsonb) RETURNING id`,
        [S.tenantId, S.brandId, i.operator, written.capabilityId || written.scopeId ? 'golive.capabilities_provisioned' : 'golive.capabilities_noop', g.a.id,
          JSON.stringify({ route: g.route.routeKey, capabilityProvider: g.route.provider, capability: { action: plan.capability.action, id: written.capabilityId ?? null, revision: plan.capability.revision, status: plan.capability.status, basis: plan.capability.basis, labels: plan.capability.labels, labelSource: plan.capability.labelSource, allowedAutomation: plan.capability.allowedAutomation, markets: plan.capability.markets, validUntil: plan.capability.validUntil },
            scope: { action: plan.scope.action, id: written.scopeId ?? null, expiresAt: plan.scope.expiresAt, permissionEpoch: plan.scope.permissionEpoch, policyVersion: plan.scope.policyVersion },
            ownershipEvidenceId: g.ev.id, readbackSubject: g.rb.subjectId, accountStatus: g.a.status, note: i.note ?? null, warnings: plan.warnings })])).rows[0].id as string;
      return { mode: 'applied' as const, plan, written: { ...written, auditId: audit } };
    });
  } catch (e) {
    // A refused APPLY is audited too (best effort, own transaction; the refusal itself is what the caller sees).
    if (i.apply && e instanceof CapabilityError) await withScope(pool, S, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'golive.capabilities_refused','account',$4,$5::jsonb)`,
      [S.tenantId, S.brandId, i.operator, i.accountId, JSON.stringify({ code: e.code, message: safe(e) })])).catch(() => undefined);
    throw e;
  }
}
