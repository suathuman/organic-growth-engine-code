import pg from 'pg';
import { createPool, createTenant, withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { connectionConfig } from '../../infrastructure/database/config.js';
import { randomUUID } from 'node:crypto';

export const TEST_DB = 'oge_test';
export function appPool(max = 10): Pool { return createPool('oge_app', TEST_DB, max); }
export function ownerPool(max = 2): Pool { return createPool('oge_owner', TEST_DB, max); }
/** The human operator's DB role (0025): the only role that may confirm assisted steps, approve briefs as human, record pilot observations. */
export function operatorPool(max = 2): Pool { return createPool('oge_operator', TEST_DB, max); }
/** The Guardian signer's DB role (0031/ADR-022): the only role that may insert automatic brief decisions and complete fact-asserting onboarding steps. */
export function guardianPool(max = 2): Pool { return createPool('oge_guardian', TEST_DB, max); }
/** The release approver's DB role (0038): the only role that may insert oge.approvals. */
export function approverPool(max = 2): Pool { return createPool('oge_approver', TEST_DB, max); }
/** The independent QA reviewer's DB role (0038): the only role that may insert quality_independent / quality_technical / rights evidence. */
export function reviewerPool(max = 2): Pool { return createPool('oge_reviewer', TEST_DB, max); }

// Shared, lazily created privileged pools for test SET-UP acts that production reserves for a human/bootstrap role
// (0035: tenant creation, clearing stops, policy versions, store connections). allowExitOnIdle: an idle pool never keeps a worker alive.
let opShared: pg.Pool | null = null; let ownShared: pg.Pool | null = null; let apShared: pg.Pool | null = null; let rvShared: pg.Pool | null = null;
const shared = (role: 'oge_operator' | 'oge_owner' | 'oge_approver' | 'oge_reviewer') => new pg.Pool({ ...connectionConfig(role, TEST_DB), max: 2, idleTimeoutMillis: 2000, allowExitOnIdle: true });
/** Runs `fn` as the human operator (oge_operator role) in the given scope — what a person does through scripts/operator.ts. */
export function asOperator<T>(scope: Scope, fn: (c: Client) => Promise<T>): Promise<T> { return withScope(opShared ??= shared('oge_operator'), scope, fn); }
/** Runs `fn` as the release approver (oge_approver role, 0038) — what scripts/approver.ts does. */
export function asApprover<T>(scope: Scope, fn: (c: Client) => Promise<T>): Promise<T> { return withScope(apShared ??= shared('oge_approver'), scope, fn); }
/** Runs `fn` as the independent QA reviewer (oge_reviewer role, 0038) — what scripts/reviewer.ts does. */
export function asReviewer<T>(scope: Scope, fn: (c: Client) => Promise<T>): Promise<T> { return withScope(rvShared ??= shared('oge_reviewer'), scope, fn); }
/** Tenant creation is a bootstrap act (0035 M1: not executable by oge_app). */
export function bootstrapTenant(name: string): Promise<string> { return createTenant(ownShared ??= shared('oge_owner'), name); }

/** Creates an isolated tenant + brand for a test (tests never delete; isolation is by fresh tenant). The brand row is written by `pool`. */
export async function freshBrand(pool: Pool, label = 'test'): Promise<{ tenantId: string; brandId: string }> {
  const tenantId = await bootstrapTenant(`${label}-${randomUUID().slice(0, 8)}`);
  const brandId = randomUUID();
  await withScope(pool, { tenantId }, c => c.query(
    `INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$4,'USD','America/New_York')`,
    [brandId, tenantId, `b-${brandId.slice(0, 8)}`, `Brand ${label}`]));
  return { tenantId, brandId };
}
