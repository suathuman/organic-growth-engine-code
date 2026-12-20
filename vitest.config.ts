import { defineConfig } from 'vitest/config';
// Storage Guardian: per-run SSD temp dir (tests/setup/storage.ts) — no test writes to the internal disk.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], globalSetup: ['tests/setup/storage.ts'], testTimeout: 60000, hookTimeout: 60000, pool: 'forks', fileParallelism: false } });
