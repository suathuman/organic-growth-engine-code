/**
 * Creates the cluster role `oge_operator` (security review C1): human/operator acts (assisted-step confirmation, human brief
 * approval, disclosure pilot results/validation) are bound to THIS role at the database level, not to a session variable that
 * any oge_app process can set. oge_operator inherits oge_app's privileges; oge_app is NOT a member of oge_operator.
 * The password is generated once and stored as `pg/oge_operator` (PRIVILEGED → admin keychain when it exists). Idempotent;
 * never overwrites an existing password.
 */
import crypto from 'node:crypto';
import pg from 'pg';
import { addSecret, readSecret } from '../infrastructure/security/keychain.js';

const su = new pg.Client({ host: '127.0.0.1', port: Number(process.env.OGE_PGPORT ?? 55432), user: 'oge_super', database: 'postgres', password: readSecret('keychain:oge/pg/oge_super') });
await su.connect();
try {
  const exists = (await su.query(`SELECT 1 FROM pg_roles WHERE rolname='oge_operator'`)).rowCount;
  let pw: string;
  try { pw = readSecret('keychain:oge/pg/oge_operator'); } catch { pw = crypto.randomBytes(24).toString('base64url'); addSecret('pg/oge_operator', pw); pw = readSecret('keychain:oge/pg/oge_operator'); }
  if (!exists) await su.query(`CREATE ROLE oge_operator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT PASSWORD '${pw.replace(/'/g, "''")}'`);
  await su.query(`GRANT oge_app TO oge_operator`);
  for (const db of ['oge_dev', 'oge_test']) await su.query(`GRANT CONNECT ON DATABASE ${db} TO oge_operator`).catch(() => undefined);
  const r = (await su.query(`SELECT r.rolname, r.rolbypassrls, pg_has_role('oge_app','oge_operator','MEMBER') AS app_is_operator, pg_has_role('oge_operator','oge_app','MEMBER') AS operator_has_app FROM pg_roles r WHERE rolname='oge_operator'`)).rows[0];
  console.log(JSON.stringify({ created: !exists, ...r }));
} finally { await su.end(); }
