/** n8n workflow skeletons: valid JSON, valid 5-field cron expressions (audit finding: human-readable strings were invalid). */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
const DIR = path.join(__dirname, '../../workflows/n8n');
const FIELD = /^(\*|\d+|\d+-\d+)(\/\d+)?(,(\*|\d+|\d+-\d+)(\/\d+)?)*$/;
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
export function validCron(e: string): boolean {
  const f = e.trim().split(/\s+/); if (f.length !== 5) return false;
  return f.every((x, i) => FIELD.test(x) && (x.match(/\d+/g) ?? []).every((n, j, all) => { const v = Number(n); const isStep = x.includes('/') && j === all.length - 1; return isStep ? v >= 1 : v >= RANGES[i]![0] && v <= RANGES[i]![1]; }));
}
describe('n8n workflows', () => {
  it('every cron expression is a valid 5-field cron', () => {
    const exprs: string[] = [];
    for (const f of fs.readdirSync(DIR).filter(x => x.endsWith('.json'))) {
      const j = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      JSON.stringify(j, (k, v) => { if (k === 'expression' && typeof v === 'string') exprs.push(v); return v; });
    }
    expect(exprs.length).toBeGreaterThanOrEqual(7);
    for (const e of exprs) expect(validCron(e), e).toBe(true);
    expect(validCron('daily 03:00')).toBe(false); expect(validCron('61 * * * *')).toBe(false);
  });
});
