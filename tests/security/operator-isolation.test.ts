/**
 * H-NEW-1 (DIRECTIVE-004 item 2): only the operator daemon may hold the oge_operator role. Static + behavioural proof:
 *  - no worker or API source opens an operator pool or asks the shared builder for it;
 *  - the shared production builder refuses the operator role unless explicitly asked (only apps/operator + scripts/operator-daemon.ts do);
 *  - every process decodes the OAuth state key the same way (the worker used to decode utf8 while the callback decoded base64).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { OperatorRoleUnavailable, productionOAuthDeps, stateKey } from '../../apps/api/oauth-prod.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []);
const src = (f: string) => fs.readFileSync(f, 'utf8');

describe('H-NEW-1: operator role lives only in the operator daemon', () => {
  it('no worker / API source creates an operator pool or requests one from the builder', () => {
    const files = [...walk(path.join(ROOT, 'apps/worker')), ...walk(path.join(ROOT, 'apps/api')).filter(f => !f.endsWith('oauth-prod.ts'))];
    expect(files.length).toBeGreaterThan(10);
    const offenders = files.filter(f => /createPool\(\s*['"]oge_operator['"]/.test(src(f)) || /operator:\s*true/.test(src(f)));
    expect(offenders.map(f => path.relative(ROOT, f))).toEqual([]);
  });
  it('the only place that asks for the operator role is the operator daemon', () => {
    const all = [...walk(path.join(ROOT, 'apps')), ...walk(path.join(ROOT, 'scripts')), ...walk(path.join(ROOT, 'engines'))];
    const askers = all.filter(f => /productionOAuthDeps\([^)]*operator:\s*true/.test(src(f))).map(f => path.relative(ROOT, f));
    expect(askers).toEqual(['scripts/operator-daemon.ts']);
  });
  it('the shared builder refuses the operator role by default', () => {
    const d = productionOAuthDeps({} as never, 'oge_test');
    expect(() => d.operatorPool()).toThrow(OperatorRoleUnavailable);
  });
  it('one state-key decoder for every process (no per-process re-implementation)', () => {
    expect(productionOAuthDeps({} as never, 'oge_test').stateKey).toBe(stateKey);
    const worker = src(path.join(ROOT, 'apps/worker/launch/main.ts'));
    expect(worker).not.toMatch(/stateKey\s*:/);
    expect(worker).toMatch(/productionOAuthDeps\(pool, db\)/);
  });
});
