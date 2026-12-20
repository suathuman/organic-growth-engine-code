/**
 * LIVE, opt-in (owner's Mac, Codex logged in): one real `codex exec` DRY RUN through the agent bridge on oge_test.
 * No Higgsfield, no credits (dry run: network off, no provider CLI on PATH), nothing posted. Uses the ChatGPT-login Codex quota once.
 * Output stays on the SSD under daten/agent-bridge/live/ (kept as evidence; the test-run temp dir is cleaned up).
 * Run: OGE_CODEX_LIVE=1 OGE_INTERNAL_RESERVE_GB=3 npx vitest run tests/live/agent-bridge-codex-dryrun.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PROJECT_DIR } from '../../infrastructure/database/config.js';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { enqueue, getTask, results } from '../../libraries/agent-bridge/queue.js';
import { runOnce, RUNS_DIR } from '../../libraries/agent-bridge/runner.js';
import { schemaErrors } from '../../libraries/agent-bridge/validate.js';

const LIVE = process.platform === 'darwin' && process.env.OGE_CODEX_LIVE === '1';
const ROOT = path.join(PROJECT_DIR, 'daten', 'agent-bridge', 'live', `${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`);
let app: Pool;

describe.runIf(LIVE)('agent bridge — real codex exec dry run', () => {
  let S: { tenantId: string; brandId: string }; let slug: string;
  beforeAll(async () => {
    app = appPool(2); S = await freshBrand(app, 'codex-live');
    slug = (await withScope(app, S, c => c.query('SELECT slug FROM oge.brands WHERE id=$1', [S.brandId]))).rows[0].slug;
    fs.mkdirSync(path.join(ROOT, 'brands'), { recursive: true });
    // generic test brand that reuses the fantezi-giyim prompt library as read-only context (template A1 = ghost mannequin, front)
    const fg = JSON.parse(fs.readFileSync(path.resolve('config/brands/fantezi-giyim.json'), 'utf8'));
    fs.writeFileSync(path.join(ROOT, 'brands', `${slug}.json`), JSON.stringify({ ...fg, slug, display_name: 'live test brand (fantezi-giyim context)', output_root: path.join(ROOT, 'out') }));
  });
  afterAll(async () => { await app?.end(); });

  it('plans a ghost-mannequin catalog set for a satin robe and returns a valid planned manifest without spend', async () => {
    const id = randomUUID();
    const contract = { contract_version: '1', task_id: id, brand: slug, task_type: 'image.catalog', created_by: 'claude', owner: 'codex', dry_run: true, max_attempts: 1,
      inputs: { brief: 'Plan a ghost-mannequin catalog set (front, back, one fabric detail) for a champagne-coloured satin robe. Write only plan.md: steps, template ids, job settings and estimated credits per step.',
        product_refs: [], prompt_template_id: 'A1', parameters: { product: 'satin robe', colour: 'champagne', fabric: 'heavy silk satin', shots: ['front', 'back', 'detail'] } },
      constraints: { aspect: '4:5', duration_s: null, resolution: '2k', count: 3, timeout_s: 600 },
      budget: { estimated_credits: 0, max_credits: 0 }, output_dir: path.join(ROOT, 'out', `satin-robe-${id.slice(0, 8)}`),
      acceptance: { checks: [{ id: 'plan', kind: 'file_exists', description: 'plan.md exists and lists front, back and detail shots', value: 'plan.md' },
        { id: 'no_spend', kind: 'custom', description: 'no provider calls, 0 credits', value: 0 }] } };
    expect((await enqueue(app, S.tenantId, contract, { brandsDir: path.join(ROOT, 'brands') })).status).toBe('queued');
    const r = await runOnce(app, S, { brandsDir: path.join(ROOT, 'brands') });
    console.log(JSON.stringify({ evidence: { root: ROOT, runs: path.join(RUNS_DIR, id), outcome: r.outcome, resultStatus: r.resultStatus } }));
    const m = JSON.parse(fs.readFileSync(r.manifestPath!, 'utf8'));
    expect(schemaErrors('manifest', m)).toEqual([]);
    expect(m).toMatchObject({ status: 'planned', credits_spent: 0, provider_jobs: [], dry_run: true });
    expect(m.files.some((f: { path: string }) => f.path === 'plan.md')).toBe(true);
    expect((await getTask(app, S, id))!.status).toBe('done');
    expect((await results(app, S, id)).length).toBe(1);
  }, 900_000);
});
