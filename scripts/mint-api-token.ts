/**
 * Mints a scoped API token and stores it ONLY in Keychain (service oge, account api/<label>). Prints the ref, never the value.
 * Usage: tsx scripts/mint-api-token.ts <tenantId> <label> <scope,scope,...> [brandId] [ttlDays=30]
 */
import { addSecret } from '../infrastructure/security/keychain.js';
import { createPool } from '../infrastructure/database/db.js';
import { mintToken, type ApiScope } from '../apps/api/server.js';
const [tenantId, label, scopes, brandId, ttl] = process.argv.slice(2);
if (!tenantId || !label || !scopes || !/^[a-z0-9-]{3,40}$/.test(label)) { console.error('usage: mint-api-token.ts <tenantId> <label> <scopes> [brandId] [ttlDays]'); process.exit(2); }
const pool = createPool('oge_app');
const t = await mintToken(pool, { tenantId, brandId: brandId || null }, label, scopes.split(',') as ApiScope[], Number(ttl ?? 30) * 86_400_000);
addSecret(`api/${label}`, t.token); // stdin, no overwrite (audit M-7)
console.log(`token ${t.tokenId} stored as keychain:oge/api/${label}`);
await pool.end();
