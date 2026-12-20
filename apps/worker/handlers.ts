/**
 * Built-in job handlers for the worker runtime. Each handler only calls existing, gated functions; provider-dependent handlers
 * report "not configured" until credentials/adapters exist (they never fake success).
 */
import { classifyWarmupHolds, deferDelayMs } from '../../engines/warmup/defer.js';
import { withScope } from '../../infrastructure/database/db.js';
import { kpis } from '../../engines/sales-attribution/kpi.js';
import { preflight as storagePreflight, systemHealth } from '../../infrastructure/storage/guardian.js';
import { dispatch, reconcile, type PublishAdapter } from '../../engines/publishing-engine/delivery.js';
import { UNCLEAR_HOLD_MS } from '../../engines/publishing-engine/preflight.js';
import { escalateUnclearPublication } from './diagnosis.js';
import { analyzeFile, ingestAnalysis } from '../../engines/deep-research/media-segments.js';
import { pollGeneration, reconcileUnknown, recoverStaleSubmits, submitGeneration, type GenerationAdapter, type GenerationCompleter } from '../../engines/production/generation.js';
import { readVerified } from '../../infrastructure/storage/cas.js';
import type { Handler, Schedule } from './runner.js';
import { safeJoin } from '../../infrastructure/security/url-guard.js';
import { PROJECT_DIR } from '../../infrastructure/database/config.js';
import path from 'node:path';
const RESEARCH_MEDIA_ROOT = process.env.OGE_RESEARCH_MEDIA ?? path.join(PROJECT_DIR, 'daten/research');

/** Legacy registry (key: provider or `provider/platform`). Production publishing uses per-account routing (publish-routing.ts); this stays for single-account setups/tests. */
export const ADAPTERS: Record<string, PublishAdapter> = {};
export const GEN_ADAPTERS: Record<string, GenerationAdapter> = {};
/** H4 (0036): the Guardian client that records generation success after its own provider readback (set by the registry). */
export const GEN_GUARDIAN: { api?: GenerationCompleter } = {};

/**
 * Publishing: the job payload names the publication, manifest and signed approval; the handler runs the full fail-closed
 * dispatch (preflight → CAS-verified bytes → outbox → adapter → tx2). dispatch drives the job state itself (selfManaged).
 * NOT_READY (preflight findings) fails the job visibly; WAIT_* findings are retryable later, DENIED ones are terminal.
 */
export function publishHandler(o: { signingKey: () => Buffer; adapters?: Record<string, PublishAdapter>; casRoot?: string }): Handler {
  const h: Handler = async ({ pool, lease }) => {
    const p = lease.payload as { publicationId?: string; manifestId?: string; approvalId?: string };
    if (!p?.publicationId || !p.manifestId || !p.approvalId) return { ok: false, retryable: false, error: 'payload needs publicationId, manifestId, approvalId' };
    const man = (await withScope(pool, { tenantId: lease.tenantId, brandId: lease.brandId }, c => c.query(`SELECT canonical::jsonb->>'provider' AS provider, canonical::jsonb->>'platform' AS platform FROM oge.publication_manifests WHERE id=$1`, [p.manifestId]))).rows[0];
    // `provider/platform` entries win over the legacy provider-only key (meta/facebook ≠ meta/instagram); per-ACCOUNT routing lives in publish-routing.ts
    const reg = o.adapters ?? ADAPTERS; const ad = reg[`${man?.provider}/${man?.platform}`] ?? reg[man?.provider];
    if (!ad) return { ok: false, retryable: true, error: `no configured adapter for provider ${man?.provider ?? '?'}`, retryAfterMs: 3_600_000 };
    const d = await dispatch(pool, { tenantId: lease.tenantId, brandId: lease.brandId }, lease, { publicationId: p.publicationId, manifestId: p.manifestId, approvalId: p.approvalId, signingKey: o.signingKey(), adapter: ad, ...(o.casRoot && { casRoot: o.casRoot }) });
    if (d.status === 'NOT_READY') {
      const codes = d.preflight.findings.map(f => `${f.level}:${f.code}`);
      const waitOnly = d.preflight.findings.every(f => f.level !== 'DENIED');
      const wh = classifyWarmupHolds(d.preflight.findings);   // ADR-029: warm-up HOLD about WHEN defers (no attempt burned); about WHAT ends terminally
      if (wh === 'wait' && waitOnly) return { ok: false, retryable: true, error: `preflight ${d.preflight.decision}: ${codes.join(',').slice(0, 300)}`, retryAfterMs: deferDelayMs(d.preflight.findings, new Date()), defer: true };
      if (wh === 'terminal') return { ok: false, retryable: false, error: `preflight ${d.preflight.decision}: ${codes.join(',').slice(0, 300)}` };
      return { ok: false, retryable: waitOnly, error: `preflight ${d.preflight.decision}: ${codes.join(',').slice(0, 300)}`, ...(waitOnly && { retryAfterMs: 15 * 60_000 }) };
    }
    return { ok: true, result: d };                                // state already recorded by dispatch (ACK/UNKNOWN/REJECTED/NOT_SENT)
  };
  h.selfManaged = true; return h;
}

