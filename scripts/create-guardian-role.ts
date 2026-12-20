/**
 * Creates the cluster role `oge_guardian` (ADR-022): the DATABASE identity of the Guardian signer service. Automatic brief
 * decisions, fact-asserting onboarding steps and ownership/crosspost evidence are written ONLY by this role (RLS / trigger checks
 * on pg_has_role(current_user,'oge_guardian','MEMBER')). Unlike oge_operator it does NOT inherit oge_app and oge_app is not a
 * member of it; its table privileges are the explicit least-privilege grants of migration 0031.
 * The password is generated once and stored as `pg/oge_guardian` (PRIVILEGED → admin keychain when it exists). Idempotent; never
 * overwrites an existing password.
 */
import crypto from 'node:crypto';
import pg from 'pg';
import { addSecret, readSecret } from '../infrastructure/security/keychain.js';

const su = new pg.Client({ host: '127.0.0.1', port: Number(process.env.OGE_PGPORT ?? 55432), user: 'oge_super', database: 'postgres', password: readSecret('keychain:oge/pg/oge_super') });
await su.connect();
try {
  const exists = (await su.query(`SELECT 1 FROM pg_roles WHERE rolname='oge_guardian'`)).rowCount;
  let pw: string;
  try { pw = readSecret('keychain:oge/pg/oge_guardian'); } catch { pw = crypto.randomBytes(24).toString('base64url'); addSecret('pg/oge_guardian', pw); pw = readSecret('keychain:oge/pg/oge_guardian'); }
  if (!exists) await su.query(`CREATE ROLE oge_guardian LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${pw.replace(/'/g, "''")}'`);
  for (const db of ['oge_dev', 'oge_test']) await su.query(`GRANT CONNECT ON DATABASE ${db} TO oge_guardian`).catch(() => undefined);
  const r = (await su.query(`SELECT r.rolname, r.rolbypassrls, r.rolsuper,
      pg_has_role('oge_guardian','oge_app','MEMBER') AS guardian_is_app, pg_has_role('oge_app','oge_guardian','MEMBER') AS app_is_guardian,
      pg_has_role('oge_guardian','oge_operator','MEMBER') AS guardian_is_operator, pg_has_role('oge_operator','oge_guardian','MEMBER') AS operator_is_guardian
      FROM pg_roles r WHERE rolname='oge_guardian'`)).rows[0];
  console.log(JSON.stringify({ created: !exists, ...r }));
} finally { await su.end(); }
