/**
 * Audit weak-tests #1–#3: replace "bare toThrow" checks with assertions on the live schema itself — they fail if a policy,
 * trigger or grant is removed, independent of which error a particular query happens to hit first.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../../infrastructure/database/db.js';
import { ownerPool } from '../helpers/db.js';

let o: Pool;
beforeAll(() => { o = ownerPool(1); });
afterAll(async () => { await o.end(); });

describe('schema invariants (live catalog)', () => {
  it('every oge table carrying tenant_id has ENABLE + FORCE RLS and every policy is scope-bound', async () => {
    const t = await o.query(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='oge' AND c.relkind='r' AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND NOT a.attisdropped) OR c.relname='tenants')`);
    expect(t.rows.length).toBeGreaterThanOrEqual(30);
    for (const r of t.rows) expect([r.relname, r.relrowsecurity, r.relforcerowsecurity]).toEqual([r.relname, true, true]);
    const p = await o.query(`SELECT tablename, policyname, roles::text, coalesce(qual,'') || ' ' || coalesce(with_check,'') AS expr FROM pg_policies WHERE schemaname='oge'`);
    for (const r of p.rows) {
      if (r.roles.includes('oge_owner')) continue; // owner-only bootstrap / global-stop policies
      if (r.tablename === 'account_transitions' && r.policyname === 'p_read') continue; // global read-only reference graph (no tenant data)
      expect(`${r.tablename}.${r.policyname}: ${/scope_ok|scope_strict|tenant_session|app_tenant/.test(r.expr)}`).toBe(`${r.tablename}.${r.policyname}: true`);
    }
  });
  it('append-only tables: immutability trigger present AND oge_app has no UPDATE/DELETE privilege', async () => {
    for (const t of ['publication_manifests', 'approvals', 'budget_ledger', 'audit_events', 'post_snapshots', 'evidence_records', 'raw_records']) {
      const tr = await o.query(`SELECT 1 FROM pg_trigger WHERE tgrelid=('oge.'||$1)::regclass AND tgname='t_immutable' AND tgenabled='O'`, [t]);
      expect(`${t}:${tr.rowCount}`).toBe(`${t}:1`);
      const g = await o.query(`SELECT has_table_privilege('oge_app', 'oge.'||$1, 'UPDATE') u, has_table_privilege('oge_app', 'oge.'||$1, 'DELETE') d`, [t]);
      expect(g.rows[0]).toEqual({ u: false, d: false });
    }
  });
  it('oge_app has DELETE/TRUNCATE on nothing and owns nothing', async () => {
    const r = await o.query(`SELECT count(*)::int n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='oge' AND c.relkind='r'
      AND (has_table_privilege('oge_app', c.oid, 'DELETE') OR has_table_privilege('oge_app', c.oid, 'TRUNCATE') OR pg_get_userbyid(c.relowner)='oge_app')`);
    expect(r.rows[0].n).toBe(0);
  });
  it('cross-tenant references are prevented by FKs that include tenant_id (no id-only FK into a tenant table)', async () => {
    const r = await o.query(`SELECT conrelid::regclass::text AS t, conname FROM pg_constraint c WHERE contype='f' AND connamespace='oge'::regnamespace
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.confrelid AND a.attname='tenant_id')
      AND NOT EXISTS (SELECT 1 FROM unnest(c.conkey) k JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k WHERE a.attname='tenant_id')`);
    expect(r.rows).toEqual([]);
  });
  it('security definer functions pin search_path', async () => {
    const r = await o.query(`SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='oge' AND p.prosecdef`);
    expect(r.rows.length).toBeGreaterThan(0);
    for (const f of r.rows) expect(`${f.proname}:${(f.proconfig ?? []).some((x: string) => x.startsWith('search_path='))}`).toBe(`${f.proname}:true`);
  });
  it('Guardian boundary (0031/ADR-022): auto decisions are role-gated, fact evidence/steps/runs are guarded, no membership between guardian and app/operator', async () => {
    const pol = (await o.query(`SELECT with_check FROM pg_policies WHERE schemaname='oge' AND tablename='brief_approvals' AND policyname='p_insert'`)).rows[0].with_check as string;
    expect(pol).toMatch(/guardian_session/); expect(pol).toMatch(/operator_session/);
    const def = (n: string) => o.query(`SELECT pg_get_functiondef(('oge.'||$1||'()')::regprocedure) d`, [n]).then(r => r.rows[0].d as string);
    expect(await def('brief_guard')).toMatch(/a\.signature ~ '\^\[0-9a-f\]\{128\}\$'/);
    expect(await def('onboarding_step_guard')).toMatch(/ownership_readback.*health_check[\s\S]*guardian_session/);
    for (const [t, tg] of [['evidence_records', 't_fact_evidence'], ['onboarding_runs', 't_run_guard'], ['onboarding_steps', 't_guard'], ['creative_briefs', 't_brief_guard']]) {
      const r = await o.query(`SELECT 1 FROM pg_trigger WHERE tgrelid=('oge.'||$1)::regclass AND tgname=$2 AND tgenabled='O'`, [t, tg]);
      expect(`${t}.${tg}:${r.rowCount}`).toBe(`${t}.${tg}:1`);
    }
    const m = (await o.query(`SELECT pg_has_role('oge_guardian','oge_app','MEMBER') a, pg_has_role('oge_app','oge_guardian','MEMBER') b, pg_has_role('oge_guardian','oge_operator','MEMBER') c, pg_has_role('oge_operator','oge_guardian','MEMBER') d,
      has_table_privilege('oge_app','oge.evidence_signers','INSERT') e`)).rows[0];
    expect(m).toEqual({ a: false, b: false, c: false, d: false, e: false });
  });
});
