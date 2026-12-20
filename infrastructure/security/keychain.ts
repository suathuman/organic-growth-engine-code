import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path: never resolve `security` via PATH (audit M-7). */
export const SECURITY_BIN = '/usr/bin/security';

/** Secret references look like `keychain:oge/<account>`. Values never enter logs, DB, git or prompts. */
const REF = /^keychain:oge\/([A-Za-z0-9/_.-]+)$/;

export function isSecretRef(ref: string): boolean { return REF.test(ref); }

/**
 * C1b (Directive 003): privileged secrets (owner/backup/superuser DB roles, Guardian signing keys) live in a SEPARATE keychain
 * with its own password and auto-lock (`daten/secure/oge-admin.keychain-db`, created by the operator). When that keychain
 * exists, privileged refs are read ONLY from it (no fallback to the login keychain). The app runtime needs only
 * keychain:oge/pg/oge_app, which stays in the login keychain.
 */
export const PRIVILEGED = /^(pg\/oge_(owner|backup|super|operator|guardian|approver|reviewer)|guardian\/.+)$/;
export function adminKeychainPath(): string | null {
  const p = process.env.OGE_ADMIN_KEYCHAIN ?? path.join(path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))))), 'daten/secure/oge-admin.keychain-db');
  return fs.existsSync(p) ? p : null;
}
export function readSecret(ref: string): string {
  const m = REF.exec(ref);
  if (!m) throw new Error('invalid secret reference');
  const admin = PRIVILEGED.test(m[1]!) ? adminKeychainPath() : null;
  try {
    // A LOCKED admin keychain makes `security` wait for a human unlock prompt: privileged reads time out and fail closed instead
    // of hanging an agent process (the prompt itself requires the holder's password — that is the isolation).
    return execFileSync(SECURITY_BIN, ['find-generic-password', '-s', 'oge', '-a', m[1]!, '-w', ...(admin ? [admin] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...(admin && { timeout: 5000, killSignal: 'SIGKILL' as const }) }).trimEnd();
  } catch {
    throw new Error(`secret not found in Keychain: ${ref}`); // ref only, never value
  }
}

/**
 * Stores a NEW secret (audit M-7): value passed via stdin to `security -i` (never argv → not visible in `ps`), and an existing
 * item is NEVER overwritten (no -U) — rotation must be an explicit, separate operation.
 */
export function addSecret(account: string, value: string): string {
  if (!/^[A-Za-z0-9/_.-]{1,100}$/.test(account)) throw new Error('invalid secret account');
  if (!/^[A-Za-z0-9_\-.~+/=]{16,512}$/.test(value)) throw new Error('secret value has unsupported characters for security -i');
  const exists = spawnSync(SECURITY_BIN, ['find-generic-password', '-s', 'oge', '-a', account], { stdio: 'ignore' });
  if (exists.status === 0) throw new Error(`secret already exists: keychain:oge/${account} (refusing to overwrite)`);
  if (exists.status !== 44) throw new Error(`keychain unavailable (exit ${exists.status})`);
  const r = spawnSync(SECURITY_BIN, ['-i'], { input: `add-generic-password -s oge -a ${account} -w ${value}\n`, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('keychain write failed');
  return `keychain:oge/${account}`;
}
