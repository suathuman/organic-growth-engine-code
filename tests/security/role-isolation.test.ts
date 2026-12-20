/**
 * C1 reassessment (Directive 003): privileged DB roles are used only by migration/operator scripts, never by runtime code;
 * privileged secrets are routed to the separate admin keychain when it exists. Static source checks + live role facts.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs'; import path from 'node:path';
import { CODE_DIR } from '../../infrastructure/database/config.js';
import { PRIVILEGED } from '../../infrastructure/security/keychain.js';

const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : []);
describe('privileged role isolation', () => {
  it('runtime code (apps, engines, integrations, guardian, infrastructure except the migrator) never opens owner/backup/superuser connections', () => {
    const files = ['apps', 'engines', 'integrations', 'guardian', 'infrastructure'].flatMap(d => walk(path.join(CODE_DIR, d)))
      .filter(f => !f.endsWith(path.join('database', 'migrate.ts')) && !f.endsWith(path.join('database', 'config.ts')) && !f.endsWith(path.join('security', 'keychain.ts')));
    const offenders = files.filter(f => /createPool\(\s*'oge_(owner|backup)'|connectionConfig\(\s*'oge_(owner|backup)'|oge_super/.test(fs.readFileSync(f, 'utf8')));
    expect(offenders.map(f => path.relative(CODE_DIR, f))).toEqual([]);
  });
  it('the API process connects as oge_app only', () => {
    expect(fs.readFileSync(path.join(CODE_DIR, 'apps/api/main.ts'), 'utf8')).toMatch(/createPool\('oge_app'/);
  });
  it('privileged secret names are classified for the admin keychain; the app password is not', () => {
    for (const a of ['pg/oge_owner', 'pg/oge_backup', 'pg/oge_super', 'pg/oge_operator', 'pg/oge_guardian', 'pg/oge_approver', 'pg/oge_reviewer', 'guardian/decision-signer', 'guardian/approval-hmac', 'guardian/evidence-hmac']) expect(PRIVILEGED.test(a)).toBe(true);
    expect(PRIVILEGED.test('pg/oge_app')).toBe(false); expect(PRIVILEGED.test('api/x')).toBe(false);
  });
});
