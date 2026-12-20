/**
 * `analytics_collect` (tenant job, scheduled): fixed-age snapshots (1 h / 24 h / 48 h / 72 h / 7 d after `verified_at`) for every verified publication,
 * read through the platform insight reader with THAT publication's account token. Written to oge.post_snapshots with the provider metric definition
 * (`…@age=24h` suffix = the fixed-age bucket; also the dedupe key) — null ≠ 0 (absent metric → NULL + reason).
 *  - `external_id` = publication.remote_id and the metric is literally `views` (what experiments.outcomes() joins on).
 *  - A bucket is read only while `now - (verified_at+age) ≤ tolerance` (default 6 h; the experiment window is ±12 h); later it is recorded ONCE as
 *    `collection_window_missed` (NULL) — a late reading is never passed off as the fixed-age value.
 *  - Provider calls go through the circuit breaker; an auth failure moves the account to RECONNECT (+ human task) instead of hammering the provider.
 */
import { withScope } from '../../infrastructure/database/db.js';
import type { InsightReader } from '../../engines/analytics/insight-types.js';
import { InsightError } from '../../engines/analytics/insight-types.js';
import { parseCanonical } from '../../engines/publishing-engine/manifest.js';
import type { SecretStore } from './publish-routing.js';
import { reconnectAccount, type CircuitBreaker } from './diagnosis.js';
import type { Handler, Schedule } from './runner.js';

export const FIXED_AGES_H = [1, 24, 48, 72, 168] as const;
export interface AnalyticsDeps { readers: Partial<Record<string, InsightReader>>; secrets: SecretStore; clock?: () => Date; breaker?: CircuitBreaker; toleranceMs?: number; ages?: readonly number[]; limit?: number }

export function analyticsHandlers(d: AnalyticsDeps): { handlers: Record<string, Handler>; schedules: Schedule[] } {
  const clock = d.clock ?? (() => new Date()); const ages = d.ages ?? FIXED_AGES_H; const tolMax = d.toleranceMs ?? 6 * 3_600_000; const tolFor = (ageH: number) => Math.min(tolMax, Math.max(30 * 60_000, ageH * 0.25 * 3_600_000));   // a reading may be at most 25 % of the age late (≥30 min): a 7 h-old read is never stored as 'age=1h'
  const analytics_collect: Handler = async ({ pool, lease }) => {
    const T = { tenantId: lease.tenantId }; const now = clock();
    const pubs = (await withScope(pool, T, c => c.query(`SELECT p.id, p.brand_id, p.remote_id, p.verified_at, m.canonical FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id
        WHERE p.state='PUBLIC_VERIFIED' AND p.verified_at IS NOT NULL AND p.remote_id IS NOT NULL AND p.verified_at > $1
          AND (SELECT count(DISTINCT substring(s.metric_definition from '@age=([0-9]+)h')) FROM oge.post_snapshots s WHERE s.external_id=p.remote_id AND s.metric_definition LIKE '%@age=%') < $3
        ORDER BY p.verified_at DESC LIMIT $2`, [new Date(now.getTime() - 30 * 86_400_000), d.limit ?? 300, ages.length]))).rows;
    const out = { read: 0, snapshots: 0, missed: 0, skipped: 0, noReader: 0, errors: {} as Record<string, number>, reconnect: [] as string[] };
    for (const p of pubs) {
      let m; try { m = parseCanonical(p.canonical).manifest; } catch { out.skipped++; continue; }
      const v = new Date(p.verified_at).getTime(); const reader = d.readers[m.platform];
      const done = new Set((await withScope(pool, T, c => c.query(`SELECT DISTINCT substring(metric_definition from '@age=([0-9]+)h') AS a FROM oge.post_snapshots WHERE platform=$1 AND external_id=$2 AND metric_definition LIKE '%@age=%'`, [m.platform, p.remote_id]))).rows.map(r => Number(r.a)));
      for (const age of ages) {
        if (done.has(age)) continue; const target = v + age * 3_600_000; if (now.getTime() < target) continue;
        if (now.getTime() - target > tolFor(age)) {                                   // too late to be the fixed-age value: record the gap once
          await withScope(pool, T, c => c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value, null_reason) VALUES ($1,$2,$3,$4,'views',$5,NULL,'collection_window_missed') ON CONFLICT DO NOTHING`,
            [lease.tenantId, m.platform, p.remote_id, new Date(target), `${m.platform}:views:age_marker@age=${age}h`]));
          out.missed++; continue;
        }
        if (!reader) { out.noReader++; continue; }
        const acct = (await withScope(pool, T, c => c.query(`SELECT id, status, token_ref FROM oge.account_registry WHERE id=$1`, [m.accountId]))).rows[0];
        if (!acct || acct.status !== 'ACTIVE' || !acct.token_ref) { out.skipped++; continue; }
        if (d.breaker) { const a = await d.breaker.admit(reader.provider); if (!a.allow) { out.skipped++; continue; } }
        try {
          const token = await d.secrets.read(acct.token_ref);
          const snaps = await reader.read(token, p.remote_id); out.read++; if (d.breaker) await d.breaker.recordSuccess(reader.provider);
          for (const s of snaps) out.snapshots += (await withScope(pool, T, c => c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value, null_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
            [lease.tenantId, m.platform, p.remote_id, now, s.metric, `${s.definition}@age=${age}h`, s.value, s.value === null ? (s.nullReason ?? 'not_exposed') : null]))).rowCount ?? 0;
        } catch (e) {
          const k = e instanceof InsightError ? e.klass : 'unknown'; out.errors[k] = (out.errors[k] ?? 0) + 1;
          if (e instanceof InsightError && (e.klass === 'auth' || e.klass === 'permission')) { await reconnectAccount(pool, lease.tenantId, p.brand_id, acct.id, `insights ${e.klass}: ${e.message}`, lease.jobId); out.reconnect.push(acct.id); break; }
          if (d.breaker && (k === 'transient' || k === 'unknown')) await d.breaker.recordFailure(reader.provider, `insights ${k}`);
          if (d.breaker && k === 'rate_limit') await d.breaker.backoff(reader.provider, (e as InsightError).retryAfterMs ?? 15 * 60_000);
          if (k === 'transient' || k === 'rate_limit') break;                // provider-wide trouble: stop this publication's ages, next tick retries (still inside tolerance)
        }
      }
    }
    return { ok: true, result: out };
  };
  analytics_collect.tenantOnly = true;
  return { handlers: { analytics_collect }, schedules: [{ name: 'analytics-15m', everyMs: 15 * 60_000, kind: 'analytics_collect', operation: 'analytics.collect', autonomyClass: 'A1' }] };
}
