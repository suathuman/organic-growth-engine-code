/**
 * WP-2 independent QA reviewer CLI. The Ed25519 PRIVATE key lives only in the admin keychain (guardian/evidence-signer/<principal>,
 * created by scripts/register-reviewer.ts). Usage: tsx scripts/reviewer.ts <tenantId> <command> [args]     env: OGE_DB (default oge_dev)
 *   queue                      open qa_review_request jobs
 *   show <jobId>               brief, measured QC report, asset row and its CAS key (open the exact bytes before judging)
 *   attest <jobId> --principal <p> --independent PASS|FAIL --technical PASS|FAIL --rights PASS|FAIL
 * Every verdict must be given explicitly; nothing defaults to PASS.
 */
import crypto from 'node:crypto';
import { createPool } from '../infrastructure/database/db.js';
import { readSecret } from '../infrastructure/security/keychain.js';
import { attestQaRequest, listQaRequests, showQaRequest } from '../apps/principals/reviewer.js';

const [tenantId = '', cmd = '', ...rest] = process.argv.slice(2);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
if (!UUID.test(tenantId) || !cmd) { console.error('usage: reviewer.ts <tenantId> <command> [args]  (see header)'); process.exit(2); }
const flag = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
const verdict = (n: string) => { const v = (flag(n) ?? '').toUpperCase(); if (v !== 'PASS' && v !== 'FAIL') throw new Error(`--${n} PASS|FAIL is required`); return v as 'PASS' | 'FAIL'; };
const out = (x: unknown) => console.log(JSON.stringify(x, null, 1)); const T = { tenantId };
const pool = createPool('oge_reviewer', process.env.OGE_DB ?? 'oge_dev', 2);   // 0038: QA/rights evidence only on the reviewer role
try {
  const id = rest[0] && UUID.test(rest[0]) ? rest[0] : '';
  switch (cmd) {
    case 'queue': out(await listQaRequests(pool, T)); break;
    case 'show': if (!id) throw new Error('show <jobId>'); out(await showQaRequest(pool, T, id)); break;
    case 'attest': {
      const principal = flag('principal') ?? ''; if (!id || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(principal)) throw new Error('attest <jobId> --principal <p> …');
      const verdicts = { quality_independent: verdict('independent'), quality_technical: verdict('technical'), rights: verdict('rights') };
      const privateKey = crypto.createPrivateKey({ key: Buffer.from(readSecret(`keychain:oge/guardian/evidence-signer/${principal}`), 'base64url'), format: 'der', type: 'pkcs8' });
      out(await attestQaRequest(pool, T, id, { principal, privateKey, verdicts })); break;
    }
    default: console.error(`unknown command ${cmd}`); process.exitCode = 2;
  }
} catch (e) { console.error(`refused: ${(e as Error).message}`); process.exitCode = 1; } finally { await pool.end(); }
