/**
 * Research run orchestration over the Apify client (capability audit §6.7):
 *   ensureRun  -> cache lookup (actor, build, input hash, TTL) -> budget RESERVE before any run -> durable actor_runs row
 *   driveRun   -> mark SUBMITTED durably BEFORE the POST -> start once -> poll (overrun guard aborts) -> SETTLE from reported usage
 *   fetchRunDataset -> offset/limit pagination, one ingest transaction per page that also advances the checkpoint
 * Crash/ambiguity rules: a start whose outcome is unknown (network/5xx, or a crash after the SUBMITTED mark) becomes UNKNOWN_REMOTE;
 * the reservation is HELD and the run is never started again (no idempotency key exists on the run endpoint). Only a definitive
 * rejection at start (400/401/402/403/404) releases the reservation; a 429 returns the run to PLANNED for a later retry.
 */
import crypto from 'node:crypto';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import { release, reserve, settle } from '../../guardian/budgets/ledger.js';
import { ApifyClient, ApifyError, DB_RUN_STATUS, TERMINAL_STATUSES, outcomeOf, usdToMinor, type RunView } from './client.js';
import { ingestPage, validateLimits, type RunLimits } from './actor-runs.js';
import { FIELD_SPECS, MAPPINGS, normalizeTikTokComment, schemaCoverage, type CoverageReport } from './mappings.js';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export interface RunDeps {
  pool: Pool; client: ApifyClient; now?: () => Date; sleep?: (ms: number) => Promise<void>;
  /** contract §5.2: first post-completion read may be preliminary -> settle from a re-read after this delay (documented ~10 s) */
  usageRereadDelayMs?: number; maxPolls?: number; pageSize?: number;
  /** UNVERIFIED: whether X-Apify-Pagination-Total is consistent while/after a run is not documented. false (default) = a dataset ends only at an empty or short page; true = also stop (and mark complete) once offset >= Total. */
  trustPaginationTotal?: boolean;
  hooks?: { afterPage?: (i: { offset: number; count: number }) => void | Promise<void>; afterSubmitMark?: () => void | Promise<void> };
}
const now = (d: RunDeps) => (d.now ?? (() => new Date()))();
const slp = (d: RunDeps, ms: number) => (d.sleep ?? (m => new Promise<void>(r => setTimeout(r, m))))(ms);

