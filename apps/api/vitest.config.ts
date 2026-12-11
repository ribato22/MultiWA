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
      // `all: true` counts untested files too, so the % reflects real breadth (and can only be improved by adding
      // tests, not by importing more files).
      all: true,
      // The engine packages have no specs of their own: the API's specs test them. engine-runtime is measured as the
      // source the alias below loads, engines as the dist the API imports (its call media reads a bundle beside it).
      // With files outside `root` allowed, a glob matches the whole path, hence the leading `**/`.
      allowExternal: true,
      include: ['**/apps/api/src/modules/**/*.ts', '**/packages/engine-runtime/src/**/*.ts', '**/packages/engines/dist/**/*.js'],
      exclude: [
        '**/*.dto.ts', '**/*.module.ts', '**/*.guard.ts', '**/*.spec.ts', '**/dto/**',
        // Run inside the WhatsApp Web page, where this process measures nothing; the browser specs test them.
        '**/webjs-call-media/page.js', '**/webjs-call-media/bridge-page.js', '**/*.iife.js',
      ],
      // Ratchet floors, about 1.5 points under what CI measured, one per part. A PR that drops a part's coverage by
      // more than that, by deleting specs or adding a large untested file, fails the gate. Raise a floor as its
      // coverage grows. CI is the gate: a local run skips the specs that need the browser and reads lower.
      // Unlike `include`, these globs match the path from `root` (./src).
      thresholds: {
        // Measured on main at 9b9f42b (2026-12-11): lines/statements 63.49, functions 64.15, branches 88.54.
        'modules/**': { lines: 62, statements: 62, functions: 63, branches: 87 },
        // Measured on test/engine-coverage (2026-12-12): lines/statements 84.93, functions 88.43, branches 85.67.
        '../../../packages/engine-runtime/src/**': { lines: 83, statements: 83, functions: 86, branches: 84 },
        // Same run: lines/statements 52.14, functions 34.13, branches 89.11.
        '../../../packages/engines/dist/**': { lines: 50, statements: 50, functions: 32, branches: 87 },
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
