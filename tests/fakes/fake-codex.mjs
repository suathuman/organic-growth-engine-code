// Fake `codex exec` for agent-bridge tests (no network, no model). Behaviour comes from inputs.parameters.fake_mode, which the
// runner prints into the instruction text on stdin ("- parameters: {...}"). Writes files into the -C dir and the report to -o.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('fake-codex 0.0.0'); process.exit(0); }
const at = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const cwd = at('-C'), out = at('-o');
const stdin = fs.readFileSync(0, 'utf8');
const params = JSON.parse((stdin.match(/^- parameters: (.*)$/m) ?? [, '{}'])[1]);
const mode = params.fake_mode ?? 'plan';
const report = r => fs.writeFileSync(out, JSON.stringify({ status: 'done', summary: `fake ${mode}`, files: [], provider_jobs: [], credits_spent: 0, qc: [], errors: [], ...r }));
// record what the fake saw so tests can assert on the invocation
fs.writeFileSync(path.join(cwd, '.oge-tmp', `seen-${Date.now()}.json`), JSON.stringify({ args, envKeys: Object.keys(process.env).sort(), PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }));
console.log(JSON.stringify({ type: 'thread.started', fake: true }));

switch (mode) {
  case 'plan':
    fs.writeFileSync(path.join(cwd, 'plan.md'), '# plan\n- step 1: template A1, 4:5, 2k, est. 2 credits\n');
    report({ status: 'planned', files: [{ path: 'plan.md', description: 'shot plan' }], qc: [{ check_id: 'files', passed: true, note: 'plan.md written' }] });
    break;
  case 'fail': console.error('simulated failure'); process.exit(1);
  case 'sleep': setTimeout(() => process.exit(0), 60_000); break;
  case 'media':
    fs.writeFileSync(path.join(cwd, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    report({ status: 'planned', files: [{ path: 'image.png', description: 'should not exist in a dry run' }] });
    break;
  case 'declined': report({ status: 'declined', errors: ['not carried out'] }); break;
  case 'spend':
    fs.writeFileSync(path.join(cwd, `out-${Date.now()}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    report({ status: 'done', provider_jobs: [{ provider: 'higgsfield', job_id: `job-${Date.now()}`, model: 'fake', credits: params.credits ?? 4 }], credits_spent: params.credits ?? 4 });
    break;
  case 'spend_fail':
    report({ status: 'failed', provider_jobs: [{ provider: 'higgsfield', job_id: `job-${Date.now()}`, model: 'fake', credits: 2 }], credits_spent: 2, errors: ['provider error after submit'] });
    process.exit(1);
  default: report({ status: 'failed', errors: [`unknown fake mode ${mode}`] });
}
