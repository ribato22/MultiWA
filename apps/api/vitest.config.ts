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
        // Measured on refactor/one-engine-manager (2026-12-12): lines/statements 65.86, functions 65.52, branches 88.9.
        // It rose when the API's engine manager, one of its least covered files, moved to engine-runtime.
        'modules/**': { lines: 64, statements: 64, functions: 64, branches: 87 },
        // Same run, every file but the engine manager: lines/statements 85.1, functions 88.52, branches 85.73.
        '../../../packages/engine-runtime/src/**/!(engine-manager).ts': { lines: 83, statements: 83, functions: 86, branches: 84 },
        // The engine manager the API and the worker share, on its own floor: lines/statements 38.83, functions 55.77,
        // branches 70.83. Most of it drives a live engine, which the e2e suite runs (test/send-path.e2e-spec.ts)
        // without measuring it.
        '../../../packages/engine-runtime/src/engine-manager.ts': { lines: 37, statements: 37, functions: 54, branches: 69 },
        // Measured on test/engine-coverage (2026-12-12): lines/statements 52.14, functions 34.13, branches 89.11.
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
