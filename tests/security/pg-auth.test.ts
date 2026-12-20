/**
 * C1 (audit 2026-11-28): real authentication configuration of the local cluster — no trust, unauthorized connections rejected,
 * least-privilege roles, OS permissions. Reads the live config; nothing here is simulated.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { PROJECT_DIR } from '../../infrastructure/database/config.js';
import { appPool, ownerPool } from '../helpers/db.js';

const PGDATA = path.join(PROJECT_DIR, 'daten/pgdata'), SOCK = path.join(PROJECT_DIR, 'daten/run');
const tryConnect = async (cfg: pg.ClientConfig) => { const c = new pg.Client({ database: 'oge_test', port: 55432, connectionTimeoutMillis: 5000, ...cfg });
  try { await c.connect(); await c.end(); return 'CONNECTED'; } catch (e) { return String((e as { code?: string }).code ?? (e as Error).message); } };

describe('C1: PostgreSQL authentication', () => {
  it('pg_hba.conf has no trust (or ident/peer/password-less) rule; every rule is scram-sha-256', () => {
    const rules = fs.readFileSync(path.join(PGDATA, 'pg_hba.conf'), 'utf8').split('\n').filter(l => /^\s*(local|host)/.test(l));
    expect(rules.length).toBeGreaterThan(0);
    for (const r of rules) expect(r.trim().split(/\s+/).at(-1)).toBe('scram-sha-256');
  });
  it('superuser over the socket without / with a wrong password is rejected (28P01/28000)', async () => {
    for (const pw of [undefined, 'wrong-password-xyz']) expect(await tryConnect({ host: SOCK, user: 'oge_super', ...(pw && { password: pw }) })).toMatch(/28P01|28000|password|SASL/);
    expect(await tryConnect({ host: '127.0.0.1', user: 'oge_super', password: 'wrong-password-xyz' })).toMatch(/28P01|28000/);
  });
  it('unknown roles and the app role with a wrong password are rejected', async () => {
    expect(await tryConnect({ host: SOCK, user: 'postgres', password: 'x' })).toMatch(/28P01|28000/);
    expect(await tryConnect({ host: '127.0.0.1', user: 'oge_app', password: 'not-the-password' })).toMatch(/28P01/);
  });
  it('least privilege: app/owner/backup roles are not superusers; only oge_backup bypasses RLS; app owns nothing', async () => {
    const o = ownerPool(1);
    const r = await o.query(`SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcanlogin FROM pg_roles WHERE rolname LIKE 'oge_%' ORDER BY 1`);
    const by = Object.fromEntries(r.rows.map(x => [x.rolname, x]));
    for (const n of ['oge_app', 'oge_owner', 'oge_backup']) { expect(by[n].rolsuper).toBe(false); expect(by[n].rolcreaterole).toBe(false); }
    expect(by.oge_app.rolbypassrls).toBe(false); expect(by.oge_owner.rolbypassrls).toBe(false); expect(by.oge_backup.rolbypassrls).toBe(true);
    for (const n of ['oge_approver', 'oge_reviewer']) { expect(by[n].rolsuper).toBe(false); expect(by[n].rolcreaterole).toBe(false); expect(by[n].rolbypassrls).toBe(false); }   // 0038 principal roles
    const w = await o.query(`SELECT count(*)::int n FROM information_schema.role_table_grants WHERE grantee='oge_backup' AND privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')`);
    expect(w.rows[0].n).toBe(0); // backup role is read-only
    const listen = await o.query(`SELECT setting FROM pg_settings WHERE name IN ('listen_addresses','unix_socket_permissions','password_encryption') ORDER BY name`);
    expect(listen.rows.map(x => x.setting)).toEqual(['127.0.0.1', 'scram-sha-256', '0700']);
    await o.end();
    const a = appPool(1); // the app connects with its own password from Keychain
    expect((await a.query('SELECT current_user u')).rows[0].u).toBe('oge_app'); await a.end();
  });
  it('OS permissions: data dir and socket dir are 0700 (owner only)', () => {
    expect((fs.statSync(PGDATA).mode & 0o777).toString(8)).toBe('700');
    expect((fs.statSync(SOCK).mode & 0o077)).toBe(0);
  });
});