export function builtinHandlers(): Record<string, Handler> {
  const hs: Record<string, Handler> = {
    // Daily commercial KPIs from verified records, persisted as an audit event (dashboard source).
    kpi_snapshot: async ({ pool, lease }) => {
      const r = await kpis(pool, { tenantId: lease.tenantId });
      await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`INSERT INTO oge.audit_events(tenant_id, actor, action, object_type, object_id, detail) VALUES ($1::uuid,'worker','kpi.snapshot','tenant',$1::text,$2)`, [lease.tenantId, JSON.stringify(r)]));
      return { ok: true, result: { windows: r.windows.length, milestone: r.milestone100Daily } };
    },
    // Storage + swap health; below reserve → failure that is visible (no silent heavy work).
    storage_health: async ({ pool, lease }) => {
      const h = systemHealth();
      try { storagePreflight(0); } catch (e) {
        await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`INSERT INTO oge.audit_events(tenant_id, actor, action, object_type, object_id, detail) VALUES ($1::uuid,'worker','storage.reserve_breach','tenant',$1::text,$2)`, [lease.tenantId, JSON.stringify({ ...h, error: String((e as Error).message) })]));
        return { ok: false, retryable: true, error: `storage reserve breach: ${String((e as Error).message).slice(0, 120)}`, retryAfterMs: 15 * 60_000 };
      }
      return { ok: true, result: h };
    },
    // Reconcile acknowledged/ambiguous publications with configured adapters only.
    reconcile_publications: async ({ pool, lease }) => {
      const pubs = (await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`SELECT p.id, p.brand_id, p.state, p.dispatched_at, pm.canonical::jsonb->>'provider' AS provider, pm.canonical::jsonb->>'platform' AS platform FROM oge.publications p JOIN oge.publication_manifests pm ON pm.id=p.manifest_id
          WHERE p.state IN ('ACKNOWLEDGED','UNKNOWN_REMOTE','REMOTE_PROCESSING','IN_FLIGHT') ORDER BY p.updated_at LIMIT 200`))).rows;
      const out: Record<string, number> = {}; let skipped = 0; let escalated = 0;
      const escalate = async (p: { id: string; brand_id: string; state: string; dispatched_at: Date | null; provider: string; platform: string }, why: string) => {
        if (await escalateUnclearPublication(pool, lease.tenantId, p, why, UNCLEAR_HOLD_MS)) escalated++; };
      for (const p of pubs) {
        const ad = ADAPTERS[`${p.provider}/${p.platform}`] ?? ADAPTERS[p.provider]; if (!ad) { skipped++; await escalate(p, 'no_adapter'); continue; }
        const r = await reconcile(pool, { tenantId: lease.tenantId, brandId: p.brand_id }, { publicationId: p.id, adapter: ad }).catch(() => 'UNRESOLVED');
        out[r] = (out[r] ?? 0) + 1;
        if (r === 'UNRESOLVED') await escalate(p, 'readback_unresolved');
      }
      return { ok: true, result: { outcomes: out, skipped_no_adapter: skipped, escalated } };
    },
    // Drives every brand's generation jobs one step: submit PLANNED, reconcile UNKNOWN_REMOTE, poll SUBMITTED/RUNNING/CANCEL_REQUESTED.
    generation_tick: async ({ pool, lease }) => {
      const recovered = await recoverStaleSubmits(pool, { tenantId: lease.tenantId });
      const rows = (await withScope(pool, { tenantId: lease.tenantId }, c => c.query(`SELECT id, brand_id, provider, status FROM oge.generation_jobs
          WHERE status IN ('PLANNED','UNKNOWN_REMOTE','SUBMITTED','RUNNING','CANCEL_REQUESTED') AND (not_before IS NULL OR not_before <= now()) ORDER BY updated_at LIMIT 200`))).rows;
      const out: Record<string, number> = {}; let noAdapter = 0;
      for (const r of rows) {
        const ad = GEN_ADAPTERS[r.provider]; if (!ad) { noAdapter++; continue; }
        const sc = { tenantId: lease.tenantId, brandId: r.brand_id as string };
        const res = r.status === 'PLANNED' ? (await submitGeneration(pool, sc, r.id, ad, sha => readVerified(sc.tenantId, sc.brandId, sha, process.env.OGE_CAS_ROOT || undefined))).status
          : r.status === 'UNKNOWN_REMOTE' ? await reconcileUnknown(pool, sc, r.id, ad)
          : (await pollGeneration(pool, sc, r.id, ad, { ...(process.env.OGE_CAS_ROOT && { casRoot: process.env.OGE_CAS_ROOT }), ...(GEN_GUARDIAN.api && { guardian: GEN_GUARDIAN.api }) }).catch(e => ({ status: `POLL_ERROR:${String((e as Error).message).slice(0, 40)}` }))).status;
        out[res] = (out[res] ?? 0) + 1;
      }
      return { ok: true, result: { outcomes: out, skipped_no_adapter: noAdapter, recovered_stale_submits: recovered } };
    },
    // Timestamped multimodal analysis of a research media file bound to an inventory item.
    media_analyze: async ({ pool, lease }) => {
      const p = lease.payload as { inventoryId?: string; file?: string };
      if (!p?.inventoryId || !p?.file) return { ok: false, retryable: false, error: 'payload needs inventoryId + file' };
      // re-audit H8: the inventory item must belong to THIS job's brand (brand-scoped lookup; tenant-level items need a tenant job)
      const inv = (await withScope(pool, { tenantId: lease.tenantId, brandId: lease.brandId }, c => c.query(`SELECT id, brand_id FROM oge.research_inventory WHERE id=$1`, [p.inventoryId]))).rows[0];
      if (!inv || (inv.brand_id ?? null) !== (lease.brandId ?? null)) return { ok: false, retryable: false, error: 'inventory item not in this job scope' };
      const j = safeJoin(RESEARCH_MEDIA_ROOT, p.file);                 // H8: relative path inside the research media root only
      if (!j.ok) return { ok: false, retryable: false, error: `file not allowed: ${j.reason}` };
      const a = analyzeFile(j.path);
      if (!a.ok) return { ok: false, retryable: false, error: `analysis failed: ${a.reason}` };
      const r = await ingestAnalysis(pool, { tenantId: lease.tenantId }, p.inventoryId, a);
      return { ok: true, result: r };
    },
  };
  for (const k of ['kpi_snapshot', 'storage_health', 'reconcile_publications', 'generation_tick']) hs[k]!.tenantOnly = true;
  return hs;
}

export function defaultSchedules(): Schedule[] {
  return [
    { name: 'kpi-daily', everyMs: 86_400_000, kind: 'kpi_snapshot', operation: 'kpi' },
    { name: 'storage-15m', everyMs: 15 * 60_000, kind: 'storage_health', operation: 'storage' },
    { name: 'generation-1m', everyMs: 60_000, kind: 'generation_tick', operation: 'generation' },
    { name: 'reconcile-15m', everyMs: 15 * 60_000, kind: 'reconcile_publications', operation: 'reconcile' },
  ];
}
