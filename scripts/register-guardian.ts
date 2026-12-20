/**
 * Registers the Guardian signer (ADR-022): generates an Ed25519 key pair, stores the PRIVATE key only in the admin keychain as
 * `guardian/decision-signer` (must exist and be unlocked by its holder; an existing item is never overwritten), and registers the
 * PUBLIC key for a tenant under purposes `guardian_decision` and `guardian_fact` (owner role; PRIVILEGED registry write, 0017).
 * Usage: tsx scripts/register-guardian.ts <tenantId> [principal=guardian-signer]
 * For a second tenant: key already exists → pass --reuse to register the stored key's public half (derived from the private key).
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createPool, withScope } from '../infrastructure/database/db.js';
import { SECURITY_BIN, adminKeychainPath, readSecret } from '../infrastructure/security/keychain.js';

const args = process.argv.slice(2).filter(a => !a.startsWith('--')); const reuse = process.argv.includes('--reuse');
const [tenantId, principal = 'guardian-signer'] = args;
if (!tenantId || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(principal)) { console.error('usage: register-guardian.ts <tenantId> [principal] [--reuse]'); process.exit(2); }
const kc = adminKeychainPath(); if (!kc) { console.error('admin keychain missing — the Guardian key must not live in the login keychain (docs/acceptance/onboarding-checklist.md step 1)'); process.exit(2); }
let publicKey: crypto.KeyObject;
if (reuse) publicKey = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.from(readSecret('keychain:oge/guardian/decision-signer'), 'base64url'), format: 'der', type: 'pkcs8' }));
else {
  const kp = crypto.generateKeyPairSync('ed25519'); publicKey = kp.publicKey;
  const pkcs8 = kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
  const add = spawnSync(SECURITY_BIN, ['-i'], { input: `add-generic-password -s oge -a guardian/decision-signer -w ${pkcs8} "${kc}"\n`, encoding: 'utf8', timeout: 20_000 });
  if (add.status !== 0) { console.error('could not store the private key (locked keychain, or the item already exists — use --reuse)'); process.exit(1); }
}
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const pool = createPool('oge_owner');
try { await withScope(pool, { tenantId }, async c => { for (const purpose of ['guardian_decision', 'guardian_fact'])
  await c.query(`INSERT INTO oge.evidence_signers(tenant_id, principal, public_key_pem, purpose) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [tenantId, principal, pem, purpose]); }); }
finally { await pool.end(); }
console.log(`guardian ${principal} registered for tenant (purposes guardian_decision, guardian_fact); private key only in the admin keychain`);
