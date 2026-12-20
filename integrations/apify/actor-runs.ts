/**
 * Apify Intelligence Hub adapter (spec §7). Status: DOC_VERIFIED contract (Apify API v2 docs), NOT live-tested —
 * no Apify token is configured (blocker B1). Every run requires an existing budget reservation and hard limits.
 *
 * Flow: plan (persist input hash + reservation) → start run → poll to terminal → paginate dataset with checkpoint →
 * validate/normalize each item (null ≠ 0, unknown fields quarantined) → raw_records + post_snapshots + inventory.
 */
import type { Platform } from '../../engines/publishing-engine/platforms.js';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';
import { sha256Hex } from '../../engines/orchestrator/tasks.js';

export const APIFY_BASE = 'https://api.apify.com/v2';
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED']);

export interface RunLimits { maxItems: number; maxTotalChargeUsd: number; timeoutSecs: number; memoryMbytes: number }
export interface ApifyHttp { request(method: 'GET' | 'POST', url: string, body?: unknown): Promise<{ status: number; json: unknown; headers: Record<string, string> }> }

/** Real HTTP transport (token from Keychain is injected by caller; never logged). Outbound URL allowlist enforced. */
export function fetchTransport(token: string): ApifyHttp {
  return {
    async request(method, url, body) {
      const chk = checkOutboundUrl(url, { allowlist: ['api.apify.com'] });
      if (!chk.ok) throw new Error(`blocked outbound url: ${chk.reason}`);
      const r = await fetch(url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(60_000) });
      const text = await r.text();
      return { status: r.status, json: text ? JSON.parse(text) : null, headers: Object.fromEntries(r.headers.entries()) };
    },
  };
}

export function validateLimits(l: RunLimits): string | null {
  if (!Number.isSafeInteger(l.maxItems) || l.maxItems < 1 || l.maxItems > 10_000) return 'maxItems out of range';
  if (typeof l.maxTotalChargeUsd !== 'number' || !Number.isFinite(l.maxTotalChargeUsd) || l.maxTotalChargeUsd <= 0 || l.maxTotalChargeUsd > 50) return 'maxTotalChargeUsd out of range';
  if (!Number.isSafeInteger(l.timeoutSecs) || l.timeoutSecs < 30 || l.timeoutSecs > 3600) return 'timeoutSecs out of range';
  if (![128, 256, 512, 1024, 2048, 4096].includes(l.memoryMbytes)) return 'memoryMbytes invalid';
  return null;
}

export function runUrl(actorId: string, l: RunLimits, build?: string): string {
  if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(actorId)) throw new Error('invalid actor id');
  const q = new URLSearchParams({ timeout: String(l.timeoutSecs), memory: String(l.memoryMbytes), maxItems: String(l.maxItems), maxTotalChargeUsd: String(l.maxTotalChargeUsd), ...(build && { build }) });
  return `${APIFY_BASE}/acts/${actorId.replace('/', '~')}/runs?${q}`;
}

/** Persist the plan before any network call. Requires a RESERVED budget reservation (spec §4.2). */
export async function planRun(pool: Pool, scope: Scope, p: { actorRegistryId: string; input: unknown; limits: RunLimits; budgetReservationId: string }): Promise<string> {
  const err = validateLimits(p.limits); if (err) throw new Error(err);
  const inputText = canonicalJson(p.input);
  return withScope(pool, scope, async c => {
    const r = (await c.query(`SELECT state FROM oge.budget_reservations WHERE id=$1`, [p.budgetReservationId])).rows[0];
    if (!r || r.state !== 'RESERVED') throw new Error('apify run requires an active budget reservation');
    const ar = (await c.query(`SELECT status, pricing_model FROM oge.actor_registry WHERE id=$1`, [p.actorRegistryId])).rows[0];
    if (!ar) throw new Error('actor not registered');
    if (ar.pricing_model === 'unknown') throw new Error('actor pricing model unknown — hold (spec §4.2)');
    return (await c.query(`INSERT INTO oge.actor_runs(tenant_id, brand_id, actor_registry_id, input_sha256, input, budget_reservation_id, status)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6,'PLANNED') RETURNING id`, [scope.tenantId, scope.brandId ?? null, p.actorRegistryId, sha256Hex(inputText), inputText, p.budgetReservationId])).rows[0].id;
  });
}

/** Normalized reel/short record. Field mapping is per-actor and versioned; unknown/invalid → quarantine, never guess. */
export interface NormalizedPost {
  platform: Platform; externalId: string; url: string | null; publishedAt: string | null;
  durationMs: number | null; caption: string | null;
  metrics: Record<'views' | 'likes' | 'comments', { value: number | null; nullReason: string | null }> & Record<string, { value: number | null; nullReason: string | null }>;   // extra metrics (shares, saves) allowed
}
export type ItemResult = { ok: true; post: NormalizedPost } | { ok: false; reason: string };

