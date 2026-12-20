/**
 * Command Wall (ADR-023): the read model behind the multi-screen console. One card per account the caller's scope can see
 * (RLS: tenant-wide token → every brand; brand token → that brand only), with:
 *   - ENFORCED states, shown as badges: lifecycle status, open challenge, active stops (global/tenant/brand/account),
 *     ambiguous publication outcomes, brand jobs waiting on a human/budget/quota/auth.
 *   - the publication queue in three buckets (waiting → running → shared) plus the next due time and the last shared post.
 *   - the advisory health score (score.ts) with every deduction.
 *   - FOUR separate readiness indicators per account (WP-5): Health (the probe), Activation (the lifecycle), Authorization
 *     (credential / token / scope drift / epoch) and Publish eligibility = the result of `accountReadiness` (preflight.ts), the SAME
 *     function the publish preflight runs, with its exact deny/hold/assist codes. Nothing here re-implements a gate.
 * Read-only; one READ COMMITTED transaction; no secrets (the credential reference is checked inside accountReadiness but never returned).
 */
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { warmupView, type WarmupCardField } from '../warmup/view.js';
import { scoreAccount, LOST_STATES, SETUP_STATES, type ScoreResult } from './score.js';
import { accountReadiness, type Decision, type Finding } from '../publishing-engine/preflight.js';

export const QUEUE_BUCKETS = {
  waiting: ['QA_READY', 'RELEASED', 'LOCAL_SCHEDULED'],
  running: ['PREFLIGHT', 'IN_FLIGHT', 'ACKNOWLEDGED', 'REMOTE_PROCESSING', 'REMOTE_SCHEDULED'],
  shared: ['PUBLIC_VERIFIED', 'PRIVATE_VERIFIED', 'ALREADY_PUBLIC'],
  unclear: ['UNKNOWN_REMOTE', 'CANCEL_UNCERTAIN'],          // + QUARANTINED without a resolution row
} as const;
const TERMINAL_QUIET = ['DRAFT', 'REJECTED', 'CANCELED_CONFIRMED', 'CANCEL_REQUESTED'];

export type ActivationStage = 'active' | 'setup' | 'lost' | 'unknown';
export interface Activation { status: string; stage: ActivationStage; challengeOpen: boolean }
export type AuthorizationState = 'ok' | 'attention' | 'missing';
export interface Authorization { state: AuthorizationState; hasCredential: boolean; permissionEpoch: number; tokenExpiresAt: string | null; scopeDrift: string[]; notes: string[] }
export interface Eligibility { decision: Decision; eligible: boolean; findings: Finding[] }
export interface WallStop { level: 'global' | 'tenant' | 'brand' | 'account'; since: string; reason: string }
export interface AccountCard {
  id: string; brandId: string; platform: string; handle: string | null; country: string | null;
  status: string; challengeOpen: boolean;
  /** Enforced: preflight denies every publish while any of these is active. */
  stops: WallStop[];
  /** Activation: where the account is in its lifecycle. */
  activation: Activation;
  /** Authorization: credential, token expiry, scope drift and permission epoch. */
  authorization: Authorization;
  /** Publish eligibility: `accountReadiness` verbatim (preflight's account-level gate, exact codes). `eligible` = decision READY. */
  eligibility: Eligibility;
  queue: { waiting: number; running: number; shared7d: number; unclear: number; rejected7d: number };
  nextDueAt: string | null;
  lastSharedAt: string | null;
  health: { state: string; checkedAt: string; problems: string[] } | null;
  restrictionEvents14d: number;
  score: ScoreResult;
  /** ADR-029 new-account warm-up: day / phase / next allowed post / health (null once warm-up is over and no owner cadence applies). */
  warmup: WarmupCardField | null;
}
export interface BrandHeader { id: string; slug: string; name: string; status: string; timezone: string; isReference: boolean; waits: Record<string, number>; stopped: boolean }
export interface Wall {
  generatedAt: string;
  scope: { tenantWide: boolean };
  brands: BrandHeader[];
  accounts: AccountCard[];
  totals: { accounts: number; eligible: number; stopped: number; critical: number; unclear: number; waiting: number; running: number; shared7d: number };
}

