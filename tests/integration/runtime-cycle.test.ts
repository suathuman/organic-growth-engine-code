/**
 * Full autonomous cycle for 3 brands, driven ONLY by schedules + enqueued jobs through the production Runner/buildRuntime:
 *   planner_tick → brief_draft (fake LLM) → [operator approves] → production_tick → prompt_compile → generation_plan → generation_tick (fake provider)
 *   → edit_assemble (fake editor, measured QC) → qa_independent (REQUEST) → [evidence signer attests] → release_prepare (manifest + approval request)
 *   → [release approver signs] → release_prepare(schedule) → publish (per-account routed fake Instagram) → reconcile_publications → analytics_collect → planner reads outcomes.
 * The test body only does setup, starts the Runner, advances the ANALYTICS clock (time travel), and asserts DB state.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { Runner } from '../../apps/worker/runner.js';
import { buildRuntime } from '../../apps/worker/launch/registry.js';
import { setupWorld, startPrincipals, runtimeDeps, until, jobCounts, type Setup, type Principals } from '../helpers/runtime-world.js';

let pool: Pool; let s: Setup; let pr: Principals; let runner: Runner; let run: Promise<void>; let offsetMs = 0; let T: { tenantId: string };
const q = <R = any>(sql: string, p: unknown[] = []) => withScope(pool, T, c => c.query(sql, p)).then(r => r.rows as R[]);
const timings: Record<string, number> = {}; const t0 = Date.now();

beforeAll(async () => {
  pool = appPool(10); s = await setupWorld(pool, { brandCount: 3, label: 'rt-cycle' }); T = s.w.tenant; pr = startPrincipals(pool, s);
  const rt = await buildRuntime(pool, runtimeDeps(s, { analytics: { clock: () => new Date(Date.now() + offsetMs) } }));
  runner = new Runner(pool, rt.runnerOptions); run = runner.run();
}, 120_000);
afterAll(async () => { runner?.stop(); await run; await pr?.stop(); await s?.close(); await pool.end(); console.log('[runtime-cycle timings ms]', JSON.stringify(timings)); });

describe('autonomous full cycle (3 brands)', () => {
  it('planner → brief → production chain → release → publish → verified, with no direct engine call in the test', async () => {
    await until(async () => (await q(`SELECT count(*)::int n FROM oge.publications WHERE state='PUBLIC_VERIFIED'`))[0].n === 3, 100_000, async () => ({ jobs: await jobCounts(pool, T.tenantId), principals: pr.stats }));
    timings.fullCycleMs = Date.now() - t0;
    for (const b of s.w.brands) {
      const pub = (await withScope(pool, b.scope, c => c.query(`SELECT p.id, p.state, p.remote_id, p.creative_brief_id, m.canonical::jsonb AS man FROM oge.publications p JOIN oge.publication_manifests m ON m.id=p.manifest_id`))).rows;
      expect(pub).toHaveLength(1); expect(pub[0].state).toBe('PUBLIC_VERIFIED');
      expect(pub[0].man.accountExternalId).toBe(b.profile.igSubject); expect(pub[0].man.timezone).toBe(b.profile.brandTz);
      expect(pub[0].man.disclosures).toEqual({ own_brand: true, paid_partnership: false, synthetic: true });        // edited AI material stays disclosed
      expect(b.ig.medias.size).toBe(1);                                                                             // exactly one remote effect per brand (no duplicates)
      const ledger = (await withScope(pool, b.scope, c => c.query(`SELECT action FROM oge.audit_events WHERE action LIKE 'production.%' ORDER BY id`))).rows.map(r => r.action);
      expect(ledger).toEqual(expect.arrayContaining(['production.prompt_compiled', 'production.generation_planned', 'production.edit_assembled', 'production.qa_requested', 'production.release_requested', 'production.release_scheduled']));
      const brief = (await withScope(pool, b.scope, c => c.query(`SELECT status, created_by, evidence_refs FROM oge.creative_briefs`))).rows;
      expect(brief).toHaveLength(1); expect(brief[0].created_by).toBe('llm:brief_draft'); expect(JSON.stringify(brief[0].evidence_refs)).toContain('research_insight');
    }
  }, 120_000);

  it('production only REQUESTED independent evaluation: every attestation was written by the evidence-signer principal', async () => {
    const ev = await q(`SELECT kind, verified_by, source FROM oge.evidence_records WHERE kind IN ('quality_independent','quality_technical','rights') AND subject_type='asset'`);
    expect(ev.length).toBe(9); expect(new Set(ev.map(e => e.verified_by))).toEqual(new Set(['independent-reviewer'])); expect(new Set(ev.map(e => e.source))).toEqual(new Set(['reviewer']))   // WP-2: written by the reviewer principal tool (apps/principals/reviewer.ts);
    const reqs = await q(`SELECT state, count(*)::int n FROM oge.jobs WHERE kind IN ('qa_review_request','release_approval_request') GROUP BY 1`); expect(reqs).toEqual([{ state: 'SUCCEEDED', n: 6 }]);
    expect(pr.stats.qaAnswered).toBe(3); expect(pr.stats.approvalsSigned).toBe(3);
  });

  it('release was scheduled in BRAND-LOCAL time: due inside the posting window and the manifest carries the brand timezone', async () => {
    for (const b of s.w.brands) {
      const rel = (await withScope(pool, b.scope, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='production.release_requested'`))).rows[0].detail;
      expect(rel.due.reason).toBe('inside_window'); expect(rel.timezone).toBe(b.profile.brandTz); expect(typeof rel.due.offsetMinutes).toBe('number');
      expect(Math.abs(Date.parse(rel.dueAtUtc) - Date.now())).toBeLessThan(5 * 60_000);
    }
  });

  it('the planner recorded a rationale per brand citing insights, budgets, windows; an experiment was pre-registered and arms assigned at release', async () => {
    for (const b of s.w.brands) {
      const plans = (await withScope(pool, b.scope, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='plan.next_cycle' ORDER BY id`))).rows.map(r => r.detail);
      expect(plans.length).toBeGreaterThan(0); const first = plans[0];
      expect(first.eligible).toBe(true); expect(first.evidence.insightIds).toHaveLength(1); expect(first.inputs.llmRemainingMinor).toBeGreaterThan(0); expect(first.slots.allocated).toBe(1);
      const exp = (await withScope(pool, b.scope, c => c.query(`SELECT e.status, e.variable, e.created_by, (SELECT count(*)::int FROM oge.experiment_assignments a WHERE a.experiment_id=e.id AND a.publication_id IS NOT NULL) AS linked FROM oge.experiments e`))).rows;
      expect(exp).toHaveLength(1); expect(exp[0]).toMatchObject({ status: 'running', variable: 'posting_window', created_by: 'planner', linked: 1 });
    }
  });

  it('analytics_collect writes FIXED-AGE snapshots (1h/24h/48h/72h) with provider definitions; null stays null; a late bucket is recorded as missed, never as a late value', async () => {
    const age = async (h: number) => { offsetMs = (h + 0.25) * 3_600_000; await until(async () => (await q(`SELECT count(DISTINCT external_id)::int n FROM oge.post_snapshots WHERE metric_definition LIKE $1`, [`%@age=${h}h`]))[0].n === 3, 30_000, async () => ({ h, an: await q(`SELECT state, last_error, result FROM oge.jobs WHERE kind='analytics_collect' ORDER BY created_at DESC LIMIT 2`) })); };
    for (const h of [1, 24, 48, 72]) await age(h);
    const rows = await q(`SELECT s.metric, s.value::float8 v, s.null_reason, s.metric_definition d, s.external_id FROM oge.post_snapshots s WHERE s.metric_definition LIKE '%@age=48h'`);
    expect(rows.filter(r => r.metric === 'views')).toHaveLength(3); expect(rows.every(r => r.d.startsWith('instagram:insights:'))).toBe(true);
    const aw = rows.filter(r => r.metric === 'avg_watch_ms'); expect(aw).toHaveLength(3); expect(aw.every(r => r.v === null && r.null_reason === 'not_exposed')).toBe(true);     // null ≠ 0
    const remote = new Set((await q(`SELECT remote_id FROM oge.publications WHERE state='PUBLIC_VERIFIED'`)).map(r => r.remote_id)); expect(rows.every(r => remote.has(r.external_id))).toBe(true);
    offsetMs = 400 * 3_600_000;                                                                             // far past the 7d bucket + tolerance
    await until(async () => (await q(`SELECT count(*)::int n FROM oge.post_snapshots WHERE null_reason='collection_window_missed'`))[0].n === 3, 30_000);
    expect((await q(`SELECT count(*)::int n FROM oge.post_snapshots WHERE metric_definition LIKE '%@age=168h' AND value IS NOT NULL`))[0].n).toBe(0);
    // the experiment layer reads exactly these rows (views_48h) — one unit per brand now has a measured outcome
    for (const b of s.w.brands) expect((await withScope(pool, T, c => c.query(`SELECT count(*)::int n FROM oge.post_snapshots s JOIN oge.publications p ON p.remote_id=s.external_id WHERE p.brand_id=$1 AND s.metric='views' AND s.value IS NOT NULL`, [b.brandId]))).rows[0].n).toBeGreaterThanOrEqual(4);
  }, 90_000);

  it('closed loop: after snapshots exist the planner decides from MEASURED outcomes (exploit, not explore) and records it', async () => {
    await until(async () => (await q(`SELECT count(*)::int n FROM oge.audit_events WHERE action='plan.next_cycle' AND detail->'platform'->>'basis' LIKE 'exploit%'`))[0].n >= 3, 30_000);
    const d = (await q(`SELECT detail FROM oge.audit_events WHERE action='plan.next_cycle' AND detail->'platform'->>'basis' LIKE 'exploit%' ORDER BY id DESC LIMIT 1`))[0].detail;
    expect(d.inputs.platforms[0].medianViews48h).toBeGreaterThan(0); expect(d.platform.scores.instagram).toBeGreaterThan(0); expect(d.evidence.snapshotIds.length).toBeGreaterThan(0);
  }, 40_000);
});
