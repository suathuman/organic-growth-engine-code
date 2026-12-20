/**
 * OGE worker runtime — runs jobs end-to-end WITHOUT Claude Code supervision (audit capability 20/21).
 *  - claims jobs through the existing fenced task engine, one brand at a time in round-robin (fairness: a busy brand cannot starve
 *    the others), with a global concurrency limit and per-brand in-flight cap;
 *  - dispatches by job kind to registered handlers; handler results map to the task state machine (success / retryable failure /
 *    terminal failure); heartbeats keep leases alive; expired leases of crashed workers are recovered every cycle;
 *  - recurring work is enqueued idempotently per period (logical id = schedule + period start), so restarts never double-schedule;
 *  - Storage Guardian health + a JSON heartbeat file make the process observable; SIGTERM/SIGINT stop claiming and drain.
 * It never bypasses Guardian rules: handlers call the same gated functions (e.g. dispatch → preflight) as everything else.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { assertFence, claim, enqueue, fail, heartbeat, recoverExpiredLeases, transition, type Lease } from '../../engines/orchestrator/tasks.js';
import { systemHealth } from '../../infrastructure/storage/guardian.js';

/** `defer`: not a failure — the work is merely not allowed NOW (open circuit, provider backoff). The job is requeued for `retryAfterMs`
 *  WITHOUT consuming an attempt, so waiting out an outage can never dead-letter it. Only for work that has not touched the outside world. */
export type HandlerResult = { ok: true; result?: unknown } | { ok: false; retryable: boolean; error: string; retryAfterMs?: number; defer?: boolean };
export type Handler = ((ctx: { pool: Pool; lease: Lease; scope: Scope; signal: AbortSignal }) => Promise<HandlerResult>) & { selfManaged?: boolean; tenantOnly?: boolean; brandOnly?: boolean };
export interface Schedule { name: string; everyMs: number; kind: string; operation: string; payload?: unknown; autonomyClass?: 'A0' | 'A1' | 'A2' | 'A3' }
export interface RunnerOptions {
  tenantId: string; workerId?: string; handlers: Record<string, Handler>; schedules?: Schedule[];
  concurrency?: number; perBrandInFlight?: number; leaseMs?: number; pollMs?: number; healthFile?: string; maxCycles?: number;
  /** Resource contention: heavy kinds (e.g. edit_assemble) are capped separately from the global concurrency. */
  heavy?: { kinds: string[]; maxConcurrent: number };
  /** Evaluated every cycle; kinds returned here are not claimed (storage reserve breached, heavy work paused by diagnosis, …). */
  claimGate?: () => Promise<{ excludeKinds?: string[]; reason?: string }>;
}

export class Runner {
  private stopping = false; private inFlight = new Map<string, Promise<void>>(); private perBrand = new Map<string, number>();
  private brandCursor = 0; private cycles = 0; readonly stats = { claimed: 0, succeeded: 0, failed: 0, recovered: 0, scheduled: 0, stateErrors: 0, deferred: 0 };
  private ac = new AbortController(); private kinds = new Map<string, string>(); private hbTimers = new Set<NodeJS.Timeout>(); private dead = false; private gateReason: string | null = null;
  constructor(private pool: Pool, private o: RunnerOptions) {}

  stop() { this.stopping = true; this.ac.abort(); }
  /** Simulates process death (tests): no drain, heartbeats stop, leases are left to expire. Zombie handlers that finish later are fenced out. */
  kill() { this.dead = true; this.stopping = true; this.ac.abort(); for (const t of this.hbTimers) clearInterval(t); this.hbTimers.clear(); }

  private async brands(): Promise<(string | null)[]> {
    // paused / archived brands and competitor reference brands never get worker time
    const rows = await withScope(this.pool, { tenantId: this.o.tenantId }, c => c.query(`SELECT id FROM oge.brands WHERE status NOT IN ('ARCHIVED','PAUSED') AND NOT is_reference ORDER BY id`));
    return [null, ...rows.rows.map(r => r.id as string)];          // null = tenant-level jobs
  }

