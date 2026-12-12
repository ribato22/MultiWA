// Swagger names a body or response schema after its class. Two classes with one name share a single schema in the API
// docs, so one route shows the other's body: POST /profiles and POST /accounts/:accountId/profiles did. Every exported
// class in the API therefore has a name of its own.
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '..');

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'coverage' ? [] : sources(file);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [file] : [];
  });

describe('API class names', () => {
  it('are unique, so Swagger never merges two schemas into one', () => {
    const files = new Map<string, string[]>();
    for (const file of sources(SRC)) {
      for (const [, name] of readFileSync(file, 'utf8').matchAll(/^export (?:abstract )?class (\w+)/gm)) {
        files.set(name, [...(files.get(name) ?? []), path.relative(SRC, file)]);
      }
    }
    expect(files.size).toBeGreaterThan(100);
    expect([...files].filter(([, where]) => where.length > 1)).toEqual([]);
  });
});
