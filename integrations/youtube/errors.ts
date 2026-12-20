/**
 * YouTube error classification (contract §3.8 reasons). The JSON error ENVELOPE is UNVERIFIED (§3 UNVERIFIED list): we read the
 * Google-standard `error.errors[0].reason` when present and otherwise classify by HTTP status only. Unknown ⇒ 'unknown' (never retried blind).
 */
import type { HttpResponse } from './http.js';
import { nextQuotaResetMs } from './quota.js';

export type YtClass = 'quota' | 'channel_cap' | 'rate_limit' | 'auth' | 'permission' | 'policy' | 'invalid' | 'forbidden' | 'transient' | 'not_found' | 'unknown';
export interface YtError { klass: YtClass; retryable: boolean; status: number; reason: string | null; retryAfterMs?: number }

export const reasonOf = (r: HttpResponse): string | null => {
  const e = (r.json as { error?: { errors?: { reason?: unknown }[]; status?: unknown } } | null)?.error;
  const x = e?.errors?.[0]?.reason; return typeof x === 'string' ? x : null;
};
export function classifyYtError(r: HttpResponse, now: () => number = Date.now): YtError | null {
  if (r.status >= 200 && r.status < 300) return null;
  const reason = reasonOf(r), s = r.status;
  const ra = /^\d+$/.test(r.headers['retry-after'] ?? '') ? Number(r.headers['retry-after']) * 1000 : undefined;
  const base = { status: s, reason, ...(ra !== undefined && { retryAfterMs: ra }) };
  if (s === 403 && reason === 'quotaExceeded') return { klass: 'quota', retryable: true, ...base, retryAfterMs: Math.max(60_000, nextQuotaResetMs(now()) - now()) };
  if (s === 400 && reason === 'uploadLimitExceeded') return { klass: 'channel_cap', retryable: true, ...base, retryAfterMs: 6 * 3600_000 };
  if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || s === 429) return { klass: 'rate_limit', retryable: true, ...base, retryAfterMs: ra ?? 60_000 };
  if (s === 401) return { klass: 'auth', retryable: false, ...base };
  if (s === 403 && (reason === 'insufficientPermissions' || reason === 'ineligibleAccount')) return { klass: 'permission', retryable: false, ...base };
  if (s === 403 && (reason === 'authenticatedUserAccountSuspended' || reason === 'authenticatedUserAccountClosed' || reason === 'channelSuspended')) return { klass: 'policy', retryable: false, ...base };
  if (s === 403 && (reason === 'forbidden' || reason === 'forbiddenPrivacySetting' || reason === 'forbiddenLicenseSetting' || reason === 'commentsDisabled')) return { klass: 'forbidden', retryable: false, ...base };
  if (s === 404) return { klass: 'not_found', retryable: false, ...base };
  if (s === 400) return { klass: 'invalid', retryable: false, ...base };
  if (s >= 500) return { klass: 'transient', retryable: true, ...base };
  return { klass: 'unknown', retryable: false, ...base };
}