const nonNeg = (v: unknown): { value: number | null; nullReason: string | null } | 'invalid' => {
  if (v === null || v === undefined) return { value: null, nullReason: 'not_exposed' };
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return 'invalid';
  return { value: v, nullReason: null };
};

/**
 * Mapping for apify/instagram-reel-scraper — field names are a FIXTURE ASSUMPTION until verified against a real
 * dataset sample (T01). Mapping version is recorded with each snapshot as metric_definition.
 */
export const IG_REEL_MAPPING_VERSION = 'apify/instagram-reel-scraper@mapping-v0-unverified';
export function normalizeInstagramReel(item: unknown): ItemResult {
  if (typeof item !== 'object' || item === null) return { ok: false, reason: 'not_object' };
  const o = item as Record<string, unknown>;
  const id = o.shortCode ?? o.id;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{5,64}$/.test(id)) return { ok: false, reason: 'missing_external_id' };
  const views = nonNeg(o.videoPlayCount ?? o.videoViewCount), likes = nonNeg(o.likesCount), comments = nonNeg(o.commentsCount);
  if (views === 'invalid' || likes === 'invalid' || comments === 'invalid') return { ok: false, reason: 'invalid_metric' };
  const dur = o.videoDuration;
  if (dur !== undefined && dur !== null && (typeof dur !== 'number' || !Number.isFinite(dur) || dur <= 0)) return { ok: false, reason: 'invalid_duration' };
  const ts = o.timestamp;
  if (ts !== undefined && ts !== null && (typeof ts !== 'string' || !Number.isFinite(Date.parse(ts)))) return { ok: false, reason: 'invalid_timestamp' };
  const url = typeof o.url === 'string' && /^https:\/\/www\.instagram\.com\//.test(o.url) ? o.url : null;
  return { ok: true, post: { platform: 'instagram', externalId: id, url, publishedAt: (ts as string | undefined) ?? null,
    durationMs: typeof dur === 'number' ? Math.round(dur * 1000) : null, caption: typeof o.caption === 'string' ? o.caption.slice(0, 5000) : null,
    metrics: { views, likes, comments } } };
}

/**
 * Mapping for apify/facebook-reels-scraper (Store id 5CvjfVGyTzrrG3sWx; pay-per-event "from $3.16 / 1,000 reels" as read
 * 2026-11-28, docs/research/facebook-graph-api.md). Field names from the actor's README — FIXTURE ASSUMPTION until checked on a
 * real dataset (T01-FB). `playCountRounded` is a ROUNDED display value: stored under its own metric definition, never mixed
 * with exact counts. Public pages only; no login. Not authorized to run until B1 (token + budget + approval).
 */
export const FB_REEL_MAPPING_VERSION = 'apify/facebook-reels-scraper@mapping-v0-unverified';
export function normalizeFacebookReel(item: unknown): ItemResult {
  if (typeof item !== 'object' || item === null) return { ok: false, reason: 'not_object' };
  const o = item as Record<string, unknown>;
  const id = o.post_id ?? o.postId ?? o.id;
  if (typeof id !== 'string' || !/^[0-9]{5,25}$/.test(id)) return { ok: false, reason: 'missing_external_id' };
  const rounded = o.playCountRounded;
  if (rounded !== undefined && rounded !== null && (typeof rounded !== 'number' || !Number.isSafeInteger(rounded) || rounded < 0)) return { ok: false, reason: 'invalid_metric' };
  const dur = o.playable_duration_in_ms;
  if (dur !== undefined && dur !== null && (typeof dur !== 'number' || !Number.isSafeInteger(dur) || dur <= 0)) return { ok: false, reason: 'invalid_duration' };
  const ct = o.creation_time;   // unix seconds per README
  if (ct !== undefined && ct !== null && (typeof ct !== 'number' || !Number.isFinite(ct) || ct <= 0)) return { ok: false, reason: 'invalid_timestamp' };
  const url = typeof o.url === 'string' && /^https:\/\/(www\.)?facebook\.com\//.test(o.url) ? o.url : null;
  return { ok: true, post: { platform: 'facebook', externalId: id, url, publishedAt: typeof ct === 'number' ? new Date(ct * 1000).toISOString() : null,
    durationMs: typeof dur === 'number' ? dur : null, caption: typeof o.text === 'string' ? o.text.slice(0, 5000) : null,
    // exact views/likes/comments are not exposed by this actor's reel output → NULL with reason (never 0); rounded plays kept separately
    metrics: { views: rounded === undefined || rounded === null ? { value: null, nullReason: 'not_exposed' } : { value: null, nullReason: `rounded_only:${rounded}` },
      likes: { value: null, nullReason: 'not_exposed' }, comments: { value: null, nullReason: 'not_exposed' } } } };
}

