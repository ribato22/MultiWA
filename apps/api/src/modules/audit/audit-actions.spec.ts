// Every route the audit interceptor names exists, and changes something: a handler renamed after its entry here kept
// the old key, and its requests were logged under a made-up action (`bulk.sendBulk`, not `message.bulk_send`) that
// filtering the log by its category does not find. A GET is audited only when AUDITED_READS names it.
import 'reflect-metadata';
import { readdirSync } from 'fs';
import path from 'path';
import { beforeAll, describe, it, expect } from 'vitest';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ACTION_MAP, AUDITED_READS, SKIP_PATTERNS } from './audit.interceptor';

/** Every controller class of the API, by name. */
async function controllers(): Promise<Map<string, { prototype: Record<string, unknown> }>> {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.controller.ts') ? [path.join(dir, e.name)] : [],
    );
  const found = new Map<string, { prototype: Record<string, unknown> }>();
  for (const file of files(path.resolve(__dirname, '..'))) {
    for (const value of Object.values(await import(file))) {
      if (typeof value === 'function' && Reflect.getMetadata(PATH_METADATA, value) !== undefined) found.set(value.name, value as never);
    }
  }
  return found;
}

/** The HTTP method of a controller's route, or undefined when it has no such route. */
const verbOf = (all: Awaited<ReturnType<typeof controllers>>, key: string) => {
  const [name, method] = key.split('.');
  const handler = all.get(name)?.prototype[method];
  return handler ? (Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined) : undefined;
};

describe('the audit interceptor', () => {
  let all: Awaited<ReturnType<typeof controllers>>;
  // Loading every controller takes about a second alone, and more than vitest's 5 s on a busy machine under coverage.
  beforeAll(async () => {
    all = await controllers();
  }, 60_000);

  it('names only routes that exist and change something', () => {
    expect(all.size).toBeGreaterThan(20);
    const wrong = Object.keys(ACTION_MAP).filter((key) => {
      const verb = verbOf(all, key);
      return verb === undefined || (verb === RequestMethod.GET && !AUDITED_READS.has(key));
    });
    expect(wrong).toEqual([]);
  });

  it('skips only controllers and routes that exist', () => {
    const named = SKIP_PATTERNS.map((p) => p.source.match(/^\^(\w+)\\\.(?:(\w+)\$)?$/)).filter((m) => m !== null);
    expect(named.length).toBeGreaterThan(2);
    const wrong = named.filter(([, name, method]) => (method ? verbOf(all, `${name}.${method}`) === undefined : !all.has(name)));
    expect(wrong.map(([source]) => source)).toEqual([]);
  });
});
