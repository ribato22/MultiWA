// MultiWA — ESLint flat config (ESLint 9 + typescript-eslint 8).
//
// Scope: the backend TypeScript (apps/api, apps/worker, packages/*) and the admin
// dashboard (apps/admin, React), which adds the Rules of Hooks. This is a pragmatic
// baseline for an existing codebase: genuine errors (parse errors, undefined
// refs, duplicate keys, unreachable code, …) fail; noisy stylistic/`any` rules
// are downgraded to warnings so the gate is green today and can be ratcheted up.

import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/*.d.ts',
      '**/*.js',
      '**/*.mjs',
      '**/*.cjs',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['apps/api/**/*.ts', 'apps/worker/**/*.ts', 'packages/**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // The codebase intentionally uses `any` at boundaries and dynamic payloads.
      '@typescript-eslint/no-explicit-any': 'off',
      // Dead bindings now fail CI; _-prefixed and caught errors are allowed.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      // Ratcheted to 'error' after clearing the existing violations (dead code removed,
      // case bodies blocked). New violations now fail CI.
      'prefer-const': 'error',
      'no-case-declarations': 'error',
      // Still 'warn': the remaining require()s are an intentional pattern (Fastify
      // plugin registration in app.factory/main, lazy Baileys load) — not dead code.
      '@typescript-eslint/no-require-imports': 'warn',
    },
  },
  {
    files: ['apps/admin/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      // A hook called conditionally or in a loop reads another hook's state: a bug, so an error.
      'react-hooks/rules-of-hooks': 'error',
      // An effect reads the values of the render that ran it. One that runs on fewer values than it reads on purpose
      // (once on mount, or once per chat opened) says why in an eslint-disable-next-line comment.
      'react-hooks/exhaustive-deps': 'error',
    },
  },
);
