/**
 * Creates the cluster roles `oge_approver` and `oge_reviewer` (WP-2, closes the "principals separated by key only" gap of register T31):
 *   oge_approver — the release approver (apps/principals/approver.ts, scripts/approver.ts): the ONLY role that may insert oge.approvals;
 *   oge_reviewer — the independent QA reviewer (apps/principals/reviewer.ts, scripts/reviewer.ts): the ONLY role that may insert
 *                  quality_independent / quality_technical / rights evidence.
 * Like oge_operator they INHERIT oge_app (the approver runs the full release preflight inside its signing transaction, which reads most of
 * the schema and row-locks the account); unlike it, oge_app / oge_operator / oge_guardian are members of NEITHER and the two are not
 * members of each other (migration 0038 asserts this). Passwords are generated once and stored as `pg/oge_approver` / `pg/oge_reviewer`
 * (PRIVILEGED → admin keychain when it exists). Idempotent; never overwrites an existing password.
 */
import crypto from 'node:crypto';
import pg from 'pg';
import { addSecret, readSecret } from '../infrastructure/security/keychain.js';

const su = new pg.Client({ host: '127.0.0.1', port: Number(process.env.OGE_PGPORT ?? 55432), user: 'oge_super', database: 'postgres', password: readSecret('keychain:oge/pg/oge_super') });
await su.connect();
try {
  for (const role of ['oge_approver', 'oge_reviewer']) {
    const exists = (await su.query(`SELECT 1 FROM pg_roles WHERE rolname=$1`, [role])).rowCount;
    let pw: string;
    try { pw = readSecret(`keychain:oge/pg/${role}`); } catch { pw = crypto.randomBytes(24).toString('base64url'); addSecret(`pg/${role}`, pw); pw = readSecret(`keychain:oge/pg/${role}`); }
    if (!exists) await su.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT PASSWORD '${pw.replace(/'/g, "''")}'`);
    await su.query(`GRANT oge_app TO ${role}`);
    for (const db of ['oge_dev', 'oge_test']) await su.query(`GRANT CONNECT ON DATABASE ${db} TO ${role}`).catch(() => undefined);
    const r = (await su.query(`SELECT r.rolname, r.rolbypassrls, r.rolsuper, pg_has_role('oge_app',$1,'MEMBER') AS app_is_member, pg_has_role('oge_operator',$1,'MEMBER') AS operator_is_member,
        pg_has_role($1,'oge_app','MEMBER') AS inherits_app FROM pg_roles r WHERE rolname=$1`, [role])).rows[0];
    console.log(JSON.stringify({ created: !exists, ...r }));
  }
} finally { await su.end(); }
