/**
 * Agent bridge CLI (ADR-031). Database: OGE_DB (default oge_dev). Tenant: --tenant <uuid> or OGE_TENANT_ID.
 *   tsx scripts/agent-task.ts skeleton --brand <slug> --type <task_type> [--dry-run]     print a contract skeleton (new task_id, output_dir)
 *   tsx scripts/agent-task.ts validate <contract.json>                                    schema + semantic checks only, no DB
 *   tsx scripts/agent-task.ts enqueue <contract.json>                                     queue it (duplicates are reported, not queued)
 *   tsx scripts/agent-task.ts list --brand <slug>
 *   tsx scripts/agent-task.ts show <task_id> --brand <slug>
 *   tsx scripts/agent-task.ts cancel <task_id> --brand <slug> --reason "<text>"
 *   tsx scripts/agent-task.ts set-cap --brand <slug> --credits <n>                        operator act (oge_operator role)
 *   tsx scripts/agent-task.ts run-once --brand <slug> [--model <m>]                       claim + execute one codex task
 * Nothing here publishes anything; results land in the queue and in manifests only.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createPool } from '../infrastructure/database/db.js';
import { checkContract, loadBrandContext } from '../libraries/agent-bridge/contract.js';
import { brandIdForSlug, cancel, enqueue, getTask, listTasks, results, setDailyCap } from '../libraries/agent-bridge/queue.js';
import { runOnce } from '../libraries/agent-bridge/runner.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (k: string): string | undefined => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const VALUE_FLAGS = new Set(['--tenant', '--brand', '--type', '--reason', '--credits', '--model']);
const positional = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.has(all[i - 1]!)));
const db = process.env.OGE_DB ?? 'oge_dev';
const tenant = () => { const t = flag('tenant') ?? process.env.OGE_TENANT_ID; if (!t) throw new Error('tenant required: --tenant <uuid> or OGE_TENANT_ID'); return t; };
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

async function withApp<T>(fn: (p: ReturnType<typeof createPool>) => Promise<T>): Promise<T> {
  const p = createPool('oge_app', db, 2); try { return await fn(p); } finally { await p.end(); }
}

async function main() {
  switch (cmd) {
    case 'skeleton': {
      const slug = flag('brand'), type = flag('type'); if (!slug || !type) throw new Error('skeleton needs --brand and --type');
      const b = loadBrandContext(slug); const id = randomUUID(); const dry = argv.includes('--dry-run');
      out({ contract_version: '1', task_id: id, brand: slug, task_type: type, created_by: 'claude', owner: 'codex', dry_run: dry, max_attempts: 3,
        inputs: { brief: '', product_refs: [], prompt_template_id: null, parameters: {} },
        constraints: { aspect: '4:5', duration_s: null, resolution: '2k', count: 1, timeout_s: 900 },
        budget: { estimated_credits: 0, max_credits: 0 },
        output_dir: path.join(b.output_root, `${new Date().toISOString().slice(0, 10)}_${type.replace('.', '-')}_${id.slice(0, 8)}`),
        acceptance: { checks: [{ id: 'files', kind: dry ? 'file_exists' : 'file_count', description: dry ? 'plan.md exists' : 'expected number of deliverables', value: dry ? 'plan.md' : 1 }] } });
      return;
    }
    case 'validate': { const f = positional[0]; if (!f) throw new Error('validate <file>'); const c = checkContract(JSON.parse(fs.readFileSync(f, 'utf8'))); out({ ok: true, idempotency_key: c.idempotencyKey, warnings: c.warnings }); return; }
    case 'enqueue': { const f = positional[0]; if (!f) throw new Error('enqueue <file>'); out(await withApp(p => enqueue(p, tenant(), JSON.parse(fs.readFileSync(f, 'utf8'))))); return; }
    case 'list': case 'show': case 'cancel': case 'run-once': {
      const slug = flag('brand'); if (!slug) throw new Error(`${cmd} needs --brand`);
      await withApp(async p => {
        const s = { tenantId: tenant(), brandId: await brandIdForSlug(p, tenant(), slug) };
        if (cmd === 'list') out(await listTasks(p, s));
        else if (cmd === 'show') { const id = positional[0]!; out({ task: await getTask(p, s, id), results: await results(p, s, id) }); }
        else if (cmd === 'cancel') out({ cancelled: await cancel(p, s, positional[0]!, flag('reason') ?? 'cancelled by operator') });
        else out(await runOnce(p, s, { model: flag('model') ?? null }));
      });
      return;
    }
    case 'set-cap': {
      const slug = flag('brand'), credits = Number(flag('credits')); if (!slug || !Number.isFinite(credits) || credits < 0) throw new Error('set-cap --brand <slug> --credits <n>');
      const brandId = await withApp(p => brandIdForSlug(p, tenant(), slug));
      const op = createPool('oge_operator', db, 1); try { await setDailyCap(op, tenant(), brandId, credits); } finally { await op.end(); }
      out({ brand: slug, daily_credit_cap: credits }); return;
    }
    default: console.error(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 12).join('\n')); process.exit(2);
  }
}
main().catch(e => { console.error(String((e as Error).message ?? e)); process.exit(1); });
