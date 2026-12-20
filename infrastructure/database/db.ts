import pg from 'pg';
import { connectionConfig, type Role } from './config.js';

export type Pool = pg.Pool;
export type Client = pg.PoolClient;

export function createPool(role: Role = 'oge_app', database?: string, max = 10): pg.Pool {
  return new pg.Pool({ ...connectionConfig(role, database), max });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface Scope { tenantId: string; brandId?: string | null }

/** Runs fn in one transaction with RLS context set via SET LOCAL (transaction-scoped, no leakage across pooled connections). */
export async function withScope<T>(pool: pg.Pool, scope: Scope, fn: (c: Client) => Promise<T>, isolation: 'READ COMMITTED' | 'SERIALIZABLE' = 'READ COMMITTED'): Promise<T> {
  if (!UUID.test(scope.tenantId)) throw new Error('invalid tenant scope');
  if (scope.brandId != null && !UUID.test(scope.brandId)) throw new Error('invalid brand scope');
  const c = await pool.connect();
  try {
    await c.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    await c.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.brand_id', $2, true)`, [scope.tenantId, scope.brandId ?? '']);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** Creates a tenant through the SECURITY DEFINER bootstrap function (app role cannot read other tenants). */
export async function createTenant(pool: pg.Pool, name: string): Promise<string> {
  const r = await pool.query<{ id: string }>('SELECT oge.create_tenant($1) AS id', [name]);
  return r.rows[0]!.id;
}
