/**
 * Child process for T19 crash tests. Claims one job, optionally records an IN_FLIGHT outbox effect
 * (simulating "network call started"), prints READY <token> and then blocks until killed with SIGKILL.
 * Usage: tsx crash-worker.ts <tenantId> <mode: before_dispatch|after_dispatch> <leaseMs>
 */
import { createPool, withScope } from '../../infrastructure/database/db.js';
import { claim, assertFence, sha256Hex } from '../../engines/orchestrator/tasks.js';

const [tenantId, mode, leaseMs] = process.argv.slice(2) as [string, string, string];
const pool = createPool('oge_app', 'oge_test', 2);
const lease = await claim(pool, { tenantId }, `crash-worker-${process.pid}`, Number(leaseMs));
if (!lease) { console.log('NOJOB'); process.exit(3); }
if (mode === 'after_dispatch') {
  await withScope(pool, { tenantId }, async c => {
    await assertFence(c, lease);
    await c.query(`INSERT INTO oge.outbox(tenant_id, brand_id, job_id, logical_effect_key, provider, operation, payload, payload_sha256, state, fencing_token)
                   VALUES ($1,$2,$3,$4,'mock','publish','{}'::jsonb,$5,'IN_FLIGHT',$6)`,
      [tenantId, lease.brandId, lease.jobId, sha256Hex(`effect-${lease.jobId}`), sha256Hex('{}'), lease.token]);
  });
}
console.log(`READY ${lease.token} ${lease.jobId}`);
setInterval(() => undefined, 1 << 30); // block forever; parent sends SIGKILL
