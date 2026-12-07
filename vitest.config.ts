import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
    restoreMocks: true,
    // Unit tests must never start a real browser (it would open docs.proton.me): stub
    // runDocsExport instead. Pointing Playwright at a missing browser folder makes a forgotten
    // stub fail fast rather than reach Proton.
    env: { PLAYWRIGHT_BROWSERS_PATH: '/nonexistent/unit-tests-never-launch-a-browser' },
  },
});
