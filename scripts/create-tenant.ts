/** Creates a tenant via the bootstrap definer function and prints its id. A human/bootstrap act: runs as the operator role (0035 M1,
 *  oge_app may not create tenants). Usage: tsx scripts/create-tenant.ts <name> */
import { createPool, createTenant } from '../infrastructure/database/db.js';
const p = createPool('oge_operator', process.env.OGE_DB ?? 'oge_dev', 1);
console.log(await createTenant(p, process.argv[2] ?? `tenant-${Date.now()}`)); await p.end();
