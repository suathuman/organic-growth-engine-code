/**
 * WP-2 operator console CLI (oge_operator role only; credentials: Keychain `pg/oge_operator`, admin keychain after C1b).
 * Usage: tsx scripts/operator.ts <tenantId> <command> [args]     env: OGE_DB (default oge_dev), OGE_OPERATOR (your name, required for acts)
 *   tasks                                   open human tasks with the exact command that resolves each
 *   briefs | brief-show <id> | brief-approve <id> --yes
 *   quarantine | quarantine-confirm <pubId> --note "…" --account <extId> --visibility public|private --labels own,synthetic,paid
 *              | quarantine-withdraw <pubId> --note "…"
 *   unclear    | unclear-exists <pubId> --remote-id <id> --note "…" | unclear-absent <pubId> --note "…"
 *   task-show <taskId> | task-retry <taskId> --note "…" | qc-regenerate <taskId> --note "…"
 *              | task-close <taskId> --outcome resolved|dismissed --note "…"     (other task types; see apps/operator/tasks.ts)
 *   escalations [--brand <id>] | escalation-show <id> | escalation-resolve <id> --outcome resolved|dismissed --note "…"   (community; apps/operator/escalations.ts)
 * Read commands print JSON. Acts print the result; every act is audited in the database with the operator name and note.
 */
import { createPool } from '../infrastructure/database/db.js';
import { approveBrief, draftBriefs, openTasks, quarantine, showBrief, unclear } from '../apps/operator/console.js';
import { closeTask, qcRegenerate, retryJob, showTask } from '../apps/operator/tasks.js';
import { listEscalations, resolveEscalation, showEscalation } from '../apps/operator/escalations.js';

const [tenantId = '', cmd = '', ...rest] = process.argv.slice(2);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
if (!UUID.test(tenantId) || !cmd) { console.error('usage: operator.ts <tenantId> <command> [args]  (see header)'); process.exit(2); }
const flag = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
const has = (n: string) => rest.includes(`--${n}`);
const id = rest[0] && !rest[0].startsWith('--') ? rest[0] : '';
const who = () => { const o = process.env.OGE_OPERATOR ?? ''; if (o.trim().length < 2) { console.error('set OGE_OPERATOR=<your name> for acts'); process.exit(2); } return o; };
const needId = () => { if (!UUID.test(id)) { console.error(`${cmd}: needs an id`); process.exit(2); } return id; };
const pool = createPool('oge_operator', process.env.OGE_DB ?? 'oge_dev', 2);
const T = { tenantId }; const out = (x: unknown) => console.log(JSON.stringify(x, null, 1));
try {
  switch (cmd) {
    case 'tasks': out(await openTasks(pool, T)); break;
    case 'briefs': out(await draftBriefs(pool, T)); break;
    case 'brief-show': out(await showBrief(pool, T, needId())); break;
    case 'brief-approve': { const b = await showBrief(pool, T, needId()); out(b); out(await approveBrief(pool, T, id, who(), has('yes'))); break; }
    case 'quarantine': out(await quarantine.list(pool, T)); break;
    case 'quarantine-confirm': { const l = (flag('labels') ?? '').split(',');
      out(await quarantine.resolve(pool, T, needId(), 'confirm', who(), { note: flag('note') ?? '', url: flag('url'),
        observed: { accountExternalId: flag('account') ?? '', visibility: flag('visibility') ?? '', labels: { own_brand: l.includes('own'), synthetic: l.includes('synthetic'), paid_partnership: l.includes('paid') } } })); break; }
    case 'quarantine-withdraw': out(await quarantine.resolve(pool, T, needId(), 'withdraw', who(), { note: flag('note') ?? '', url: flag('url') })); break;
    case 'unclear': out(await unclear.list(pool, T)); break;
    case 'unclear-exists': out(await unclear.resolve(pool, T, needId(), 'exists', who(), { note: flag('note') ?? '', remoteId: flag('remote-id'), url: flag('url') })); break;
    case 'unclear-absent': out(await unclear.resolve(pool, T, needId(), 'absent', who(), { note: flag('note') ?? '', url: flag('url') })); break;
    case 'task-show': out(await showTask(pool, T, needId())); break;
    case 'task-retry': out(await retryJob(pool, T, needId(), { operator: who(), note: flag('note') ?? '' })); break;
    case 'qc-regenerate': out(await qcRegenerate(pool, T, needId(), { operator: who(), note: flag('note') ?? '' })); break;
    case 'escalations': out(await listEscalations(pool, T, { ...(flag('brand') && { brandId: flag('brand') }) })); break;
    case 'escalation-show': out(await showEscalation(pool, T, needId())); break;
    case 'escalation-resolve': out(await resolveEscalation(pool, T, needId(), { operator: who(), outcome: (flag('outcome') ?? '') as 'resolved', note: flag('note') ?? '' })); break;
    case 'task-close': out(await closeTask(pool, T, needId(), { operator: who(), outcome: (flag('outcome') ?? '') as 'resolved', note: flag('note') ?? '' })); break;
    default: console.error(`unknown command ${cmd}`); process.exitCode = 2;
  }
} catch (e) { console.error(`refused: ${(e as Error).message}`); process.exitCode = 1; } finally { await pool.end(); }
