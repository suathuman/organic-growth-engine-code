/**
 * C1b remediation helper (Directive 003). Copies privileged OGE secrets from the login keychain into the separate, password-
 * protected admin keychain, verifies each copy byte-for-byte, and prints (does NOT run) the commands that remove the login copies.
 * Prerequisite — run by the operator, who chooses the password (never typed into chat):
 *   security create-keychain -P "/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/daten/secure/oge-admin.keychain-db"
 *   security set-keychain-settings -lut 300 "/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/daten/secure/oge-admin.keychain-db"
 * Usage: tsx scripts/admin-keychain-migrate.ts   (keychain must be unlocked: security unlock-keychain <path>)
 */
import { spawnSync } from 'node:child_process';
import { SECURITY_BIN, adminKeychainPath } from '../infrastructure/security/keychain.js';

const ACCOUNTS = ['pg/oge_owner', 'pg/oge_backup', 'pg/oge_super', 'pg/oge_operator', 'pg/oge_guardian', 'pg/oge_approver', 'pg/oge_reviewer', 'guardian/decision-signer', 'guardian/approval-hmac', 'guardian/evidence-hmac'];
const kc = adminKeychainPath(); if (!kc) { console.error('admin keychain not found — create it first (see header)'); process.exit(2); }
const read = (acct: string, keychain?: string) => spawnSync(SECURITY_BIN, ['find-generic-password', '-s', 'oge', '-a', acct, '-w', ...(keychain ? [keychain] : [])], { encoding: 'utf8' });
const removals: string[] = [];
for (const a of ACCOUNTS) {
  const src = read(a, process.env.HOME + '/Library/Keychains/login.keychain-db');
  if (src.status !== 0) { console.log(`${a}: not in login keychain (skip)`); continue; }
  const v = src.stdout.replace(/\n$/, '');
  if (read(a, kc).status !== 0) {
    const add = spawnSync(SECURITY_BIN, ['-i'], { input: `add-generic-password -s oge -a ${a} -w ${v} "${kc}"\n`, encoding: 'utf8' });
    if (add.status !== 0) { console.error(`${a}: copy failed`); process.exit(1); }
  }
  const chk = read(a, kc);
  if (chk.status !== 0 || chk.stdout.replace(/\n$/, '') !== v) { console.error(`${a}: verification FAILED — nothing removed`); process.exit(1); }
  console.log(`${a}: copied + verified in admin keychain`);
  removals.push(`security delete-generic-password -s oge -a ${a} ~/Library/Keychains/login.keychain-db`);
}
console.log('\nAfter you have tested `pnpm migrate` with the admin keychain, remove the login copies yourself:\n' + removals.join('\n'));
