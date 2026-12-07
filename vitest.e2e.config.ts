import { defineConfig } from 'vitest/config';

// Mock e2e for phase 2 (headless Chromium against test/e2e-mock/page). Run with `pnpm test:e2e`.
export default defineConfig({
  test: {
    include: ['test/e2e-mock/**/*.e2e.test.ts'],
    environment: 'node',
    restoreMocks: true,
    testTimeout: 60_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
