/**
 * Loads the release approver's Ed25519 private key the same way scripts/approver.ts does: admin keychain item
 * `guardian/release-approver/<principal>` holds base64url PKCS8 DER. Called PER CONFIRM and never cached: this process keeps no standing key.
 * Failures carry no detail (no path, no stderr, no value): the caller maps them to a clean 503.
 */
import crypto from 'node:crypto';
import { readSecret } from '../../infrastructure/security/keychain.js';

export function makeKeyLoader(keyRef: string, read: (ref: string) => string = readSecret): () => crypto.KeyObject {
  return () => {
    try { return crypto.createPrivateKey({ key: Buffer.from(read(keyRef), 'base64url'), format: 'der', type: 'pkcs8' }); }
    catch { throw new Error('approver_key_unavailable'); }
  };
}
