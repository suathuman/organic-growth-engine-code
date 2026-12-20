/**
 * Platform-independent account lifecycle (spec §9 + Extension 001 §2, §6): Instagram, TikTok, YouTube, Facebook Pages.
 * Page/account CREATION is assisted (the human completes Meta Business Suite / platform UI steps; OGE never bypasses identity
 * checks). Every forward transition that claims a fact (ownership, permissions, profile) needs an evidence record of the same
 * brand. Transitions run inside the caller's transaction with the account row locked, and are audited.
 */
import type { Client } from '../../infrastructure/database/db.js';
import { FACT_KINDS, verifyEvidenceRow } from '../../guardian/permissions/evidence-attest.js';

export type AccountState = 'ACCOUNT_INTENT' | 'ASSETS_PREPARED' | 'ROUTE_SELECTED' | 'SETUP_IN_PROGRESS' | 'WAIT_VERIFICATION' | 'OWNERSHIP_READBACK'
  | 'OAUTH_CONNECTED' | 'PROFILE_VERIFIED' | 'READY_FOR_PILOT' | 'ACTIVE' | 'EXISTING_ACCOUNT_FOUND' | 'UNKNOWN_CREATION' | 'WAIT_USER'
  | 'CONFLICT' | 'RECONNECT' | 'SUSPENDED' | 'REVOKED' | 'BLOCKED_POLICY';

/** Forward path + recovery edges. Anything not listed is illegal. */
const NEXT: Record<AccountState, readonly AccountState[]> = {
  ACCOUNT_INTENT: ['ASSETS_PREPARED', 'EXISTING_ACCOUNT_FOUND', 'BLOCKED_POLICY'],
  ASSETS_PREPARED: ['ROUTE_SELECTED', 'BLOCKED_POLICY'],
  ROUTE_SELECTED: ['SETUP_IN_PROGRESS', 'WAIT_USER'],
  SETUP_IN_PROGRESS: ['WAIT_VERIFICATION', 'WAIT_USER', 'UNKNOWN_CREATION', 'OWNERSHIP_READBACK'],
  WAIT_USER: ['SETUP_IN_PROGRESS', 'WAIT_VERIFICATION', 'OWNERSHIP_READBACK', 'BLOCKED_POLICY'],
  WAIT_VERIFICATION: ['OWNERSHIP_READBACK', 'WAIT_USER', 'UNKNOWN_CREATION'],
  UNKNOWN_CREATION: ['OWNERSHIP_READBACK', 'WAIT_USER', 'CONFLICT'],          // never "create again" blindly
  EXISTING_ACCOUNT_FOUND: ['OWNERSHIP_READBACK', 'CONFLICT'],
  OWNERSHIP_READBACK: ['OAUTH_CONNECTED', 'CONFLICT', 'WAIT_USER'],
  OAUTH_CONNECTED: ['PROFILE_VERIFIED', 'RECONNECT', 'REVOKED'],
  PROFILE_VERIFIED: ['READY_FOR_PILOT', 'RECONNECT', 'REVOKED'],
  READY_FOR_PILOT: ['ACTIVE', 'RECONNECT', 'REVOKED', 'SUSPENDED'],
  ACTIVE: ['RECONNECT', 'REVOKED', 'SUSPENDED', 'BLOCKED_POLICY'],
  RECONNECT: ['OAUTH_CONNECTED', 'REVOKED'],
  SUSPENDED: ['RECONNECT', 'BLOCKED_POLICY'],
  REVOKED: ['RECONNECT'],
  CONFLICT: ['WAIT_USER'],
  BLOCKED_POLICY: [],
};

/** Evidence kind each transition requires (same brand, PASS, unexpired). */
const REQUIRES: Partial<Record<AccountState, 'owner' | 'credential' | 'label' | 'policy'>> = {
  OAUTH_CONNECTED: 'credential', PROFILE_VERIFIED: 'label', READY_FOR_PILOT: 'policy',
};

export class LifecycleError extends Error { constructor(public code: string, msg: string) { super(`${code}: ${msg}`); this.name = 'LifecycleError'; } }

export interface TransitionInput {
  accountId: string; to: AccountState; actor: string; reason: string;
  evidenceId?: string | null;
  /** For → OAUTH_CONNECTED / RECONNECT readback: permissions observed on the token (e.g. debug_token scopes). */
  grantedPermissions?: string[]; requiredPermissions?: string[];
  /** For → OWNERSHIP_READBACK success into OAUTH_CONNECTED: provider-observed subject id and owning business. */
  observedSubjectId?: string; observedBusinessId?: string | null;
  now?: Date;
}

