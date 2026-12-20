/**
 * Guardian signer daemon (ADR-022). Runs as a SEPARATE process (ideally a separate OS account / launchd job) that holds
 *  - the Ed25519 private key `guardian/decision-signer` (admin keychain, PRIVILEGED), and
 *  - the oge_guardian DB password `pg/oge_guardian` (admin keychain, PRIVILEGED).
 * It serves GuardianApi on a Unix socket (0600). Assembly: guardian/signer/daemon.ts (provider readbacks bound; see there).
 * Usage: OGE_GUARDIAN_SOCKET=/path/guardian.sock tsx scripts/guardian-signerd.ts
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { createPool } from '../infrastructure/database/db.js';
import { readSecret } from '../infrastructure/security/keychain.js';
import { buildGuardianDaemon } from '../guardian/signer/daemon.js';
import { fetchOAuthTransport } from '../integrations/oauth/http.js';
import { keychainStore } from '../integrations/oauth/secret-store.js';
import { serveGuardian } from '../guardian/signer/socket.js';
import { PROJECT_DIR } from '../infrastructure/database/config.js';

const socketPath = process.env.OGE_GUARDIAN_SOCKET ?? path.join(PROJECT_DIR, 'daten/run/guardian.sock');
const privateKey = crypto.createPrivateKey({ key: Buffer.from(readSecret('keychain:oge/guardian/decision-signer'), 'base64url'), format: 'der', type: 'pkcs8' });
// WP-2: provider readbacks (ownership / health) are bound — the Guardian reads each account's own credential via token_ref and asks
// the provider itself. generation (H4, 0036): bound with the production generation adapter (matrix HF-04, plan WP-8); until then
// completion refuses and generation jobs stay RUNNING (fail closed). Crosspost readback: not offered by the providers' APIs → refuses.
// WP-3: the verified TikTok media host comes from the Guardian's OWN environment (https only); unset → eligibility attestations refuse
let tiktokMediaHost: string | undefined; try { const u = new URL(process.env.OGE_TIKTOK_BUSINESS_MEDIA_BASE ?? ''); if (u.protocol === 'https:') tiktokMediaHost = u.hostname; } catch { tiktokMediaHost = undefined; }
const svc = buildGuardianDaemon({ pool: createPool('oge_guardian'), privateKey, http: fetchOAuthTransport(), secrets: keychainStore, ...(tiktokMediaHost && { tiktokMediaHost }) });
const srv = await serveGuardian(svc, socketPath);
console.log(`guardian signer listening on ${socketPath}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void srv.close().then(() => process.exit(0)); });
