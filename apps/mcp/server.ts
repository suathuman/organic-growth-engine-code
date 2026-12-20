/**
 * OGE MCP server (master §16.2, T18): an operator/agent interface over the SAME services as REST — tenant-scoped, read-mostly.
 * Deliberately NOT exposed: approving publications or briefs, confirming assisted onboarding steps, registering signers,
 * spending/budget changes. Those are human/privileged acts; an MCP client (often an LLM) must never be able to perform them.
 * Exposed write: emergency STOP (safety direction only — it can halt work, never start or approve it).
 * Transport: stdio (local only). Tenant from OGE_TENANT_ID.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { kpis } from '../../engines/sales-attribution/kpi.js';
import { requestStop } from '../../guardian/emergency-stop/stop.js';
import { systemHealth } from '../../infrastructure/storage/guardian.js';

const UUID = z.string().uuid();
const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 1) }] });

export function buildMcpServer(pool: Pool, tenantId: string): McpServer {
  const s = new McpServer({ name: 'oge', version: '0.1.0' });
  const T = { tenantId };
  s.registerTool('oge_status', { description: 'System health, job/generation/publication counts by state, onboarding steps waiting for the operator, active stops.' }, async () => {
    const r = await withScope(pool, T, async c => ({
      jobs: (await c.query(`SELECT state, count(*)::int n FROM oge.jobs GROUP BY 1 ORDER BY 1`)).rows,
      generation: (await c.query(`SELECT status, count(*)::int n FROM oge.generation_jobs GROUP BY 1 ORDER BY 1`)).rows,
      publications: (await c.query(`SELECT state, count(*)::int n FROM oge.publications GROUP BY 1 ORDER BY 1`)).rows,
      waitingForOperator: (await c.query(`SELECT r.platform, r.brand_id, s.key, s.user_instruction FROM oge.onboarding_steps s JOIN oge.onboarding_runs r ON r.id=s.run_id WHERE s.status='wait_user' ORDER BY s.updated_at`)).rows,
      activeStops: (await c.query(`SELECT level, target_id, reason FROM oge.stops WHERE active`)).rows,
    }));
    return text({ system: systemHealth(), ...r });
  });
  s.registerTool('oge_brands', { description: 'Brands of this tenant with markets and account states.' }, async () => text(await withScope(pool, T, async c => (await c.query(
    `SELECT b.id, b.slug, b.name, b.status, (SELECT array_agg(market_id||':'||status) FROM oge.brand_markets m WHERE m.brand_id=b.id) AS markets,
            (SELECT array_agg(platform||':'||status) FROM oge.account_registry a WHERE a.brand_id=b.id) AS accounts FROM oge.brands b ORDER BY b.slug`)).rows)));
  s.registerTool('oge_kpis', { description: 'Commercial KPIs (1d/7d/30d) from verified orders only; 100 paid orders/day milestone status.' }, async () => text(await kpis(pool, T)));
  s.registerTool('oge_experiments', { description: 'Experiments and active lessons for a brand (established lessons come only from concluded randomized experiments).', inputSchema: { brandId: UUID } },
    async ({ brandId }) => text(await withScope(pool, { tenantId, brandId }, async c => ({
      experiments: (await c.query(`SELECT id, hypothesis, variable, status, decision, result FROM oge.experiments ORDER BY created_at DESC LIMIT 50`)).rows,
      lessons: (await c.query(`SELECT statement, status, experiment_id, valid_until FROM oge.lessons WHERE status IN ('hypothesis','established') ORDER BY created_at DESC LIMIT 50`)).rows }))));
  s.registerTool('oge_emergency_stop', { description: 'Halt work immediately at global/tenant/brand/account/campaign/task level. Safety-only: cannot start or approve anything.',
    inputSchema: { level: z.enum(['tenant', 'brand', 'account', 'campaign', 'task']), targetId: UUID.optional(), reason: z.string().min(5).max(300) } },
    async ({ level, targetId, reason }) => {
      if (level !== 'tenant' && !targetId) return { isError: true, content: [{ type: 'text' as const, text: 'targetId required for this level' }] };
      const id = await requestStop(pool, T, level, level === 'tenant' ? null : targetId!, reason, 'mcp-operator');
      return text({ stopId: id, level, targetId: targetId ?? null });
    });
  return s;
}

if (process.argv[1]?.endsWith('mcp/server.ts')) {
  const tenantId = process.env.OGE_TENANT_ID;
  if (!tenantId) { process.stderr.write('OGE_TENANT_ID required\n'); process.exit(2); }
  const { createPool } = await import('../../infrastructure/database/db.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const pool = createPool('oge_app', process.env.OGE_DB ?? 'oge_dev', 4);
  await buildMcpServer(pool, tenantId).connect(new StdioServerTransport());
}