export async function transitionAccount(c: Client, t: TransitionInput): Promise<{ from: AccountState; to: AccountState }> {
  const now = t.now ?? new Date();
  const a = (await c.query(`SELECT id, tenant_id, brand_id, platform, provider_subject_id, status, owner_business_ref, permission_epoch FROM oge.account_registry WHERE id=$1 FOR UPDATE`, [t.accountId])).rows[0];
  if (!a) throw new LifecycleError('not_found', 'account not found in scope');
  const from = a.status as AccountState;
  if (!(NEXT[from] ?? []).includes(t.to)) throw new LifecycleError('illegal_transition', `${from} → ${t.to}`);
  const ev = async (kind: string) => {
    if (!t.evidenceId) throw new LifecycleError('evidence_required', `${t.to} requires ${kind} evidence`);
    const e = (await c.query(`SELECT tenant_id, brand_id, kind, verdict, valid_from, valid_until, subject_ref, verified_by, attestation FROM oge.evidence_records WHERE id=$1`, [t.evidenceId])).rows[0];
    if (!e || e.brand_id !== a.brand_id || e.kind !== kind || e.verdict !== 'PASS' || e.valid_from > now || e.valid_until <= now)
      throw new LifecycleError('evidence_invalid', `${kind} evidence missing, other brand, not PASS or expired`);
    // H3 (ADR-022): facts a production agent could otherwise assert itself (ownership, policy) must carry an attestation by a registered signer.
    if (FACT_KINDS.has(kind) && !(await verifyEvidenceRow(c, e))) throw new LifecycleError('evidence_unattested', `${kind} evidence has no valid attestation by a registered signer`);
    return e;
  };
  const sets: string[] = [`status=$2`]; const vals: unknown[] = [t.accountId, t.to];
  if (from === 'OWNERSHIP_READBACK' && t.to === 'OAUTH_CONNECTED' || (from === 'RECONNECT' && t.to === 'OAUTH_CONNECTED')) {
    // Ownership: readback must show exactly the registered subject (Page ID etc.) and, if registered, the owning business.
    if (t.observedSubjectId !== a.provider_subject_id) throw new LifecycleError('subject_mismatch', 'provider readback shows a different account/Page id');
    if (a.owner_business_ref && t.observedBusinessId !== a.owner_business_ref) throw new LifecycleError('business_mismatch', 'Page is not owned by the registered business portfolio');
    const own = await ev('owner');
    if (own.subject_ref !== a.provider_subject_id) throw new LifecycleError('evidence_invalid', 'ownership evidence is about another subject');
    const req = t.requiredPermissions ?? []; const got = new Set(t.grantedPermissions ?? []);
    const missing = req.filter(p => !got.has(p));
    if (missing.length) throw new LifecycleError('permissions_missing', `missing: ${missing.join(',')}`);
    sets.push(`ownership_verified_at=$${vals.push(now)}`, `ownership_evidence_id=$${vals.push(t.evidenceId)}`, `granted_permissions=$${vals.push([...got].sort())}`, `permissions_checked_at=$${vals.push(now)}`);
  } else if (REQUIRES[t.to]) await ev(REQUIRES[t.to]!);
  // Losing authority invalidates every signed approval for this account.
  if (['RECONNECT', 'REVOKED', 'SUSPENDED', 'BLOCKED_POLICY', 'CONFLICT'].includes(t.to)) sets.push('permission_epoch = permission_epoch + 1');
  await c.query(`UPDATE oge.account_registry SET ${sets.join(', ')} WHERE id=$1`, vals);
  await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,$3,'account.transition','account',$4,$5)`,
    [a.tenant_id, a.brand_id, t.actor, t.accountId, JSON.stringify({ from, to: t.to, reason: t.reason, evidenceId: t.evidenceId ?? null })]);
  return { from, to: t.to };
}

/** Graph/provider error → account state the system must move to (token expiry, revocation, policy block). */
export function accountStateForError(klass: string): AccountState | null {
  return klass === 'auth' ? 'RECONNECT' : klass === 'permission' ? 'RECONNECT' : klass === 'policy' ? 'SUSPENDED' : null;
}
