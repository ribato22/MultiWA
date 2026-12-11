import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    root: './src',
    include: ['**/*.{test,spec}.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      // Globs are relative to `root` (./src), so no leading `src/`. `all: true`
      // counts untested modules too, so the % reflects real breadth (and can
      // only be improved by adding tests, not by importing more files).
      all: true,
      include: ['modules/**/*.ts'],
      exclude: ['**/*.dto.ts', '**/*.module.ts', '**/*.guard.ts', '**/*.spec.ts', '**/dto/**'],
      // Ratchet floor, about 1.5 points under what CI measured on main at 9b9f42b
      // (2026-12-11): lines/statements 63.49, functions 64.15, branches 88.54. A PR
      // that drops coverage by more than that, by deleting specs or adding a large
      // untested module, fails the gate. Raise the floor as coverage grows. CI is the
      // gate: a local run skips the specs that need the browser and reads lower.
      thresholds: {
        lines: 62,
        statements: 62,
        functions: 63,
        branches: 87,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Resolve the shared engine runtime to source so vi.mock('@multiwa/database')
      // reaches into it (the dist build would be an un-transformed external).
      // Test-only; runtime/typecheck still use the package's dist.
      '@multiwa/engine-runtime': path.resolve(__dirname, '../../packages/engine-runtime/src/index.ts'),
      // Resolve @multiwa/core to source too — the Tests CI job doesn't build core's
      // dist, and several specs import AppEvents/realtime symbols from it.
      '@multiwa/core': path.resolve(__dirname, '../../packages/core/src/index.ts'),
    },
  },
});