  private async schedule(now: number) {
    for (const s of this.o.schedules ?? []) {
      const period = Math.floor(now / s.everyMs) * s.everyMs;
      const r = await enqueue(this.pool, { tenantId: this.o.tenantId }, { kind: s.kind, operation: s.operation, logicalId: `${s.name}@${new Date(period).toISOString()}`, revision: 1,
        payload: s.payload ?? {}, autonomyClass: s.autonomyClass ?? 'A0' });
      if (r.created) this.stats.scheduled++;
    }
  }

  private async runOne(lease: Lease) {
    const h = this.o.handlers[lease.kind];
    const key = lease.brandId ?? 'tenant';
    const hb = setInterval(() => { if (!this.dead) heartbeat(this.pool, lease, this.o.leaseMs ?? 30_000).catch(() => undefined); }, Math.max(1000, Math.floor((this.o.leaseMs ?? 30_000) / 3)));
    this.hbTimers.add(hb);
    try {
      if (!h) { await fail(this.pool, lease, `no handler for kind ${lease.kind}`, { retryable: false }); this.stats.failed++; return; }
      // security review H8: a brand-scoped job can never trigger a tenant-wide operation (and vice versa)
      if ((h.tenantOnly && lease.brandId) || (h.brandOnly && !lease.brandId)) { await fail(this.pool, lease, `scope not allowed for kind ${lease.kind}`, { retryable: false }); this.stats.failed++; return; }
      const scope = { tenantId: lease.tenantId, brandId: lease.brandId };
      // CLAIMED → RUNNING before the handler (state machine); self-managed handlers (e.g. publishing dispatch) move it themselves.
      if (!h.selfManaged) await transition(this.pool, lease, 'RUNNING');
      let r: HandlerResult;
      try { r = await h({ pool: this.pool, lease, scope, signal: this.ac.signal }); } catch (e) { r = { ok: false, retryable: false, error: `handler threw: ${String((e as Error).message).slice(0, 300)}` }; }
      if (this.dead) return;                                              // killed process: no state write ever happens (leases expire, recovery applies)
      if (r.ok) {
        // Handlers that drive their own state machine (e.g. publishing → WAIT_REMOTE) may have moved the job already.
        if (!h.selfManaged) await transition(this.pool, lease, 'SUCCEEDED', r.result === undefined ? {} : { result: r.result })
          .then(() => { this.stats.succeeded++; }, e => { this.stats.stateErrors++; process.stderr.write(`[runner] state error ${lease.jobId}: ${String((e as Error).message).slice(0, 160)}\n`); });
        else this.stats.succeeded++;
      } else if (r.defer) { await this.deferJob(lease, r.error, r.retryAfterMs ?? 60_000).catch(e => { this.stats.stateErrors++; process.stderr.write(`[runner] defer() error: ${String((e as Error).message).slice(0, 160)}\n`); }); this.stats.deferred++;
      } else { await fail(this.pool, lease, r.error, { retryable: r.retryable, ...(r.retryAfterMs !== undefined && { retryAfterMs: r.retryAfterMs }) }).catch(e => { this.stats.stateErrors++; process.stderr.write(`[runner] fail() error: ${String((e as Error).message).slice(0, 160)}\n`); }); this.stats.failed++; }
    } catch (e) { this.stats.stateErrors++; process.stderr.write(`[runner] job ${lease.jobId}: ${String((e as Error).message).slice(0, 160)}\n`); // lease will be recovered
    } finally { clearInterval(hb); this.hbTimers.delete(hb); this.kinds.delete(lease.jobId); this.perBrand.set(key, (this.perBrand.get(key) ?? 1) - 1); }
  }

