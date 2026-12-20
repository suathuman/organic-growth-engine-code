/**
 * Audit 2026-11-28 (H1, H2, H4) regressions on real PG through oge_app. Each test names the exact rule it proves and asserts
 * the specific error (not a bare toThrow), so removing the rule makes the test fail.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, asOperator, freshBrand } from '../helpers/db.js';
import { createAccount, reserve, newIdempotencyKey } from '../../guardian/budgets/ledger.js';
import { enqueue, claim } from '../../engines/orchestrator/tasks.js';
import { ingest } from '../../infrastructure/queues/inbox.js';

let pool: Pool; let A: { tenantId: string; brandId: string }; let B2: string;
const T = () => ({ tenantId: A.tenantId }); const AB2 = () => ({ tenantId: A.tenantId, brandId: B2 });
const now = new Date(), end = new Date(Date.now() + 86400_000);
beforeAll(async () => {
  pool = appPool(4); A = await freshBrand(pool, 'hard-a'); B2 = randomUUID();
  await withScope(pool, T(), c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,'b2','USD','America/New_York')`, [B2, A.tenantId, `b2-${B2.slice(0, 8)}`]));
});
afterAll(async () => { await pool.end(); });

describe('H1: budget chain cannot be detached through an invisible parent', () => {
  it('brand A cannot hang an account under brand B2’s (invisible) account, even with raw SQL', async () => {
    const root = await createAccount(pool, T(), { parentId: null, scopeKind: 'overall', scopeRef: `r-${randomUUID()}`, currency: 'USD', limitMinor: 1000, periodStart: now, periodEnd: end });
    const b2acct = await createAccount(pool, T(), { parentId: root, scopeKind: 'brand', scopeRef: B2, brandId: B2, currency: 'USD', limitMinor: 10, periodStart: now, periodEnd: end });
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.budget_accounts(tenant_id, parent_id, scope_kind, scope_ref, currency, limit_minor, period_start, period_end, brand_id) VALUES ($1,$2,'campaign','evil','USD',700,now(),now()+interval '1 day',$3)`,
      [A.tenantId, b2acct, A.brandId]))).rejects.toThrow(/parent budget account not visible/);
  });
});

describe('H4: amounts and tenant-only state are not writable from a brand session', () => {
  it('raw UPDATE of reserved/settled (outside the ledger) is refused — even by a tenant session', async () => {
    const root = await createAccount(pool, T(), { parentId: null, scopeKind: 'overall', scopeRef: `r-${randomUUID()}`, currency: 'USD', limitMinor: 1000, periodStart: now, periodEnd: end });
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.budget_accounts SET reserved_minor=1000 WHERE id=$1`, [root]))).rejects.toThrow(/only through the ledger/);
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.budget_accounts SET settled_minor=7 WHERE id=$1`, [root]))).rejects.toThrow(/only through the ledger/);
    const leaf = await createAccount(pool, A, { parentId: root, scopeKind: 'brand', scopeRef: A.brandId, currency: 'USD', limitMinor: 100, periodStart: now, periodEnd: end });
    expect((await reserve(pool, A, { leafAccountId: leaf, idempotencyKey: newIdempotencyKey(), amountMinor: 5, currency: 'USD' })).status).toBe('RESERVED'); // ledger path still works
  });
  it('job_attempts of another brand are invisible; inbox has no brand access; actor writes need a tenant session; policy/tenant writes are operator-only (0035)', async () => {
    await enqueue(pool, AB2(), { kind: 'k', operation: 'op', logicalId: `j-${randomUUID()}`, revision: 1, payload: {}, autonomyClass: 'A0' });
    const l = (await claim(pool, AB2(), 'w'))!;
    expect((await withScope(pool, A, c => c.query(`SELECT 1 FROM oge.job_attempts WHERE job_id=$1`, [l.jobId]))).rowCount).toBe(0);
    expect((await withScope(pool, AB2(), c => c.query(`SELECT 1 FROM oge.job_attempts WHERE job_id=$1`, [l.jobId]))).rowCount).toBe(1);
    await ingest(pool, T(), { provider: 'shopify', providerAccountRef: 's', eventId: `e-${randomUUID()}`, topic: 'orders/paid', body: Buffer.from(randomUUID()) });
    expect((await withScope(pool, A, c => c.query(`SELECT count(*)::int n FROM oge.inbox`))).rows[0].n).toBe(0);
    await expect(ingest(pool, A, { provider: 'shopify', providerAccountRef: 's', eventId: `e-${randomUUID()}`, topic: 'orders/paid', body: Buffer.from(randomUUID()) })).rejects.toThrow(/row-level security/);
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.policy_versions(tenant_id, version, digest, body, active) VALUES ($1,99,repeat('a',64),'{}',true)`, [A.tenantId]))).rejects.toThrow(/permission denied/);   // 0035: no app privilege at all
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.actor_registry(tenant_id, actor_id) VALUES ($1,'x/y')`, [A.tenantId]))).rejects.toThrow(/row-level security/);
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.tenants SET name='hijack' WHERE id=$1`, [A.tenantId]))).rejects.toThrow(/permission denied/);
  });
  it('stops: brand session cannot raise a tenant stop; no app session can lift any stop', async () => {
    await expect(withScope(pool, A, c => c.query(`INSERT INTO oge.stops(tenant_id, level, reason, requested_by) VALUES ($1,'tenant','x','y')`, [A.tenantId]))).rejects.toThrow(/row-level security/);
    await withScope(pool, A, c => c.query(`INSERT INTO oge.stops(tenant_id, level, target_id, reason, requested_by) VALUES ($1,'brand',$2,'x','y')`, [A.tenantId, A.brandId]));
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.stops SET active=false WHERE tenant_id=$1`, [A.tenantId]))).rejects.toThrow(/permission denied/);
    // 0035 (Sec-H2): a TENANT session of the app role is just as unable to lift it (the GUC is forgeable); only the operator role can.
    await expect(withScope(pool, T(), c => c.query(`UPDATE oge.stops SET active=false WHERE tenant_id=$1`, [A.tenantId]))).rejects.toThrow(/permission denied/);
    expect((await asOperator(T(), c => c.query(`UPDATE oge.stops SET active=false WHERE tenant_id=$1`, [A.tenantId]))).rowCount).toBeGreaterThan(0);
  });
  it('brand session cannot flip its own status / reference flag (gate inputs)', async () => {
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.brands SET status='ACTIVE' WHERE id=$1`, [A.brandId]))).rejects.toThrow(/cannot change brand status/);
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.brands SET is_reference=true WHERE id=$1`, [A.brandId]))).rejects.toThrow(/cannot change brand status/);
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.brands SET name='Renamed' WHERE id=$1`, [A.brandId]))).resolves.toBeDefined(); // profile edits stay allowed
  });
});

describe('H2: rows an approval relies on are immutable after the fact', () => {
  const scope = () => withScope(pool, A, c => c.query(`INSERT INTO oge.permission_scopes(tenant_id, brand_id, principal, operation, autonomy_class, allowed_providers, markets, permission_epoch, policy_version, approved_by, expires_at)
    VALUES ($1,$2,'p','publish_short_video','A2','{meta}','{US}',1,1,'u',now()+interval '1 day') RETURNING id`, [A.tenantId, A.brandId]).then(r => r.rows[0].id as string));
  it('scope: no field change; revoke is one-way', async () => {
    const id = await scope();
    for (const set of [`rate_limit_per_day=999`, `max_amount_minor=999999`, `markets='{US,DE}'`, `expires_at=now()+interval '9 days'`])
      await expect(withScope(pool, A, c => c.query(`UPDATE oge.permission_scopes SET ${set} WHERE id=$1`, [id]))).rejects.toThrow(/permission scope is immutable/);
    await withScope(pool, A, c => c.query(`UPDATE oge.permission_scopes SET revoked_at=now() WHERE id=$1`, [id]));
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.permission_scopes SET revoked_at=NULL WHERE id=$1`, [id]))).rejects.toThrow(/revocation is permanent/);
  });
  it('capability: only downgrades in place (BLOCKED / earlier expiry); upgrades need a new revision', async () => {
    const acct = await withScope(pool, A, c => c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id) VALUES ($1,$2,'facebook',$3) RETURNING id`, [A.tenantId, A.brandId, String(Date.now())]).then(r => r.rows[0].id));
    const cap = await withScope(pool, A, c => c.query(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, paid, policy_version, valid_until) VALUES ($1,$2,$3,'meta','facebook','publish_short_video','v27.0','DOC_VERIFIED',false,1,now()+interval '1 day') RETURNING id`, [A.tenantId, A.brandId, acct]).then(r => r.rows[0].id));
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.capability_registry SET status='LIVE_VERIFIED' WHERE id=$1`, [cap]))).rejects.toThrow(/only downgrade/);
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.capability_registry SET allowed_automation='true' WHERE id=$1`, [cap]))).rejects.toThrow(/only downgrade/);
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.capability_registry SET valid_until=now()+interval '30 days' WHERE id=$1`, [cap]))).rejects.toThrow(/only downgrade/);
    await withScope(pool, A, c => c.query(`UPDATE oge.capability_registry SET status='BLOCKED', valid_until=now()+interval '1 hour' WHERE id=$1`, [cap]));
    // account identity + epoch monotonicity
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.account_registry SET provider_subject_id='1234567' WHERE id=$1`, [acct]))).rejects.toThrow(/identity is immutable/);
    await withScope(pool, A, c => c.query(`UPDATE oge.account_registry SET permission_epoch=permission_epoch+1 WHERE id=$1`, [acct]));
    await expect(withScope(pool, A, c => c.query(`UPDATE oge.account_registry SET permission_epoch=1 WHERE id=$1`, [acct]))).rejects.toThrow(/never decreases/);
  });
});
