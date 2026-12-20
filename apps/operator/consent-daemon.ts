/**
 * Operator principal process (H-NEW-1, DIRECTIVE-004 item 2). The ONLY production process that holds the oge_operator role.
 * The worker and the API/OAuth-callback process run with `productionOAuthDeps(…)` whose operator pool is unreachable, so a consent
 * given in the browser is stored as pending there; this daemon confirms it (DB-enforced operator act, ADR-021), after re-proving at
 * the provider that the stored grant still returns the registered subject (`resumePendingConsents` → `grantStillProven`).
 * It runs as its own launch unit (prepared, not activated — WP-10), so a compromised worker can no longer become the operator.
 */
import { withScope } from '../../infrastructure/database/db.js';
import { resumePendingConsents, type OAuthDeps } from '../../engines/account-manager/oauth-service.js';

export interface ConsentPassResult { brands: number; confirmed: number; errors: { brandId: string; error: string }[] }

/** One pass over every brand of the tenant. A failing brand never stops the others; errors are returned, never thrown. */
export async function consentPass(d: OAuthDeps, tenantId: string): Promise<ConsentPassResult> {
  const brands = (await withScope(d.pool, { tenantId }, c => c.query(`SELECT id FROM oge.brands ORDER BY id`))).rows.map(r => r.id as string);
  const out: ConsentPassResult = { brands: brands.length, confirmed: 0, errors: [] };
  for (const brandId of brands) {
    try { out.confirmed += await resumePendingConsents(d, { tenantId, brandId }); }
    catch (e) { out.errors.push({ brandId, error: String((e as Error).message ?? e).slice(0, 200) }); }
  }
  return out;
}

/** Loop until stopped: one pass every `pollMs`. Returns when `signal` aborts (SIGTERM/SIGINT in the CLI). */
export async function runConsentDaemon(d: OAuthDeps, tenantId: string, o: { pollMs?: number; signal?: AbortSignal; log?: (line: string) => void; maxPasses?: number } = {}): Promise<number> {
  const poll = Math.max(1000, o.pollMs ?? 15_000); let passes = 0;
  while (!o.signal?.aborted && (o.maxPasses === undefined || passes < o.maxPasses)) {
    const r = await consentPass(d, tenantId).catch(e => ({ brands: 0, confirmed: 0, errors: [{ brandId: '*', error: String((e as Error).message ?? e).slice(0, 200) }] }));
    passes++;
    if (r.confirmed || r.errors.length) o.log?.(JSON.stringify({ at: new Date().toISOString(), event: 'operator.consent_pass', tenantId, ...r }));
    if (o.maxPasses !== undefined && passes >= o.maxPasses) break;
    await new Promise<void>(res => { const t = setTimeout(res, poll); o.signal?.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true }); });
  }
  return passes;
}