  /** Fenced requeue without consuming the attempt (see HandlerResult.defer). */
  private async deferJob(lease: Lease, why: string, delayMs: number) {
    await withScope(this.pool, { tenantId: lease.tenantId }, async c => {
      await assertFence(c, lease);
      await c.query(`UPDATE oge.jobs SET state='RETRYABLE', attempts=GREATEST(attempts-1,0), run_after=now() + ($2 || ' milliseconds')::interval, last_error=$3, lease_owner=NULL, lease_expires_at=NULL WHERE id=$1`, [lease.jobId, String(Math.max(1000, delayMs)), why.slice(0, 500)]);
      await c.query(`UPDATE oge.job_attempts SET finished_at=now(), outcome='DEFERRED', error=$3 WHERE job_id=$1 AND fencing_token=$2::bigint`, [lease.jobId, lease.token, why.slice(0, 500)]);
    });
  }

  private writeHealth() {
    if (!this.o.healthFile) return;
    const h = { workerId: this.o.workerId ?? `${os.hostname()}:${process.pid}`, pid: process.pid, at: new Date().toISOString(), inFlight: this.inFlight.size, stats: this.stats, cycles: this.cycles, gate: this.gateReason, stopping: this.stopping, system: systemHealth() };
    const tmp = `${this.o.healthFile}.tmp`; fs.writeFileSync(tmp, JSON.stringify(h)); fs.renameSync(tmp, this.o.healthFile);
  }

  async run(): Promise<void> {
    const conc = this.o.concurrency ?? 4, perBrandMax = this.o.perBrandInFlight ?? 2, wid = this.o.workerId ?? `${os.hostname()}:${process.pid}`;
    while (!this.stopping && (this.o.maxCycles === undefined || this.cycles < this.o.maxCycles)) {
      this.cycles++;
      const now = Date.now();
      try {
        const rec = await recoverExpiredLeases(this.pool, { tenantId: this.o.tenantId });
        this.stats.recovered += rec.retried + rec.unknownRemote + rec.deadLetter;
        await this.schedule(now);
        const brands = await this.brands();
        let claimedThisCycle = 0;
        const gate = this.o.claimGate ? await this.o.claimGate().catch(() => ({ excludeKinds: [] as string[], reason: 'gate error' })) : { excludeKinds: [] as string[] };
        this.gateReason = gate.reason ?? null;
        const allKinds = Object.keys(this.o.handlers).filter(k => !(gate.excludeKinds ?? []).includes(k));
        for (let i = 0; i < brands.length && this.inFlight.size < conc && !this.stopping; i++) {
          const b = brands[(this.brandCursor + i) % brands.length]!; const key = b ?? 'tenant';
          if ((this.perBrand.get(key) ?? 0) >= perBrandMax) continue;
          // brand jobs are claimed in the brand's own (strict RLS) scope; the tenant slot only takes tenant-level jobs
          // heavy kinds have their own cap (resource contention): at the cap they are simply not claimable this round
          const heavyRunning = this.o.heavy ? [...this.kinds.values()].filter(k => this.o.heavy!.kinds.includes(k)).length : 0;
          const kinds = this.o.heavy && heavyRunning >= this.o.heavy.maxConcurrent ? allKinds.filter(k => !this.o.heavy!.kinds.includes(k)) : allKinds;
          if (!kinds.length) break;
          const lease = await claim(this.pool, { tenantId: this.o.tenantId, brandId: b }, wid, this.o.leaseMs ?? 30_000, kinds, { tenantLevelOnly: b === null });
          if (!lease) continue;
          this.kinds.set(lease.jobId, lease.kind);
          this.stats.claimed++; claimedThisCycle++; this.perBrand.set(key, (this.perBrand.get(key) ?? 0) + 1);
          const p = this.runOne(lease).finally(() => this.inFlight.delete(lease.jobId));
          this.inFlight.set(lease.jobId, p);
        }
        this.brandCursor = (this.brandCursor + 1) % Math.max(1, brands.length);
        this.writeHealth();
        if (claimedThisCycle === 0) await Promise.race([new Promise(r => setTimeout(r, this.o.pollMs ?? 1000)), ...this.inFlight.values()]);
      } catch (e) {
        process.stderr.write(`[runner] cycle error: ${String((e as Error).message).slice(0, 200)}\n`);
        await new Promise(r => setTimeout(r, this.o.pollMs ?? 1000));
      }
    }
    if (this.dead) return;                                               // killed: no drain, no health write
    await Promise.allSettled(this.inFlight.values());                   // drain: in-flight jobs finish or keep their lease for recovery
    this.writeHealth();
  }
}

