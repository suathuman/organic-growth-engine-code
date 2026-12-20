/**
 * Command Wall (ADR-023): explainable account health score. PURE: no I/O, no clock (the caller passes `now`).
 *
 * The score is ADVISORY. It summarises states the runtime already enforces (account status, open challenge, active stops,
 * ambiguous publication outcomes) plus signals the runtime records (health probe, restriction transitions) into one
 * 0–100 figure with every deduction listed, so an operator can see WHY a card is amber or red. It never gates anything:
 * the gates stay in preflight (engines/publishing-engine/preflight.ts) and the lifecycle state machine.
 *
 * Mechanism learned (not copied) from a competitor's public description: "a verification / restriction screen seen in
 * the last 14 days costs 25 points, at most 50" (docs/research/organikflow-analysis-2026-12-01.md §1).
 */

export type AccountStatus =
  | 'ACCOUNT_INTENT' | 'ASSETS_PREPARED' | 'ROUTE_SELECTED' | 'SETUP_IN_PROGRESS' | 'WAIT_VERIFICATION' | 'WAIT_USER'
  | 'UNKNOWN_CREATION' | 'EXISTING_ACCOUNT_FOUND' | 'OWNERSHIP_READBACK' | 'OAUTH_CONNECTED' | 'PROFILE_VERIFIED'
  | 'READY_FOR_PILOT' | 'ACTIVE' | 'RECONNECT' | 'REVOKED' | 'SUSPENDED' | 'BLOCKED_POLICY' | 'CONFLICT';

/** States in which the account has lost (or never had) publishing authority. */
export const LOST_STATES: ReadonlySet<string> = new Set(['RECONNECT', 'REVOKED', 'SUSPENDED', 'BLOCKED_POLICY', 'CONFLICT']);
/** States of an account that is still being set up (not yet publishable, but nothing is wrong). */
export const SETUP_STATES: ReadonlySet<string> = new Set(['ACCOUNT_INTENT', 'ASSETS_PREPARED', 'ROUTE_SELECTED', 'SETUP_IN_PROGRESS', 'WAIT_VERIFICATION',
  'WAIT_USER', 'UNKNOWN_CREATION', 'EXISTING_ACCOUNT_FOUND', 'OWNERSHIP_READBACK', 'OAUTH_CONNECTED', 'PROFILE_VERIFIED', 'READY_FOR_PILOT']);

export interface ScoreInput {
  status: string;
  challengeOpen: boolean;
  /** Last health probe (oge.account_health) or null when the account was never probed. */
  health: { state: 'healthy' | 'degraded' | 'lost'; checkedAt: Date } | null;
  tokenExpiresAt: Date | null;
  /** Transitions into SUSPENDED / BLOCKED_POLICY in the last 14 days (audit `account.transition`). */
  restrictionEvents14d: number;
  /** Publications whose external effect is ambiguous: UNKNOWN_REMOTE, CANCEL_UNCERTAIN, QUARANTINED without a resolution. */
  unclearOutcomes: number;
  now: Date;
}

export interface Deduction { code: string; points: number; text: string }
export type Band = 'good' | 'watch' | 'critical';
export interface ScoreResult { score: number; band: Band; deductions: Deduction[] }

export const RULES = {
  restrictionEach: 25, restrictionMax: 50,
  unclearEach: 15, unclearMax: 30,
  lost: 60, setup: 30, challenge: 25,
  healthDegraded: 20, healthLost: 50, healthStale: 10, healthStaleMs: 48 * 3_600_000,
  tokenSoon: 10, tokenSoonMs: 72 * 3_600_000,
  bandGood: 75, bandWatch: 45,
} as const;

const count = (n: number) => (Number.isSafeInteger(n) && n > 0 ? n : 0);

export function scoreAccount(i: ScoreInput): ScoreResult {
  const d: Deduction[] = [];
  const add = (code: string, points: number, text: string) => { if (points > 0) d.push({ code, points, text }); };

  if (LOST_STATES.has(i.status)) add('status_lost', RULES.lost, `Hesap yetkisi yok (${i.status})`);
  else if (SETUP_STATES.has(i.status)) add('status_setup', RULES.setup, `Kurulum sürüyor (${i.status})`);
  else if (i.status !== 'ACTIVE') add('status_unknown', RULES.lost, `Bilinmeyen durum (${i.status})`);

  if (i.challengeOpen) add('challenge_open', RULES.challenge, 'Platform doğrulaması açık');

  const r = count(i.restrictionEvents14d);
  if (r) add('restrictions_14d', Math.min(RULES.restrictionMax, r * RULES.restrictionEach), `Son 14 günde ${r} kısıtlama`);

  const u = count(i.unclearOutcomes);
  if (u) add('unclear_outcomes', Math.min(RULES.unclearMax, u * RULES.unclearEach), `${u} paylaşımın sonucu belirsiz`);

  if (!i.health) add('health_never_checked', RULES.healthStale, 'Sağlık kontrolü hiç yapılmadı');
  else {
    if (i.health.state === 'lost') add('health_lost', RULES.healthLost, 'Sağlık kontrolü: bağlantı kayıp');
    else if (i.health.state === 'degraded') add('health_degraded', RULES.healthDegraded, 'Sağlık kontrolü: sorunlu');
    if (i.now.getTime() - i.health.checkedAt.getTime() > RULES.healthStaleMs) add('health_stale', RULES.healthStale, 'Sağlık kontrolü 48 saatten eski');
  }

  if (i.tokenExpiresAt) {
    const left = i.tokenExpiresAt.getTime() - i.now.getTime();
    if (left <= RULES.tokenSoonMs) add('token_expiring', RULES.tokenSoon, left <= 0 ? 'Erişim anahtarının süresi doldu' : 'Erişim anahtarı 72 saat içinde doluyor');
  }

  const score = Math.max(0, 100 - d.reduce((s, x) => s + x.points, 0));
  const band: Band = score >= RULES.bandGood ? 'good' : score >= RULES.bandWatch ? 'watch' : 'critical';
  return { score, band, deductions: d.sort((a, b) => b.points - a.points || a.code.localeCompare(b.code)) };
}
