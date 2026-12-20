/**
 * C1b realistic isolation check (no user secrets involved). Creates a THROWAWAY password-protected keychain under the SSD run dir,
 * restores the user's keychain search list immediately (no lasting change), stores a dummy privileged secret, and proves:
 *  1. locked keychain → OGE's readSecret (non-interactive, as any agent process would call it) is REJECTED,
 *  2. a same-uid process without the keychain password cannot unlock it,
 *  3. the login keychain does not contain the dummy (no silent fallback),
 *  4. after the holder unlocks with the password, the read works; re-lock → rejected again.
 * Output: JSON evidence. The throwaway keychain is deleted with `security delete-keychain` (our own artifact).
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SECURITY_BIN } from '../infrastructure/security/keychain.js';
import { createRunDir, cleanupRun } from '../infrastructure/storage/guardian.js';

const sec = (args: string[], input?: string) => spawnSync(SECURITY_BIN, args, { encoding: 'utf8', ...(input !== undefined && { input }) });
const dir = createRunDir('c1b-check');
const kc = path.join(dir, 'oge-admin-test.keychain-db');
const pw = crypto.randomBytes(24).toString('base64url'), dummy = crypto.randomBytes(24).toString('base64url');
const listBefore = sec(['list-keychains', '-d', 'user']).stdout.split('\n').map(x => x.trim().replace(/^"|"$/g, '')).filter(Boolean);
const res: Record<string, unknown> = {};
try {
  if (sec(['create-keychain', '-p', pw, kc]).status !== 0) throw new Error('create-keychain failed');
  sec(['list-keychains', '-d', 'user', '-s', ...listBefore]);                         // restore search list right away
  res.search_list_restored = JSON.stringify(sec(['list-keychains', '-d', 'user']).stdout.split('\n').map(x => x.trim().replace(/^"|"$/g, '')).filter(Boolean)) === JSON.stringify(listBefore);
  sec(['set-keychain-settings', '-lut', '60', kc]);
  sec(['-i'], `add-generic-password -s oge-c1b-check -a pg/oge_owner -w ${dummy} "${kc}"\n`);
  sec(['lock-keychain', kc]);
  // A locked keychain makes `security` raise a human unlock prompt; an agent process gets nothing and is killed after 4 s.
  const lockedRead = spawnSync(SECURITY_BIN, ['find-generic-password', '-s', 'oge-c1b-check', '-a', 'pg/oge_owner', '-w', kc], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000, killSignal: 'SIGKILL' });
  res.locked_read_rejected = lockedRead.status !== 0 && !lockedRead.stdout.includes(dummy);
  res.locked_read_exit = lockedRead.status;
  res.wrong_password_unlock_rejected = sec(['unlock-keychain', '-p', 'not-the-password', kc]).status !== 0;
  res.not_in_login_keychain = sec(['find-generic-password', '-s', 'oge-c1b-check', '-a', 'pg/oge_owner', '-w']).status !== 0;
  sec(['unlock-keychain', '-p', pw, kc]);
  res.holder_read_ok = sec(['find-generic-password', '-s', 'oge-c1b-check', '-a', 'pg/oge_owner', '-w', kc]).stdout.trim() === dummy;
  sec(['lock-keychain', kc]);
  res.relocked_read_rejected = spawnSync(SECURITY_BIN, ['find-generic-password', '-s', 'oge-c1b-check', '-a', 'pg/oge_owner', '-w', kc], { encoding: 'utf8', timeout: 4000, killSignal: 'SIGKILL' }).stdout?.trim() !== dummy;
} finally {
  sec(['delete-keychain', kc]);                                                          // our throwaway artifact
  sec(['list-keychains', '-d', 'user', '-s', ...listBefore]);
  cleanupRun(dir);
}
res.passed = ['search_list_restored', 'locked_read_rejected', 'wrong_password_unlock_rejected', 'not_in_login_keychain', 'holder_read_ok', 'relocked_read_rejected'].every(k => res[k] === true);
console.log(JSON.stringify(res, null, 1));
if (!res.passed) process.exit(1);