// ====================================================================================================================
// REGISTRATION POINTS for handler modules owned by OTHER agents (they export factories; the build must work before they land).
// The specifier is NOT a literal on purpose: `tsc` must not resolve a file that may not exist yet. A missing file → not registered
// (its job kinds simply wait); a present file that fails to load → loud error (never silently half-registered).
//   accountHandlers(deps)   apps/worker/account-handlers.ts   (OAuth / account manager: account_reconnect, token refresh …)
//   communityHandlers(deps) apps/worker/community-handlers.ts (comment ingest / replies)
// ====================================================================================================================
export const OPTIONAL_HANDLER_MODULES = [
  { file: 'account-handlers', factory: 'accountHandlers', schedules: 'accountSchedules' },          // <— REGISTRATION POINT: accountHandlers({ oauth, profileApi }) + accountSchedules()
  { file: 'community-handlers', factory: 'communityHandlers', schedules: 'communitySchedules' },    // <— REGISTRATION POINT: communityHandlers({ adapterFor, pepper, … }) + communitySchedules()
] as const;
/** `depsByFile`: a module is registered only when the composition root supplied ITS dependencies (no deps → listed as absent/not configured, never half-wired). */
export async function loadOptionalHandlers(depsByFile: Record<string, unknown>): Promise<{ handlers: Record<string, Handler>; schedules: Schedule[]; loaded: string[]; absent: string[] }> {
  const out = { handlers: {} as Record<string, Handler>, schedules: [] as Schedule[], loaded: [] as string[], absent: [] as string[] };
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const m of OPTIONAL_HANDLER_MODULES) {
    const file = ['.ts', '.js'].map(e => path.join(dir, m.file + e)).find(f => fs.existsSync(f));
    if (!file || depsByFile[m.file] === undefined) { out.absent.push(m.file); continue; }
    const mod = await import(/* @vite-ignore */ pathToFileURL(file).href) as Record<string, unknown>;
    const factory = mod[m.factory]; if (typeof factory !== 'function') throw new Error(`${m.file} must export ${m.factory}(deps)`);
    const r = await (factory as (d: unknown) => unknown)(depsByFile[m.file]) as { handlers?: Record<string, Handler>; schedules?: Schedule[] };
    // accepted shapes: { handlers, schedules? } or a plain handler map
    const structured = typeof r.handlers === 'object' && r.handlers !== null;
    Object.assign(out.handlers, structured ? r.handlers : r as unknown as Record<string, Handler>); if (structured && r.schedules) out.schedules.push(...r.schedules);
    const sch = mod[m.schedules]; if (typeof sch === 'function') out.schedules.push(...(sch() as Schedule[]));
    out.loaded.push(m.file);
  }
  return out;
}

/** CLI entry: `tsx apps/worker/runner.ts <tenantId>` → apps/worker/launch/main.ts (registers ALL handlers + schedules, health file, graceful shutdown). */
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith(path.join('worker', 'runner.ts'))) {
  // NOT awaited at top level: main.ts → registry.ts imports this module back (an awaited import would deadlock the module graph)
  if (process.argv[2]) void import('./launch/main.js').then(m => m.main(process.argv[2]!)).catch(e => { process.stderr.write(`[worker] fatal: ${String((e as Error).message)}\n`); process.exit(1); });
}
