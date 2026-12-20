import { defineConfig } from 'vitest/config';
// Mutation testing (Stryker): only pure, DB-free suites so each mutant runs in seconds.
//
// SETUP FIX (2026-11-29): @stryker-mutator/vitest-runner 9.6.1 builds a per-mutant `testNamePattern` from test ids that join
// suite + test names with a SPACE ("describe it"), but Vitest 5 matches `testNamePattern` against the full name joined with
// " > " ("describe > it"). Every test inside a describe() therefore never matched: the file ran with all tests skipped and
// every mutant "survived" with 0 tests run (experiments.ts 0 kills, schedule.ts 2 %). Top-level tests (redact/url-guard)
// matched, hence the inconsistent scores. The plugin below widens each literal space in the pattern to `(?: > | )`
// so both separators match (never fewer tests than intended). No globalSetup: pure tests need no scratch dir, and a
// failing globalSetup (internal-disk reserve) would otherwise silently turn into "0 tests ran".
const widen = (re: RegExp) => new RegExp(re.source.replace(/ /g, '(?: > | )'), re.flags);
export default defineConfig({
  plugins: [{
    name: 'stryker-testnamepattern-separator',
    configureVitest({ vitest }: { vitest: { projects: Array<{ config: Record<string, unknown> }> } }) {
      for (const p of vitest.projects) {
        let cur: unknown = p.config.testNamePattern;
        Object.defineProperty(p.config, 'testNamePattern', {
          configurable: true, enumerable: true,
          get: () => cur,
          set: (v: unknown) => { cur = v instanceof RegExp ? widen(v) : v; },
        });
      }
    },
  }],
  test: {
    include: [
      'tests/unit/schedule.test.ts', 'tests/property/schedule.property.test.ts', 'tests/unit/experiments-analysis.test.ts',
      'tests/security/url-redact.test.ts', 'tests/property/core-libs.property.test.ts',
      'tests/unit/*-mutation.test.ts',
    ],
    testTimeout: 60000, pool: 'threads',
  },
});
