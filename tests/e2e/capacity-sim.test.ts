/** Tiny-size smoke of scripts/capacity-sim.ts (LOCAL orchestration on fakes, not provider capacity). Writes to a temp dir, never over the real capacity-*.json. */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCapacity } from '../../scripts/capacity-sim.js';

describe('capacity-sim (tiny)', () => {
  it('3 brands x 6 jobs, 2 runners: all jobs finish, budgets adhere, output JSON states it is local-only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
    const r = await runCapacity({ brands: 3, jobsPerBrand: 6, runners: 2, outDir: dir, label: 'capacity-test', budgetFraction: 0.5, timeoutMs: 90_000 });
    expect(r.timedOut).toBe(false); expect(r.completed).toBe(18); expect(r.budget.adherent).toBe(true); expect(r.budget.refusedJobs).toBe(9);
    expect(r.NOTE).toMatch(/NOT provider capacity/); expect(fs.readFileSync(r.file, 'utf8')).toMatch(/NOT provider capacity/);
    expect(r.failuresRetries.failedTerminal + r.failuresRetries.deadLetter).toBe(0);
  }, 120_000);
});
