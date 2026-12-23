import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false,
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // Allow for slower Windows CI runners under parallel test load.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // The Windows integration suites spawn Git and Node workers of their own.
    // Cap file-level concurrency so those suites don't starve each other's subprocesses.
    ...(process.platform === 'win32' ? { maxWorkers: 2 } : {}),
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/index.ts'],
      reporter: ['text', 'lcov'],
      reportsDirectory: 'coverage',
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
});
