import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    fileParallelism: false,
    // Generated exports can contain a complete stale source snapshot. They are
    // not part of this checkout's test target and must not execute alongside
    // the authoritative tests under src/.
    exclude: ['**/node_modules/**', '**/*.integration.test.ts', 'output/**', '.archify/**'],
  },
});
