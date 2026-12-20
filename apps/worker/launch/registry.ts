/**
 * Runtime composition: the ONE place that wires every handler + schedule + Runner option from injected dependencies. The CLI (main.ts) and every
 * `runtime-*` test call buildRuntime(), so what the tests exercise IS what production runs (no test-side handler maps).
 * Missing configuration never fakes success: a capability without its dependency is simply not registered (its jobs wait) and is listed in `info.notConfigured`.
 */
import type { Pool } from '../../../infrastructure/database/db.js';
import { Runner, loadOptionalHandlers, type Handler, type RunnerOptions, type Schedule } from '../runner.js';
import { ADAPTERS, GEN_ADAPTERS, GEN_GUARDIAN, builtinHandlers, defaultSchedules } from '../handlers.js';
import { cycleHandlers, type CycleDeps } from '../cycle-handlers.js';
import { researchHandlers, researchSchedules, type ResearchDeps } from '../research-handlers.js';
import { AccountRouter, keychainStore, routedPublishHandler, routedReconcileHandler, type AdapterFactories, type SecretStore } from '../publish-routing.js';
import { productionHandlers, type ProductionDeps } from '../production-handlers.js';
import { warmupHealthHandlers } from '../warmup-health.js';
import { analyticsHandlers, type AnalyticsDeps } from '../analytics-handlers.js';
import { commerceHandlers, type CommerceDeps } from '../commerce-handlers.js';
import { plannerHandlers, type PlannerDeps } from '../planner.js';
import { CircuitBreaker, EXTERNAL_KINDS, diagnosisHandlers, diagnosisSchedules, heavyPausedUntil, type BreakerOptions } from '../diagnosis.js';
import type { GenerationAdapter } from '../../../engines/production/generation.js';
import type { InsightReader } from '../../../engines/analytics/insight-types.js';
import { preflight as storagePreflight } from '../../../infrastructure/storage/guardian.js';

export const HEAVY_KINDS = ['edit_assemble', 'media_analyze'];
export interface RuntimeDeps {
  tenantId: string; clock?: () => Date; secrets?: SecretStore;
  adapterFactories: AdapterFactories; signingKey: () => Buffer; casRoot?: string;
  insightReaders?: Record<string, InsightReader>;
  genAdapters?: Record<string, GenerationAdapter>; genLeaf?: ProductionDeps['genLeaf'];
  production?: Omit<ProductionDeps, 'genLeaf' | 'clock' | 'casRoot' | 'storageGuard'>;
  cycle?: CycleDeps; research?: ResearchDeps; commerce?: Partial<CommerceDeps>; analytics?: Partial<AnalyticsDeps>; planner?: PlannerDeps; breaker?: BreakerOptions;
  /** Throws when the storage reserve would be breached (default: Storage Guardian). */
  storageGuard?: (bytes: number) => void;
  /** Dependencies per optional agent-owned module file (`account-handlers` → AccountHandlerDeps, `community-handlers` → CommunityDeps). Omitted → not registered. */
  optionalDeps?: Record<string, unknown>;
  runner?: Partial<RunnerOptions>; healthFile?: string; workerId?: string;
  /** schedule name → period (ms); tests shorten the periods, production keeps the defaults. */
  scheduleOverrides?: Record<string, number>;
  /** Guardian signer CLIENT (Unix socket to scripts/guardian-signerd.ts). The worker never holds a signing key. */
  guardian?: import('../../../guardian/signer/service.js').GuardianApi;
  /** H4 (0036): who records generation success (default: the Guardian client). Narrow on purpose: tests can supply it without enabling other Guardian acts. */
  generationCompleter?: import('../../../engines/production/generation.js').GenerationCompleter;
  /** AI-label verifier for request-only labels (Facebook Reels). Absent → not wired: every synthetic Facebook reel goes to operator review (fail closed). */
  disclosure?: import('../publish-routing.js').DisclosureWiring;
}
export interface Runtime { handlers: Record<string, Handler>; schedules: Schedule[]; runnerOptions: RunnerOptions; breaker: CircuitBreaker; router: AccountRouter; info: { notConfigured: string[]; optionalLoaded: string[]; optionalAbsent: string[] } }

