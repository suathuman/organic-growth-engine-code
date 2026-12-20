/**
 * Meta token import CLI (fallback when Facebook Login refuses the loopback redirect URI; see docs/runbooks/go-live-scalpriva.md).
 * The owner first pastes a USER access token (Graph API Explorer / app dashboard, OGE app selected) into a HIDDEN prompt:
 *     security add-generic-password -s oge -a oauth/import/<label> -w
 * Usage: OGE_OPERATOR=<name> tsx scripts/token-import.ts <tenantId> <brandId> --platform facebook|instagram --slot oauth/import/<label> [--subject <id>] [--apply]
 * Dry-run (default): debug_token check + the Pages / Instagram accounts that would be bound; nothing is stored.
 * --apply: long-lived exchange, re-check, bind through the OAuth callback path (Keychain refs, account row, Guardian attestation), audit row.
 * Run once for `facebook` and once for `instagram` (path B: Instagram is bound through the same Facebook-Login user token). Never prints a token.
 * env: OGE_DB (default oge_dev), OGE_GUARDIAN_SOCKET (default daten/run/guardian.sock; absent → account stays OWNERSHIP_READBACK until attested).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createPool } from '../infrastructure/database/db.js';
import { PROJECT_DIR } from '../infrastructure/database/config.js';
import { PROVIDERS } from '../integrations/oauth/providers.js';
import { productionOAuthDeps } from '../apps/api/oauth-prod.js';
import { GuardianClient } from '../guardian/signer/socket.js';
import { ImportError, importMetaToken } from '../engines/account-manager/token-import.js';

const [tenantId = '', brandId = '', ...rest] = process.argv.slice(2);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const flag = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
const platform = flag('platform'); const slot = flag('slot') ?? '';
if (!UUID.test(tenantId) || !UUID.test(brandId) || (platform !== 'facebook' && platform !== 'instagram') || !slot) { console.error('usage: token-import.ts <tenantId> <brandId> --platform facebook|instagram --slot oauth/import/<label> [--subject <id>] [--apply]'); process.exit(2); }
const db = process.env.OGE_DB ?? 'oge_dev';
const pool = createPool('oge_app', db, 2);          // same role as the callback process; the operator role is not needed (no onboarding run involved)
try {
  const d = { ...productionOAuthDeps(pool, db), providers: PROVIDERS };
  const socket = process.env.OGE_GUARDIAN_SOCKET ?? path.join(PROJECT_DIR, 'daten/run/guardian.sock');
  if (fs.existsSync(socket) && fs.statSync(socket).isSocket()) d.guardian = new GuardianClient(socket); else console.error(`note: no Guardian socket at ${socket}; the account stays OWNERSHIP_READBACK until the Guardian attests it`);
  const r = await importMetaToken(d, { tenantId, brandId }, { platform, slot, actor: process.env.OGE_OPERATOR ?? '', apply: rest.includes('--apply'), ...(flag('subject') && { pick: flag('subject')! }) });
  console.log(JSON.stringify(r, null, 1));
  if (r.mode === 'dry-run') console.error('dry-run: nothing stored. Re-run with --apply to exchange and bind.');
} catch (e) { console.error(`refused: ${e instanceof ImportError ? e.message : String((e as Error).message).slice(0, 200)}`); process.exitCode = 1; } finally { await pool.end(); }
