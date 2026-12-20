/**
 * WP-2 release approver CLI. The Ed25519 PRIVATE key lives only in the admin keychain (guardian/release-approver/<principal>);
 * only this CLI and the loopback apps/approver process (ADR-028) read it; the main API and workers never do. Usage: tsx scripts/approver.ts <tenantId> <command> [args]     env: OGE_DB (default oge_dev)
 *   register <principal>                 new key pair: private → admin keychain, public → registry (purpose release_approval, owner role)
 *   list                                 open release_approval_request jobs
 *   show <jobId>                         FULL manifest + digest + current preflight verdict (everything except the approval itself)
 *   sign <jobId> --principal <p> --digest <sha256 shown by `show`>   refuses a changed digest; runs the FULL preflight with the new
 *                                        approval in the same transaction and rolls everything back on any denial
 *   decline <jobId> --principal <p> --reason "…"   closes the request, audited; nothing is approved
 *   auto --principal <p>                 O9 owner-delegated pass: signs only requests covered by an operator-recorded 'approve_release'
 *                                        delegation for <p> that pass critic + hard gates + preflight; everything else stays open
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createPool, withScope } from '../infrastructure/database/db.js';
import { SECURITY_BIN, adminKeychainPath, readSecret } from '../infrastructure/security/keychain.js';
import { declineApprovalRequest, listApprovalRequests, reviewApprovalRequest, signApprovalRequest } from '../apps/principals/approver.js';
import { runDelegatedApprover } from '../apps/principals/delegated-approver.js';

const [tenantId = '', cmd = '', ...rest] = process.argv.slice(2);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/; const PRINCIPAL = /^[a-z0-9][a-z0-9._-]{2,63}$/;
if (!UUID.test(tenantId) || !cmd) { console.error('usage: approver.ts <tenantId> <command> [args]  (see header)'); process.exit(2); }
const flag = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
const out = (x: unknown) => console.log(JSON.stringify(x, null, 1)); const T = { tenantId }; const db = process.env.OGE_DB ?? 'oge_dev';

if (cmd === 'register') {
  const principal = rest[0] ?? ''; if (!PRINCIPAL.test(principal)) { console.error('register <principal>'); process.exit(2); }
  const kc = adminKeychainPath(); if (!kc) { console.error('admin keychain missing — see docs/acceptance/onboarding-checklist.md step 1'); process.exit(2); }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
  const add = spawnSync(SECURITY_BIN, ['-i'], { input: `add-generic-password -s oge -a guardian/release-approver/${principal} -w ${pkcs8} "${kc}"\n`, encoding: 'utf8', timeout: 20_000 });
  if (add.status !== 0) { console.error('could not store the private key (is the admin keychain unlocked?)'); process.exit(1); }
  const owner = createPool('oge_owner', db, 1);   // registry writes need the owner role (0017)
  try { await withScope(owner, T, c => c.query(`INSERT INTO oge.evidence_signers(tenant_id, principal, public_key_pem, purpose) VALUES ($1,$2,$3,'release_approval')`, [tenantId, principal, publicKey.export({ type: 'spki', format: 'pem' }).toString()])); }
  finally { await owner.end(); }
  console.log(`release approver ${principal} registered; private key only in the admin keychain`); process.exit(0);
}

const pool = createPool('oge_approver', db, 2);   // 0038: approvals only on the approver role
try {
  const id = rest[0] && UUID.test(rest[0]) ? rest[0] : '';
  switch (cmd) {
    case 'list': out(await listApprovalRequests(pool, T)); break;
    case 'show': if (!id) throw new Error('show <jobId>'); out(await reviewApprovalRequest(pool, T, id)); break;
    case 'sign': {
      const principal = flag('principal') ?? ''; const digest = flag('digest') ?? '';
      if (!id || !PRINCIPAL.test(principal) || !/^[0-9a-f]{64}$/.test(digest)) throw new Error('sign <jobId> --principal <p> --digest <sha256 from show>');
      const privateKey = crypto.createPrivateKey({ key: Buffer.from(readSecret(`keychain:oge/guardian/release-approver/${principal}`), 'base64url'), format: 'der', type: 'pkcs8' });
      out(await signApprovalRequest(pool, T, id, { principal, privateKey, expectDigest: digest })); break;
    }
    case 'auto': {
      const principal = flag('principal') ?? ''; if (!PRINCIPAL.test(principal)) throw new Error('auto --principal <p>');
      const privateKey = crypto.createPrivateKey({ key: Buffer.from(readSecret(`keychain:oge/guardian/release-approver/${principal}`), 'base64url'), format: 'der', type: 'pkcs8' });
      out(await runDelegatedApprover(pool, T, { principal, privateKey })); break;
    }
    case 'decline': {
      const principal = flag('principal') ?? ''; if (!id || !PRINCIPAL.test(principal)) throw new Error('decline <jobId> --principal <p> --reason "…"');
      out(await declineApprovalRequest(pool, T, id, { principal, reason: flag('reason') ?? '' })); break;
    }
    default: console.error(`unknown command ${cmd}`); process.exitCode = 2;
  }
} catch (e) { console.error(`refused: ${(e as Error).message}`); process.exitCode = 1; } finally { await pool.end(); }
