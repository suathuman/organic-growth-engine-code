/**
 * Registers an independent reviewer (C1b): generates an Ed25519 key pair, stores the PRIVATE key only in the admin keychain
 * (must exist and be unlocked by its holder), and registers the PUBLIC key for a tenant (operator/tenant session).
 * Usage: tsx scripts/register-reviewer.ts <tenantId> <principal>
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createPool, withScope } from '../infrastructure/database/db.js';
import { SECURITY_BIN, adminKeychainPath } from '../infrastructure/security/keychain.js';

const [tenantId, principal] = process.argv.slice(2);
if (!tenantId || !principal || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(principal)) { console.error('usage: register-reviewer.ts <tenantId> <principal>'); process.exit(2); }
const kc = adminKeychainPath(); if (!kc) { console.error('admin keychain missing — see docs/acceptance/onboarding-checklist.md step 1'); process.exit(2); }
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
const add = spawnSync(SECURITY_BIN, ['-i'], { input: `add-generic-password -s oge -a guardian/evidence-signer/${principal} -w ${pkcs8} "${kc}"\n`, encoding: 'utf8', timeout: 20_000 });
if (add.status !== 0) { console.error('could not store the private key (is the admin keychain unlocked?)'); process.exit(1); }
const pool = createPool('oge_owner');   // privileged: registry writes need the owner role (0017)
await withScope(pool, { tenantId }, c => c.query(`INSERT INTO oge.evidence_signers(tenant_id, principal, public_key_pem) VALUES ($1,$2,$3)`, [tenantId, principal, publicKey.export({ type: 'spki', format: 'pem' }).toString()]));
await pool.end();
console.log(`reviewer ${principal} registered; private key only in the admin keychain`);