export async function buildRuntime(pool: Pool, d: RuntimeDeps): Promise<Runtime> {
  const clock = d.clock ?? (() => new Date()); const secrets = d.secrets ?? keychainStore; const storageGuard = d.storageGuard ?? ((b: number) => { storagePreflight(b); });
  const breaker = new CircuitBreaker(pool, d.tenantId, { ...d.breaker, clock });
  const router = new AccountRouter(pool, d.adapterFactories, secrets);
  const notConfigured: string[] = []; const handlers: Record<string, Handler> = {}; const schedules: Schedule[] = [...defaultSchedules(), { name: 'learning-6h', everyMs: 6 * 3_600_000, kind: 'learning_evaluate', operation: 'learning' }];
  const add = (m: { handlers: Record<string, Handler>; schedules?: Schedule[] }) => { Object.assign(handlers, m.handlers); if (m.schedules) schedules.push(...m.schedules); };

  Object.assign(handlers, builtinHandlers()); Object.assign(GEN_ADAPTERS, d.genAdapters ?? {}); GEN_GUARDIAN.api = d.generationCompleter ?? d.guardian; void ADAPTERS;   // the legacy provider-keyed registry is NOT used by the runtime: routing is per account
  handlers.publish = routedPublishHandler({ router, signingKey: d.signingKey, breaker, ...(d.casRoot && { casRoot: d.casRoot }) });
  handlers.reconcile_publications = routedReconcileHandler({ router, breaker, ...(d.disclosure && { disclosure: d.disclosure }) });
  if (d.cycle) Object.assign(handlers, cycleHandlers(d.cycle)); else notConfigured.push('brief_draft/onboarding_advance/learning_evaluate (no cycle deps)');
  if (!handlers.learning_evaluate) schedules.splice(schedules.findIndex(s => s.name === 'learning-6h'), 1);
  if (d.research) { Object.assign(handlers, researchHandlers(d.research)); schedules.push(...researchSchedules()); } else notConfigured.push('research_* (no Apify token)');
  if (d.genLeaf) add(productionHandlers({ ...d.production, ...(d.guardian && { guardian: d.guardian }), genLeaf: d.genLeaf, clock, storageGuard, ...(d.casRoot && { casRoot: d.casRoot }), genAdapter: d.production?.genAdapter ?? (() => Object.values(d.genAdapters ?? {})[0] ?? null) }));
  else notConfigured.push('production chain (no generation budget resolver)');
  add(warmupHealthHandlers({ clock }));
  add(analyticsHandlers({ readers: d.insightReaders ?? {}, secrets, clock, breaker, ...d.analytics }));
  add(commerceHandlers({ secrets, breaker, clock, ...d.commerce }));
  add(plannerHandlers({ clock, ...d.planner }));
  const dg = diagnosisHandlers({ breaker, clock }); add({ handlers: dg, schedules: diagnosisSchedules() });
  const opt = await loadOptionalHandlers(d.optionalDeps ?? {}); Object.assign(handlers, opt.handlers); schedules.push(...opt.schedules);
  for (const k of EXTERNAL_KINDS) if (handlers[k]) throw new Error(`kind ${k} is consumed by another principal and must NOT have a Runner handler`);

  if (d.scheduleOverrides) for (const sc of schedules) if (d.scheduleOverrides[sc.name]) sc.everyMs = d.scheduleOverrides[sc.name]!;
  const runnerOptions: RunnerOptions = { tenantId: d.tenantId, handlers, schedules, heavy: { kinds: HEAVY_KINDS, maxConcurrent: 1 }, ...(d.healthFile && { healthFile: d.healthFile }), ...(d.workerId && { workerId: d.workerId }),
    claimGate: async () => {
      // storage reserve breached or heavy work paused by diagnosis → heavy kinds are not claimed; light kinds keep flowing
      let reason: string | undefined; try { storageGuard(0); } catch (e) { reason = `storage: ${String((e as Error).message).slice(0, 100)}`; }
      if (!reason) { const until = await heavyPausedUntil(pool, d.tenantId); if (until > clock().getTime()) reason = `heavy work paused until ${new Date(until).toISOString()}`; }
      return reason ? { excludeKinds: HEAVY_KINDS, reason } : {};
    }, ...d.runner };
  return { handlers, schedules, runnerOptions, breaker, router, info: { notConfigured, optionalLoaded: opt.loaded, optionalAbsent: opt.absent } };
}
export const newRunner = (pool: Pool, rt: Runtime) => new Runner(pool, rt.runnerOptions);
