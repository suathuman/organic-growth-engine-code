import { addSecret, readSecret } from '../../infrastructure/security/keychain.js';
import type { SecretStore } from './types.js';

const REF = /^keychain:oge\/([A-Za-z0-9/_.-]+)$/;
const VALUE = /^[A-Za-z0-9_\-.~+/=]{16,512}$/;
/** Provider tokens are opaque but Keychain-writable here; anything else is refused (never silently altered). */
export function assertStorable(value: string) { if (!VALUE.test(value)) throw new Error('token has characters/length the Keychain writer does not support'); }

/** Production store: macOS Keychain (service=oge) via keychain.ts. Not used by tests. */
export const keychainStore: SecretStore = {
  put(account, value) { assertStorable(value); return addSecret(account, value); },
  read(ref) { return readSecret(ref); },
  has(ref) { try { readSecret(ref); return true; } catch { return false; } },
};

/** In-memory test double with the same contract (no overwrite, same ref shape, same value restrictions). */
export class MemorySecretStore implements SecretStore {
  private m = new Map<string, string>();
  put(account: string, value: string) {
    if (!/^[A-Za-z0-9/_.-]{1,100}$/.test(account)) throw new Error('invalid secret account');
    assertStorable(value);
    const ref = `keychain:oge/${account}`;
    if (this.m.has(ref)) throw new Error(`secret already exists: ${ref} (refusing to overwrite)`);
    this.m.set(ref, value); return ref;
  }
  read(ref: string) { if (!REF.test(ref) || !this.m.has(ref)) throw new Error(`secret not found in Keychain: ${ref}`); return this.m.get(ref)!; }
  has(ref: string) { return this.m.has(ref); }
  /** test-only: every stored value (for leak scans) */
  values(): string[] { return [...this.m.values()]; }
  refs(): string[] { return [...this.m.keys()]; }
}