/**
 * Ingest one dataset page idempotently. Same (run, external id, content hash) is deduped; same external id with
 * conflicting snapshot at the same observation time is rejected by the unique constraint and counted as quarantined.
 */
export async function ingestPage(pool: Pool, scope: Scope, p: { actorRunId: string; items: unknown[]; observedAt: Date; cutoffAt: Date; offset: number; total: number | null; referenceBrandId: string | null; normalize?: (item: unknown) => ItemResult; mappingVersion?: string;
  /** research pipeline (0023): provenance per raw record — Actor build, dataset item index (offset + position) and fetch time */
  provenance?: { build: string | null; fetchedAt: Date } }) {
  // 0004 / review #14b: a brand-narrowed session may only write research rows of its own brand; competitor (reference)
  // and tenant-wide research is ingested by a tenant session.
  if (scope.brandId && p.referenceBrandId !== scope.brandId) throw new Error('research rows must belong to the session brand; use a tenant session for reference research');
  return withScope(pool, scope, async c => {
    let valid = 0, quarantined = 0, dup = 0;
    for (const [pos, item] of p.items.entries()) {
      const body = canonicalJson(item ?? null); const hash = sha256Hex(body);
      const n = (p.normalize ?? normalizeInstagramReel)(item);
      if (!n.ok) { quarantined++; continue; }
      const post = n.post;
      const ins = await c.query(`INSERT INTO oge.raw_records(tenant_id, actor_run_id, platform, external_id, content_sha256, body, retrieved_at, source_url, build, dataset_item_index, fetched_at)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`, [scope.tenantId, p.actorRunId, post.platform, post.externalId, hash, body, p.observedAt, post.url,
        p.provenance?.build ?? null, p.provenance ? p.offset + pos : null, p.provenance?.fetchedAt ?? null]);
      if (!ins.rowCount) { dup++; continue; }
      await c.query(`INSERT INTO oge.research_inventory(tenant_id, brand_id, platform, external_id, source_url, cutoff_at, coverage_status, duration_ms, published_at)
        VALUES ($1,$2,$3,$4,$5,$6,'METADATA_ONLY',$7,$8) ON CONFLICT (tenant_id, platform, external_id, cutoff_at) DO NOTHING`,
        [scope.tenantId, p.referenceBrandId, post.platform, post.externalId, post.url, p.cutoffAt, post.durationMs, post.publishedAt]);
      for (const [metric, m] of Object.entries(post.metrics)) {
        await c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value, null_reason, actor_run_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, [scope.tenantId, post.platform, post.externalId, p.observedAt, metric, p.mappingVersion ?? IG_REEL_MAPPING_VERSION, m.value, m.nullReason, p.actorRunId]);
      }
      valid++;
    }
    const seen = p.offset + p.items.length;
    const complete = p.total !== null && seen >= p.total;
    await c.query(`UPDATE oge.actor_runs SET items_seen=items_seen+$2, items_valid=items_valid+$3, items_quarantined=items_quarantined+$4,
      pagination_checkpoint=$5::jsonb, inventory_complete=$6 WHERE id=$1`, [p.actorRunId, p.items.length, valid, quarantined, JSON.stringify({ offset: seen, total: p.total }), complete]);
    return { valid, quarantined, duplicates: dup, complete };
  });
}

/** Poll a run to a terminal state with bounded attempts; network errors leave status UNKNOWN_REMOTE (no resubmit). */
export async function pollRun(http: ApifyHttp, runId: string, opts: { maxPolls: number; sleep: (ms: number) => Promise<void> }): Promise<{ status: string; datasetId: string | null }> {
  for (let i = 0; i < opts.maxPolls; i++) {
    let r; try { r = await http.request('GET', `${APIFY_BASE}/actor-runs/${encodeURIComponent(runId)}`); } catch { return { status: 'UNKNOWN_REMOTE', datasetId: null }; }
    if (r.status === 429) { await opts.sleep(Math.min(60_000, Number(r.headers['retry-after'] ?? 5) * 1000)); continue; }
    if (r.status !== 200) return { status: 'UNKNOWN_REMOTE', datasetId: null };
    const d = (r.json as { data?: { status?: string; defaultDatasetId?: string } })?.data;
    if (d?.status && TERMINAL.has(d.status)) return { status: d.status, datasetId: d.defaultDatasetId ?? null };
    await opts.sleep(Math.min(30_000, 2000 * 2 ** i));
  }
  return { status: 'UNKNOWN_REMOTE', datasetId: null };
}
