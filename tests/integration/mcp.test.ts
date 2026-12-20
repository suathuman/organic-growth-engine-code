/** MCP server over an in-memory transport with the real SDK client: tools list, tenant scoping, STOP effect, and the absence
 *  of approval / confirmation / signer tools (privileged acts are not reachable via MCP). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, asOperator } from '../helpers/db.js';
import { buildMcpServer } from '../../apps/mcp/server.js';

let pool: Pool; let S: { tenantId: string; brandId: string }; let O: { tenantId: string; brandId: string }; let client: Client;
beforeAll(async () => {
  pool = appPool(4); S = await freshBrand(pool, 'mcp'); O = await freshBrand(pool, 'mcp-other');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(pool, S.tenantId).connect(a);
  client = new Client({ name: 'test', version: '1' }); await client.connect(b);
});
afterAll(async () => { await client.close(); await pool.end(); });
const call = async (name: string, args: Record<string, unknown> = {}) => { const r = await client.callTool({ name, arguments: args }); return { err: !!r.isError, v: r.isError ? null : JSON.parse((r.content as { text: string }[])[0]!.text) }; };

describe('MCP server', () => {
  it('exposes read + STOP tools only — no approve / confirm / signer / budget tools', async () => {
    const names = (await client.listTools()).tools.map(t => t.name).sort();
    expect(names).toEqual(['oge_brands', 'oge_emergency_stop', 'oge_experiments', 'oge_kpis', 'oge_status']);
  });
  it('is tenant-scoped: sees only its own brands; another tenant\'s brand id yields nothing', async () => {
    const b = (await call('oge_brands')).v as { id: string }[];
    expect(b.map(x => x.id)).toEqual([S.brandId]);
    expect((await call('oge_experiments', { brandId: O.brandId })).v).toEqual({ experiments: [], lessons: [] });
  });
  it('emergency stop takes effect and shows in status; invalid input rejected', async () => {
    expect((await call('oge_emergency_stop', { level: 'brand', reason: 'x' })).err).toBe(true);
    const r = await call('oge_emergency_stop', { level: 'brand', targetId: S.brandId, reason: 'operator halt via MCP' });
    expect(r.err).toBe(false);
    const st = (await call('oge_status')).v as { activeStops: { level: string; target_id: string }[] };
    expect(st.activeStops).toContainEqual(expect.objectContaining({ level: 'brand', target_id: S.brandId }));
    await asOperator({ tenantId: S.tenantId }, c => c.query(`UPDATE oge.stops SET active=false WHERE tenant_id=$1`, [S.tenantId]));   // lifting a stop is an operator act (0035)
  });
});