export async function loadWall(pool: Pool, scope: Scope, now: Date): Promise<Wall> {
  const d14 = new Date(now.getTime() - 14 * 86_400_000), d7 = new Date(now.getTime() - 7 * 86_400_000);
  return withScope(pool, scope, async c => {
    const brands = (await c.query(`SELECT id, slug, name, status, is_reference, timezone FROM oge.brands ORDER BY name, slug`)).rows;
    const accounts = (await c.query(`
      SELECT a.id, a.brand_id, a.platform, a.display_handle, a.legal_country, a.status, a.challenge_open, a.permission_epoch, a.token_ref IS NOT NULL AS has_token,
             h.state AS h_state, h.problems AS h_problems, h.checked_at AS h_checked, h.token_expires_at, h.scope_drift
      FROM oge.account_registry a JOIN oge.brands b ON b.id = a.brand_id LEFT JOIN oge.account_health h ON h.account_id = a.id
      ORDER BY b.name, b.slug, a.platform, a.display_handle NULLS LAST, a.id`)).rows;
    const stops = (await c.query(`SELECT level, target_id, reason, created_at FROM oge.stops WHERE active AND level IN ('global','tenant','brand','account') ORDER BY created_at`)).rows;
    // Publications that matter now: anything not quietly finished, plus finished ones of the last 7 days.
    const pubs = (await c.query(`
      SELECT pm.canonical::jsonb->>'accountId' AS account_id, p.state, pm.canonical::jsonb->>'dueAtUtc' AS due, p.updated_at, p.verified_at,
             (p.state = 'QUARANTINED' AND NOT EXISTS (SELECT 1 FROM oge.publication_resolutions r WHERE r.publication_id = p.id)) AS open_quarantine
      FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id = p.manifest_id
      WHERE NOT (p.state = ANY($1::text[])) OR p.updated_at >= $2`, [TERMINAL_QUIET, d7])).rows;
    const restr = (await c.query(`
      SELECT object_id AS account_id, count(*)::int AS n FROM oge.audit_events
      WHERE action = 'account.transition' AND object_type = 'account' AND at >= $1 AND detail->>'to' IN ('SUSPENDED','BLOCKED_POLICY')
      GROUP BY object_id`, [d14])).rows;
    const waits = (await c.query(`
      SELECT brand_id, state, count(*)::int AS n FROM oge.jobs
      WHERE state IN ('WAIT_USER','WAIT_AUTH','WAIT_BUDGET','WAIT_QUOTA') AND brand_id IS NOT NULL GROUP BY brand_id, state`)).rows;

    const restrBy = new Map<string, number>(restr.map(r => [String(r.account_id), r.n]));
    const stopOf = (s: { level: string; reason: string; created_at: Date }): WallStop => ({ level: s.level as WallStop['level'], since: s.created_at.toISOString(), reason: s.reason });
    const globalStops = stops.filter(s => s.level === 'global' || s.level === 'tenant').map(stopOf);
    const brandStops = new Map<string, WallStop[]>(); const acctStops = new Map<string, WallStop[]>();
    for (const s of stops) {
      const m = s.level === 'brand' ? brandStops : s.level === 'account' ? acctStops : null;
      if (m) m.set(s.target_id, [...(m.get(s.target_id) ?? []), stopOf(s)]);
    }
    type Q = AccountCard['queue'] & { next: number | null; last: number | null };
    const qBy = new Map<string, Q>();
    for (const p of pubs) {
      const q = qBy.get(p.account_id) ?? { waiting: 0, running: 0, shared7d: 0, unclear: 0, rejected7d: 0, next: null, last: null };
      const st = p.state as string; const upd = (p.updated_at as Date).getTime();
      if ((QUEUE_BUCKETS.waiting as readonly string[]).includes(st)) {
        q.waiting++;
        const due = typeof p.due === 'string' ? Date.parse(p.due) : NaN;
        if (Number.isFinite(due) && (q.next === null || due < q.next)) q.next = due;
      } else if ((QUEUE_BUCKETS.running as readonly string[]).includes(st)) q.running++;
      else if ((QUEUE_BUCKETS.shared as readonly string[]).includes(st)) {
        const at = (p.verified_at as Date | null)?.getTime() ?? upd;
        if (at >= d7.getTime()) q.shared7d++;
        if (q.last === null || at > q.last) q.last = at;
      } else if ((QUEUE_BUCKETS.unclear as readonly string[]).includes(st) || p.open_quarantine) q.unclear++;
      else if (st === 'REJECTED' && upd >= d7.getTime()) q.rejected7d++;
      qBy.set(p.account_id, q);
    }

    const warm = await warmupView(c, accounts.map(a => a.id as string), now);   // ADR-029: one batched read, same transaction
    const cards: AccountCard[] = [];
    for (const a of accounts) {
      const q = qBy.get(a.id) ?? { waiting: 0, running: 0, shared7d: 0, unclear: 0, rejected7d: 0, next: null, last: null };
      const st = [...globalStops, ...(brandStops.get(a.brand_id) ?? []), ...(acctStops.get(a.id) ?? [])];
      const health = a.h_state ? { state: a.h_state as string, checkedAt: (a.h_checked as Date).toISOString(), problems: (Array.isArray(a.h_problems) ? a.h_problems : []).map(String).slice(0, 10) } : null;
      const restrictionEvents14d = restrBy.get(a.id) ?? 0;
      const ar = await accountReadiness(c, a.id, now);
      const drift = (Array.isArray(a.scope_drift) ? a.scope_drift : []).map(String).slice(0, 10);
      const expiresAt = (a.token_expires_at as Date | null) ?? null;
      const authNotes: string[] = [];
      if (!a.has_token) authNotes.push('no_credential_ref');
      else if (expiresAt && expiresAt.getTime() <= now.getTime()) authNotes.push('token_expired');
      else if (expiresAt && expiresAt.getTime() - now.getTime() < 72 * 3_600_000) authNotes.push('token_expires_soon');
      if (drift.length) authNotes.push('scope_drift');
      cards.push({
        warmup: warm.get(a.id) ?? null,
        id: a.id, brandId: a.brand_id, platform: a.platform, handle: a.display_handle, country: a.legal_country,
        status: a.status, challengeOpen: a.challenge_open, stops: st,
        activation: { status: a.status, stage: a.status === 'ACTIVE' ? 'active' : LOST_STATES.has(a.status) ? 'lost' : SETUP_STATES.has(a.status) ? 'setup' : 'unknown', challengeOpen: a.challenge_open },
        authorization: { state: !a.has_token ? 'missing' : authNotes.length ? 'attention' : 'ok', hasCredential: a.has_token, permissionEpoch: a.permission_epoch,
          tokenExpiresAt: expiresAt ? expiresAt.toISOString() : null, scopeDrift: drift, notes: authNotes },
        eligibility: { decision: ar.decision, eligible: ar.decision === 'READY', findings: ar.findings },
        queue: { waiting: q.waiting, running: q.running, shared7d: q.shared7d, unclear: q.unclear, rejected7d: q.rejected7d },
        nextDueAt: q.next === null ? null : new Date(q.next).toISOString(),
        lastSharedAt: q.last === null ? null : new Date(q.last).toISOString(),
        health, restrictionEvents14d,
        score: scoreAccount({
          status: a.status, challengeOpen: a.challenge_open,
          health: a.h_state ? { state: a.h_state, checkedAt: a.h_checked } : null,
          tokenExpiresAt: a.token_expires_at ?? null, restrictionEvents14d, unclearOutcomes: q.unclear, now,
        }),
      });
    }

    const waitBy = new Map<string, Record<string, number>>();
    for (const w of waits) waitBy.set(w.brand_id, { ...(waitBy.get(w.brand_id) ?? {}), [w.state]: w.n });
    const sum = (f: (x: AccountCard) => number) => cards.reduce((s, x) => s + f(x), 0);
    return {
      generatedAt: now.toISOString(),
      scope: { tenantWide: !scope.brandId },
      brands: brands.map(b => ({ id: b.id, slug: b.slug, name: b.name, status: b.status, timezone: b.timezone, isReference: b.is_reference === true,
        waits: waitBy.get(b.id) ?? {}, stopped: globalStops.length > 0 || (brandStops.get(b.id)?.length ?? 0) > 0 })),
      accounts: cards,
      totals: {
        accounts: cards.length, eligible: cards.filter(x => x.eligibility.eligible).length, stopped: cards.filter(x => x.stops.length).length,
        critical: cards.filter(x => x.score.band === 'critical').length, unclear: sum(x => x.queue.unclear),
        waiting: sum(x => x.queue.waiting), running: sum(x => x.queue.running), shared7d: sum(x => x.queue.shared7d),
      },
    };
  });
}
