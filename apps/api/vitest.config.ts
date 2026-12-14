import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    root: './src',
    include: ['**/*.{test,spec}.ts'],
    // The engine managers that specs start take no engine host lock: the specs run in parallel, against no database or
    // one they share. engine-host-lock.spec.ts tests the lock, and the e2e suite runs it against Postgres.
    env: { ENGINE_HOST_LOCK: 'off' },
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
        // One floor per module, so a module that loses its tests fails even while the others hold `modules/**` up.
        // Measured on main at 0f49e439 (2026-12-12, browser specs included), each 1.5 points under, or one item under
        // where a module has few. ai has none: no spec loads it yet.
        'modules/accounts/**': { lines: 98, statements: 98, functions: 96, branches: 95 },
        // Measured again with the specs of the API-key list and delete routes: 100, 100, 100 (8 of 8), 100.
        'modules/api-keys/**': { lines: 98, statements: 98, functions: 87, branches: 98 },
        'modules/audit/**': { lines: 98, statements: 98, functions: 90, branches: 93 },
        // Measured again with the specs of sign-out, refresh, the auth controller and the JWT strategy: 99.83, 99.83, 100
        // (90 of 90), 96.77.
        'modules/auth/**': { lines: 98, statements: 98, functions: 98, branches: 95 },
        'modules/automation/**': { lines: 98, statements: 98, functions: 95, branches: 94 },
        // Measured again with the specs of the keyword autoreplies and the controller: 99.22, 99.22, 100 (30 of 30), 97.5.
        'modules/autoreply/**': { lines: 97, statements: 97, functions: 96, branches: 96 },
        'modules/broadcast/**': { lines: 98, statements: 98, functions: 97, branches: 92 },
        'modules/bulk/**': { lines: 97, statements: 97, functions: 88, branches: 94 },
        'modules/calls/**': { lines: 96, statements: 96, functions: 94, branches: 93 },
        // Measured again with the specs of the contact book and the controller: 99.3, 99.3, 100 (38 of 38), 91.3.
        'modules/contacts/**': { lines: 97, statements: 97, functions: 97, branches: 89 },
        'modules/conversations/**': { lines: 97, statements: 97, functions: 96, branches: 89 },
        'modules/customers/**': { lines: 98, statements: 98, functions: 97, branches: 95 },
        // Measured again with the specs of each command's wait, the 504 and the client's lifecycle: 100, 100, 100 (16 of 16), 100.
        'modules/engine-commands/**': { lines: 98, statements: 98, functions: 93, branches: 98 },
        // Measured again with the specs of the realtime bridge's lifecycle, the messages it drops and the socket handshake:
        // 99.53, 99.53, 100 (42 of 42), 95.41.
        'modules/events/**': { lines: 98, statements: 98, functions: 97, branches: 93 },
        // Measured again after the group operations moved to engine-runtime, with their specs: 98.11, 98.11, 100 (28 of 28), 92.
        'modules/groups/**': { lines: 96, statements: 96, functions: 96, branches: 90 },
        // Measured again with the specs of the OTP failover, the send consumer, the daily reset and the scheduled cron:
        // 97.48, 97.48, 98.9 (90 of 91), 92.66.
        'modules/messages/**': { lines: 96, statements: 96, functions: 97, branches: 91 },
        // Measured again with the specs of the shared Notifier: 100, 100, 100, 95.83 (23 of 24 branches).
        'modules/notifications/**': { lines: 98, statements: 98, functions: 94, branches: 91 },
        'modules/organizations/**': { lines: 98, statements: 98, functions: 94, branches: 98 },
        // Measured with the specs of the plugins it skips, named exports, its logger and the shutdown: 100, 100,
        // 100 (12 of 12), 98.15.
        'modules/plugins/**': { lines: 98, statements: 98, functions: 91, branches: 96 },
        // Measured again with the specs of the controller, connect/disconnect/status in both engine hosts and the sending
        // settings: 99.41, 99.41, 100 (33 of 33), 98.39.
        'modules/profiles/**': { lines: 97, statements: 97, functions: 96, branches: 96 },
        // Measured again with the specs of the S3 and SMTP forms, the controller and what the saved SMTP config takes from
        // the environment: 98.33, 98.33, 100 (21 of 21), 88.35.
        'modules/settings/**': { lines: 96, statements: 96, functions: 95, branches: 86 },
        'modules/statistics/**': { lines: 98, statements: 98, functions: 95, branches: 97 },
        'modules/templates/**': { lines: 98, statements: 98, functions: 95, branches: 97 },
        'modules/uploads/**': { lines: 96, statements: 96, functions: 93, branches: 93 },
        // Measured again with the specs of an update and a delete, the nulls an update refuses, the dispatcher with the
        // engine in the API and the nightly prune's clock: 100, 100, 100 (18 of 18), 100.
        'modules/webhooks/**': { lines: 98, statements: 98, functions: 94, branches: 98 },
        'modules/workspaces/**': { lines: 98, statements: 98, functions: 92, branches: 93 },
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