export interface RunRow {
  id: string; status: string; remote_run_id: string | null; remote_dataset_id: string | null; budget_reservation_id: string | null; build: string | null; actor_id: string; registry_id: string;
  settle_state: string | null; error_class: string | null; usage_usd: string | null; finished_at: Date | null; pagination_checkpoint: { offset?: number; total?: number | null } | null;
  items_seen: number; items_valid: number; items_quarantined: number; inventory_complete: boolean; remote_status: string | null; research_job_id: string | null; brand_id: string | null; cache_expires_at: Date | null;
}
export async function loadRun(pool: Pool, scope: Scope, id: string): Promise<RunRow | null> {
  return withScope(pool, scope, async c => (await c.query(`SELECT r.id, r.status, r.remote_run_id, r.remote_dataset_id, r.budget_reservation_id, r.build, g.actor_id, g.id AS registry_id, r.settle_state, r.error_class, r.usage_usd::text, r.finished_at,
      r.pagination_checkpoint, r.items_seen, r.items_valid, r.items_quarantined, r.inventory_complete, r.remote_status, r.research_job_id, r.brand_id, r.cache_expires_at
      FROM oge.actor_runs r JOIN oge.actor_registry g ON g.id = r.actor_registry_id WHERE r.id = $1`, [id])).rows[0] ?? null);
}
async function audit(pool: Pool, scope: Scope, action: string, runId: string, detail: unknown) {
  await withScope(pool, scope, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'research',$3,'actor_run',$4,$5)`, [scope.tenantId, scope.brandId ?? null, action, runId, JSON.stringify(detail)]));
}

/** Leaf budget account for a brand's Apify spending: a brand-scope account whose parent is the 'apify' provider account. */
export async function resolveBrandLeafAccount(pool: Pool, scope: Scope & { brandId: string }): Promise<string | null> {
  return withScope(pool, scope, async c => (await c.query(`SELECT a.id FROM oge.budget_accounts a JOIN oge.budget_accounts p ON p.id = a.parent_id
    WHERE a.scope_kind IN ('brand','campaign','job') AND a.brand_id = $1 AND p.scope_kind = 'provider' AND p.scope_ref = 'apify' AND clock_timestamp() >= a.period_start AND clock_timestamp() < a.period_end ORDER BY a.period_start DESC, a.id LIMIT 1`, [scope.brandId])).rows[0]?.id ?? null);
}

export type EnsureResult =
  | { kind: 'cached'; actorRunId: string } | { kind: 'ready'; actorRunId: string; resumed: boolean }
  | { kind: 'no_budget'; reason: string } | { kind: 'refused'; reason: string };
export interface EnsureInput { runKey: string; actorRegistryId: string; input: unknown; limits: RunLimits; leafAccountId: string; cacheTtlMs?: number; purpose?: 'research' | 'evaluation' }

export async function ensureRun(d: RunDeps, scope: Scope, p: EnsureInput): Promise<EnsureResult> {
  const lim = validateLimits(p.limits); if (lim) return { kind: 'refused', reason: lim };
  const purpose = p.purpose ?? 'research';
  const existing = await withScope(d.pool, scope, async c => (await c.query(`SELECT id FROM oge.actor_runs WHERE research_job_id = $1`, [p.runKey])).rows[0]);
  if (existing) return { kind: 'ready', actorRunId: existing.id, resumed: true };
  const reg = await withScope(d.pool, scope, async c => (await c.query(`SELECT actor_id, pinned_build, pricing_model, status FROM oge.actor_registry WHERE id = $1`, [p.actorRegistryId])).rows[0]);
  if (!reg) return { kind: 'refused', reason: 'actor not registered' };
  if (!reg.pinned_build) return { kind: 'refused', reason: 'actor has no pinned build (build pin is mandatory)' };
  if (reg.pricing_model === 'unknown') return { kind: 'refused', reason: 'actor pricing model unknown' };
  if (!(reg.status === 'ADOPTED' || (purpose === 'evaluation' && reg.status === 'EVALUATING'))) return { kind: 'refused', reason: `actor status ${reg.status} is not runnable` };
  const inputText = canonicalJson(p.input ?? {}); const inputSha = sha(inputText);
  const cacheKey = sha(`${reg.actor_id}|${reg.pinned_build}|${inputSha}`);
  if (purpose === 'research' && scope.brandId !== undefined) {
    const hit = await withScope(d.pool, scope, async c => (await c.query(`SELECT id FROM oge.actor_runs WHERE tenant_id=$1 AND brand_id IS NOT DISTINCT FROM $2 AND cache_key=$3 AND status='SUCCEEDED' AND inventory_complete AND cache_expires_at > $4 ORDER BY created_at DESC LIMIT 1`,
      [scope.tenantId, scope.brandId ?? null, cacheKey, now(d)])).rows[0]);
    if (hit) return { kind: 'cached', actorRunId: hit.id };
  }
  const res = await reserve(d.pool, scope, { leafAccountId: p.leafAccountId, idempotencyKey: sha(`apify-run|${p.runKey}`), amountMinor: usdToMinor(p.limits.maxTotalChargeUsd), currency: 'USD' });
  if (res.status === 'INSUFFICIENT' || res.status === 'CONFLICT' || !res.reservationId) return { kind: 'no_budget', reason: `${res.status}${res.reason ? `:${res.reason}` : ''}` };
  const ttl = p.cacheTtlMs ?? 6 * 3600_000;
  const id = await withScope(d.pool, scope, async c => {
    const ins = await c.query(`INSERT INTO oge.actor_runs(tenant_id, brand_id, actor_registry_id, input_sha256, input, budget_reservation_id, status, build, cache_key, research_job_id, purpose, cache_expires_at)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6,'PLANNED',$7,$8,$9,$10,$11) ON CONFLICT (tenant_id, research_job_id) WHERE research_job_id IS NOT NULL DO NOTHING RETURNING id`,
      [scope.tenantId, scope.brandId ?? null, p.actorRegistryId, inputSha, inputText, res.reservationId, reg.pinned_build, cacheKey, p.runKey, purpose, new Date(now(d).getTime() + ttl)]);
    return ins.rows[0]?.id ?? (await c.query(`SELECT id FROM oge.actor_runs WHERE research_job_id=$1`, [p.runKey])).rows[0].id;
  });
  return { kind: 'ready', actorRunId: id, resumed: false };
}

export type DriveResult =
  | { state: 'terminal'; status: string; outcome: string; usageUsd: number | null; settleState: string | null; datasetId: string | null; run: RunView | null }
  | { state: 'pending'; retryAfterMs: number }
  | { state: 'unknown_remote'; reason: string }
  | { state: 'rejected'; error: ApifyError; retryable: boolean; retryAfterMs?: number };

async function setRun(pool: Pool, scope: Scope, id: string, sets: Record<string, unknown>) {
  const keys = Object.keys(sets); const vals = Object.values(sets);
  await withScope(pool, scope, c => c.query(`UPDATE oge.actor_runs SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(', ')} WHERE id=$1`, [id, ...vals]));
}

export async function driveRun(d: RunDeps, scope: Scope, actorRunId: string, limits: RunLimits): Promise<DriveResult> {
  let row = await loadRun(d.pool, scope, actorRunId); if (!row) throw new Error('run not found');
  if (row.status === 'UNKNOWN_REMOTE') return { state: 'unknown_remote', reason: row.error_class ?? 'unknown_remote' };
  // ---- start (exactly once)
  if (row.status === 'PLANNED') {
    const marked = await withScope(d.pool, scope, async c => (await c.query(`UPDATE oge.actor_runs SET status='SUBMITTED' WHERE id=$1 AND status='PLANNED' RETURNING id`, [actorRunId])).rowCount);
    if (!marked) return driveRun(d, scope, actorRunId, limits);
    await d.hooks?.afterSubmitMark?.();                                   // test seam: SIGKILL between the durable mark and the POST
    const input = await withScope(d.pool, scope, async c => (await c.query(`SELECT input FROM oge.actor_runs WHERE id=$1`, [actorRunId])).rows[0].input);
    try {
      const run = await d.client.startRun(row.actor_id, input, { build: row.build!, memoryMbytes: limits.memoryMbytes, timeoutSecs: limits.timeoutSecs, maxItems: limits.maxItems, maxTotalChargeUsd: limits.maxTotalChargeUsd });
      await setRun(d.pool, scope, actorRunId, { remote_run_id: run.id, remote_dataset_id: run.defaultDatasetId, status: 'RUNNING', remote_status: run.status, started_at: now(d) });
    } catch (e) {
      const err = e instanceof ApifyError ? e : new ApifyError('network', String((e as Error).message), { ambiguous: true });
      if (err.ambiguous) {                                                // a run may exist: hold the money, never start again
        await setRun(d.pool, scope, actorRunId, { status: 'UNKNOWN_REMOTE', error_class: `start_${err.kind}`, settle_state: 'HELD' });
        await audit(d.pool, scope, 'research.run_unknown_remote', actorRunId, { kind: err.kind, status: err.status ?? null, reservation: row.budget_reservation_id });
        return { state: 'unknown_remote', reason: `start_${err.kind}` };
      }
      if (err.kind === 'rate_limited') {                                  // provably rejected -> back to PLANNED, reservation kept for the retry
        await setRun(d.pool, scope, actorRunId, { status: 'PLANNED', error_class: 'rate_limited' });
        return { state: 'rejected', error: err, retryable: true, retryAfterMs: err.retryAfterMs ?? 60_000 };
      }
      await setRun(d.pool, scope, actorRunId, { status: 'FAILED', error_class: err.kind, settle_state: 'RELEASED', finished_at: now(d) });
      if (row.budget_reservation_id) await release(d.pool, scope, row.budget_reservation_id);   // definitive rejection: nothing was charged
      return { state: 'rejected', error: err, retryable: false };
    }
    row = (await loadRun(d.pool, scope, actorRunId))!;
  }
  if (row.status === 'SUBMITTED' && !row.remote_run_id) {                 // crashed after the mark: outcome unknown
    await setRun(d.pool, scope, actorRunId, { status: 'UNKNOWN_REMOTE', error_class: 'crash_between_submit_and_record', settle_state: 'HELD' });
    await audit(d.pool, scope, 'research.run_unknown_remote', actorRunId, { reason: 'crash_between_submit_and_record', reservation: row.budget_reservation_id });
    return { state: 'unknown_remote', reason: 'crash_between_submit_and_record' };
  }
  // ---- poll
  if (!TERMINAL_STATUSES.has(row.remote_status ?? '') && !['SUCCEEDED', 'FAILED', 'TIMED_OUT', 'ABORTED'].includes(row.status)) {
    let w;
    try { w = await d.client.waitForTerminal(row.remote_run_id!, { maxPolls: d.maxPolls ?? 40, guard: r => (r.usageTotalUsd !== null && r.usageTotalUsd > limits.maxTotalChargeUsd ? 'abort' : undefined) }); }
    catch (e) { if (e instanceof ApifyError && e.retryable) return { state: 'pending', retryAfterMs: e.retryAfterMs ?? 30_000 }; if (e instanceof ApifyError && e.kind === 'not_found') { await setRun(d.pool, scope, actorRunId, { status: 'UNKNOWN_REMOTE', error_class: 'run_not_found' }); return { state: 'unknown_remote', reason: 'run_not_found' }; } throw e; }
    if (!w.terminal) { await setRun(d.pool, scope, actorRunId, { remote_status: w.run.status }); return { state: 'pending', retryAfterMs: 30_000 }; }
    const out = outcomeOf(w.run.status)!;
    await setRun(d.pool, scope, actorRunId, { status: DB_RUN_STATUS[w.run.status]!, remote_status: w.run.status, finished_at: now(d), error_class: w.aborted ? 'cost_overrun' : out === 'ok' ? null : out });
    row = (await loadRun(d.pool, scope, actorRunId))!;
  }
  // ---- settle (re-read usage once: the first post-completion read may be preliminary)
  if (row.settle_state === null) {
    let final: RunView | null = null;
    try { await slp(d, d.usageRereadDelayMs ?? 10_000); final = await d.client.getRun(row.remote_run_id!); } catch { final = null; }
    const usage = final?.usageTotalUsd ?? null;
    if (usage === null || !row.budget_reservation_id) {
      await setRun(d.pool, scope, actorRunId, { settle_state: 'HELD' }); await audit(d.pool, scope, 'research.settle_held', actorRunId, { reason: usage === null ? 'usage_not_reported' : 'no_reservation' });
    } else {
      const s = await settle(d.pool, scope, row.budget_reservation_id, usdToMinor(usage), `apify:run:${row.remote_run_id}`);
      const st = s.status === 'SETTLED' ? 'SETTLED' : s.status === 'OVERAGE' || s.status === 'OVERAGE_UNABSORBED' ? 'OVERAGE' : 'HELD';
      await setRun(d.pool, scope, actorRunId, { usage_usd: usage, usage_ref: `apify:run:${row.remote_run_id}`, settle_state: st });
      if (st !== 'SETTLED') await audit(d.pool, scope, 'research.settle_attention', actorRunId, { ledger: s.status, usageUsd: usage, reason: s.reason ?? null, overageMinor: s.overageMinor ?? null });
    }
    row = (await loadRun(d.pool, scope, actorRunId))!;
  }
  const outcome = row.error_class === 'cost_overrun' ? 'aborted' : (outcomeOf(row.remote_status ?? '') ?? row.status);
  return { state: 'terminal', status: row.remote_status ?? row.status, outcome, usageUsd: row.usage_usd === null ? null : Number(row.usage_usd), settleState: row.settle_state, datasetId: row.remote_dataset_id, run: null };
}

// ---------- dataset fetch with per-page checkpoint ----------
export interface PageCtx { items: unknown[]; offset: number; total: number | null; observedAt: Date; build: string | null; fetchedAt: Date; actorRunId: string }
export type Sink = (c: PageCtx) => Promise<{ valid: number; quarantined: number; duplicates: number; complete: boolean }>;

export function postsSink(d: RunDeps, scope: Scope & { brandId: string }, o: { actorId: string; cutoffAt?: Date }): Sink {
  const m = MAPPINGS[o.actorId]; if (!m) throw new Error(`no mapping for ${o.actorId}`);
  return c => ingestPage(d.pool, scope, { actorRunId: c.actorRunId, items: c.items, observedAt: c.observedAt, cutoffAt: o.cutoffAt ?? c.observedAt, offset: c.offset, total: c.total, referenceBrandId: scope.brandId,
    normalize: m.normalize, mappingVersion: m.version, provenance: { build: c.build, fetchedAt: c.fetchedAt } });
}
/** Comment pages -> oge.research_comments (+ the same checkpoint columns as posts). */
export function commentsSink(d: RunDeps, scope: Scope & { brandId: string }): Sink {
  return c => withScope(d.pool, scope, async cx => {
    let valid = 0, quarantined = 0, dup = 0;
    for (const [pos, item] of c.items.entries()) {
      const n = normalizeTikTokComment(item, scope.tenantId); if (!n.ok) { quarantined++; continue; }
      const k = n.comment;
      const ins = await cx.query(`INSERT INTO oge.research_comments(tenant_id, brand_id, platform, comment_external_id, post_external_id, text, author_ref, like_count, reply_count, posted_at, country, actor_run_id, dataset_item_index, fetched_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (tenant_id, brand_id, platform, comment_external_id) DO NOTHING RETURNING id`,
        [scope.tenantId, scope.brandId, k.platform, k.externalId, k.postExternalId, k.text, k.authorRef, k.likeCount, k.replyCount, k.postedAt, k.country, c.actorRunId, c.offset + pos, c.fetchedAt]);
      if (ins.rowCount) valid++; else dup++;
    }
    const seen = c.offset + c.items.length; const complete = c.total !== null && seen >= c.total;
    await cx.query(`UPDATE oge.actor_runs SET items_seen=items_seen+$2, items_valid=items_valid+$3, items_quarantined=items_quarantined+$4, pagination_checkpoint=$5::jsonb, inventory_complete=$6 WHERE id=$1`,
      [c.actorRunId, c.items.length, valid, quarantined, JSON.stringify({ offset: seen, total: c.total }), complete]);
    return { valid, quarantined, duplicates: dup, complete };
  });
}

export interface FetchResult { state: 'done' | 'retry'; pages: number; items: number; resumedFromOffset: number; complete: boolean; coverage: CoverageReport | null; drift: boolean; retryAfterMs?: number }
/**
 * Mitigation for a schema limitation: research_inventory / post_snapshots are unique per TENANT (not per brand) on (id, time), so two brands
 * collecting the same public post at the same instant would silently drop the second brand's rows. Each brand therefore observes at a
 * deterministic 1..997 ms offset. This makes a collision improbable (not impossible); the real fix is brand-aware uniqueness (new migration).
 */
export const brandObservationSlotMs = (brandId: string | null | undefined): number => (brandId ? (parseInt(sha(brandId).slice(0, 6), 16) % 997) + 1 : 0);

export async function fetchRunDataset(d: RunDeps, scope: Scope, actorRunId: string, o: { sink: Sink; maxItems: number; specKey?: string }): Promise<FetchResult> {
  const row = await loadRun(d.pool, scope, actorRunId); if (!row?.remote_dataset_id) throw new Error('run has no dataset');
  const succeeded = row.status === 'SUCCEEDED'; const pageSize = d.pageSize ?? 100; const trust = d.trustPaginationTotal === true;
  let offset = row.pagination_checkpoint?.offset ?? 0; const start = offset; let pages = 0, items = 0, naturalEnd = false; const sample: unknown[] = [];
  const observedAt = new Date((row.finished_at ?? now(d)).getTime() + brandObservationSlotMs(row.brand_id)); const fetchedAt = now(d);
  // `maxItems` does not cap Actor output (contract): enforce our own fetch cap
  while (offset < o.maxItems) {
    const want = Math.min(pageSize, o.maxItems - offset); let page;
    try { page = await d.client.fetchDatasetPage(row.remote_dataset_id, offset, want); }
    catch (e) { if (e instanceof ApifyError && e.retryable) return { state: 'retry', pages, items, resumedFromOffset: start, complete: false, coverage: null, drift: false, retryAfterMs: e.retryAfterMs ?? 30_000 }; throw e; }
    if (page.items.length === 0) { naturalEnd = true; break; }
    await o.sink({ items: page.items, offset, total: succeeded && trust ? page.total : null, observedAt, build: row.build, fetchedAt, actorRunId });
    pages++; items += page.items.length; offset += page.items.length;
    if (sample.length < 500) sample.push(...page.items.slice(0, 500 - sample.length));
    await d.hooks?.afterPage?.({ offset, count: page.items.length });
    if (page.items.length < want) { naturalEnd = true; break; }                              // short page = end of dataset
    if (trust && page.total !== null && offset >= page.total) { naturalEnd = true; break; }  // UNVERIFIED shortcut, opt-in
  }
  if (succeeded && naturalEnd) await setRun(d.pool, scope, actorRunId, { inventory_complete: true });   // complete = we SAW the end of a SUCCEEDED run's dataset (never from Total alone, never when we stopped at our cap)
  const spec = FIELD_SPECS[o.specKey ?? row.actor_id];
  const coverage = spec && sample.length >= 5 ? schemaCoverage(sample, spec) : null;
  const drift = !!coverage && (coverage.coverage < 0.7 || coverage.missingFields.length > 0 || !coverage.nullZero.ok);
  if (drift) await setRun(d.pool, scope, actorRunId, { error_class: 'schema_drift' });
  return { state: 'done', pages, items, resumedFromOffset: start, complete: succeeded && naturalEnd, coverage, drift };
}

/** Schema drift / quality failure flips the Actor to DEGRADED (tenant-wide registry => tenant session). Runs stop using it. */
export async function flagActorDegraded(pool: Pool, tenantId: string, registryId: string, reason: string) {
  await withScope(pool, { tenantId }, async c => {
    const r = await c.query(`UPDATE oge.actor_registry SET status='DEGRADED' WHERE id=$1 AND status <> 'DEGRADED' RETURNING actor_id`, [registryId]);
    if (r.rowCount) await c.query(`INSERT INTO oge.audit_events(tenant_id, actor, action, object_type, object_id, detail) VALUES ($1,'research','actor.degraded','actor_registry',$2,$3)`, [tenantId, registryId, JSON.stringify({ reason, actor: r.rows[0].actor_id })]);
  });
}
