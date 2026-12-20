/** Scheduled retrieval: per account, poll recent posts' comments through the platform adapter -> ingest. Resumable (cursor), rate-limit and auth aware. */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { AdapterError, type CommunityAdapter } from './platform.js';
import { ingestEvents, USABLE_ACCOUNT, type IngestStats } from './ingest.js';
import type { Platform } from './types.js';

export interface PollDeps { adapterFor(a: { platform: Platform; accountRef: string; accountId: string; tokenRef: string | null }): CommunityAdapter | null; pepper: string; now?: () => Date; maxScopes?: number; maxPages?: number; pageSize?: number }
export interface PollStats extends IngestStats { scopesPolled: number; rateLimited: number; authFailed: number; errors: number; retryAfterMs: number | null }

export async function pollBrand(pool: Pool, scope: { tenantId: string; brandId: string }, deps: PollDeps): Promise<PollStats> {
  const now = (deps.now ?? (() => new Date()))();
  const agg: PollStats = { inserted: 0, duplicates: 0, quarantined: 0, removed: 0, own: 0, edited: 0, ignoredDuplicateContent: 0, scopesPolled: 0, rateLimited: 0, authFailed: 0, errors: 0, retryAfterMs: null };
  const accounts = (await withScope(pool, scope, c => c.query(`SELECT id, platform, provider_subject_id, token_ref FROM oge.account_registry WHERE brand_id=$1 AND status = ANY($2) ORDER BY id`, [scope.brandId, USABLE_ACCOUNT]))).rows;
  for (const a of accounts) {
    const adapter = deps.adapterFor({ platform: a.platform, accountRef: a.provider_subject_id, accountId: a.id, tokenRef: a.token_ref }); if (!adapter) continue;
    try {   // discover posts to watch (idempotent registration)
      const scopes = await adapter.listScopes({ accountRef: a.provider_subject_id, limit: deps.maxScopes ?? 10 });
      await withScope(pool, scope, async c => { for (const s of scopes) await c.query(`INSERT INTO oge.community_poll_state(tenant_id, brand_id, account_id, scope_ref) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, a.id, s]); });
    } catch (e) { if (!noteFailure(agg, e)) agg.errors++; if (e instanceof AdapterError && (e.klass === 'rate_limit' || e.klass === 'auth')) continue; }
    if (a.platform === 'youtube' || a.platform === 'tiktok') {   // these adapters list no scopes (YouTube: channel-wide listing is quota-expensive; TikTok Business: no list endpoint is used): the videos THIS account published and verified are its scopes (DB-sourced, brand-scoped, idempotent). G4: for TikTok remote_id IS the video id (reconcile swaps the share_id for it)
      const vids = (await withScope(pool, scope, c => c.query(`SELECT p.remote_id FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id WHERE m.canonical::jsonb->>'accountId'=$1 AND p.state IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED') AND p.remote_id IS NOT NULL ORDER BY p.verified_at DESC NULLS LAST LIMIT $2`, [a.id, deps.maxScopes ?? 10]))).rows;
      if (vids.length) await withScope(pool, scope, async c => { for (const v of vids) await c.query(`INSERT INTO oge.community_poll_state(tenant_id, brand_id, account_id, scope_ref) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, a.id, v.remote_id]); });
    }
    const due = (await withScope(pool, scope, c => c.query(`SELECT id, scope_ref, cursor, consecutive_failures FROM oge.community_poll_state WHERE account_id=$1 AND (retry_after IS NULL OR retry_after <= $2) ORDER BY last_polled_at NULLS FIRST LIMIT $3`, [a.id, now, deps.maxScopes ?? 10]))).rows;
    for (const s of due) {
      let cursor: string | null = s.cursor; let pages = 0;
      try {
        for (; pages < (deps.maxPages ?? 5); pages++) {
          const r = await adapter.poll({ accountRef: a.provider_subject_id, scopeRef: s.scope_ref, cursor, limit: deps.pageSize ?? 50 });
          const st = await ingestEvents(pool, scope, r.events, { pepper: deps.pepper, now: () => now });
          for (const k of ['inserted', 'duplicates', 'quarantined', 'removed', 'own', 'edited', 'ignoredDuplicateContent'] as const) agg[k] += st[k];
          cursor = r.hasMore ? r.nextCursor : null;
          await withScope(pool, scope, c => c.query(`UPDATE oge.community_poll_state SET cursor=$2 WHERE id=$1`, [s.id, cursor]));   // checkpoint: a failure on a later page resumes here
          if (!r.hasMore) break;
        }
        agg.scopesPolled++;
        await withScope(pool, scope, c => c.query(`UPDATE oge.community_poll_state SET cursor=$2, last_polled_at=$3, consecutive_failures=0, last_error=NULL, retry_after=NULL WHERE id=$1`, [s.id, cursor, now]));
      } catch (e) {
        const ra = e instanceof AdapterError ? (e.retryAfterMs ?? (e.klass === 'auth' ? 3_600_000 : 60_000)) : 60_000;
        if (!noteFailure(agg, e)) agg.errors++;
        agg.retryAfterMs = Math.max(agg.retryAfterMs ?? 0, ra);
        await withScope(pool, scope, c => c.query(`UPDATE oge.community_poll_state SET consecutive_failures=consecutive_failures+1, last_error=$2, retry_after=$3::timestamptz + ($4 || ' milliseconds')::interval, last_polled_at=$3 WHERE id=$1`, [s.id, String((e as Error).message).slice(0, 200), now, String(ra)]));
      }
    }
  }
  return agg;
}
function noteFailure(a: PollStats, e: unknown): boolean {
  if (e instanceof AdapterError) { if (e.klass === 'rate_limit') { a.rateLimited++; a.retryAfterMs = Math.max(a.retryAfterMs ?? 0, e.retryAfterMs ?? 60_000); return true; } if (e.klass === 'auth') { a.authFailed++; return true; } }
  return false;
}
