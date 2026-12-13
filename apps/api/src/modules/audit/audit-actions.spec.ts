// Every route the audit interceptor names exists, and changes something: a handler renamed after its entry here kept
// the old key, and its requests were logged under a made-up action (`bulk.sendBulk`, not `message.bulk_send`) that
// filtering the log by its category does not find. A GET is audited only when AUDITED_READS names it.
import 'reflect-metadata';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { beforeAll, describe, it, expect } from 'vitest';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ACTION_MAP, AUDITED_READS, SKIP_PATTERNS } from './audit.interceptor';

/** Every controller file of the API. */
const controllerFiles = (dir = path.resolve(__dirname, '..')): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? controllerFiles(path.join(dir, e.name)) : e.name.endsWith('.controller.ts') ? [path.join(dir, e.name)] : [],
  );

/** Every controller class of the API, by name. */
async function controllers(): Promise<Map<string, { prototype: Record<string, unknown> }>> {
  const found = new Map<string, { prototype: Record<string, unknown> }>();
  for (const file of controllerFiles()) {
    for (const value of Object.values(await import(file))) {
      if (typeof value === 'function' && Reflect.getMetadata(PATH_METADATA, value) !== undefined) found.set(value.name, value as never);
    }
  }
  return found;
}

/** `Controller.handler` of every handler that writes an audit row itself, read from the controllers' source. */
const auditingHandlers = (): string[] =>
  controllerFiles().flatMap((file) => {
    let owner = '';
    let handler = '';
    return readFileSync(file, 'utf8').split('\n').flatMap((line) => {
      owner = line.match(/^export class (\w+)/)?.[1] ?? owner;
      handler = line.match(/^ {2}(?:(?:public|private|protected) )?(?:async )?(\w+)\(/)?.[1] ?? handler;
      return /\.(?:auditService|audit)\.log\(/.test(line) ? [`${owner}.${handler}`] : [];
    });
  });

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

  // Sending a text, an API key's creation and a broadcast's were logged by their handler and by the interceptor: two
  // rows a request, one of them in no organization's log.
  it('leaves a route that writes its own audit row to it', () => {
    const own = auditingHandlers();
    expect(own).toEqual(expect.arrayContaining(['MessagesController.sendOtp', 'GdprController.deleteAccount']));
    const twice = own.filter(
      (key) => !SKIP_PATTERNS.some((p) => p.test(key)) && (verbOf(all, key) !== RequestMethod.GET || AUDITED_READS.has(key)),
    );
    expect(twice).toEqual([]);
  });
});
