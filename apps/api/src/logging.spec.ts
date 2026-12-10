// LOG_LEVEL and LOG_FORMAT (@multiwa/engine-runtime's logging.ts): what the API and the worker print.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { logAsJson, logLevel, useAppLogger } from '@multiwa/engine-runtime';

describe('logLevel and logAsJson', () => {
  it('default to info and text', () => {
    expect(logLevel(undefined)).toBe('info');
    expect(logLevel(' ')).toBe('info');
    expect(logAsJson(undefined)).toBe(false);
  });

  it('take any case', () => {
    expect(logLevel('WARN')).toBe('warn');
    expect(logAsJson(' JSON ')).toBe(true);
  });

  it('refuse a value they do not know, naming the ones they do', () => {
    expect(() => logLevel('verbose')).toThrow('use debug, info, warn or error');
    expect(() => logAsJson('pretty')).toThrow('use text or json');
  });
});

describe('useAppLogger', () => {
  const saved = { debug: console.debug, log: console.log, info: console.info, warn: console.warn, error: console.error };
  let out: string[];

  beforeEach(() => {
    out = [];
    const capture = (chunk: string | Uint8Array) => out.push(String(chunk)) > 0;
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
  });

  afterEach(() => {
    Object.assign(console, saved);
    Logger.overrideLogger(new ConsoleLogger());
    vi.restoreAllMocks();
  });

  it('with LOG_FORMAT=json prints one JSON object per line, console lines included', () => {
    useAppLogger({ LOG_FORMAT: 'json' });
    new Logger('MessagesService').log('queued');
    console.log('[WebJS] %s ready', 'profile-1');

    expect(out.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ level: 'log', context: 'MessagesService', message: 'queued' }),
      expect.objectContaining({ level: 'log', context: 'console', message: '[WebJS] profile-1 ready' }),
    ]);
  });

  it('prints nothing below LOG_LEVEL, from Nest or from console', () => {
    useAppLogger({ LOG_LEVEL: 'warn', LOG_FORMAT: 'json' });
    const messages = new Logger('MessagesService');
    messages.log('queued');
    console.log('[WebJS] ready');
    console.warn('[WebJS] slow');
    messages.error('send failed');

    expect(out.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ level: 'warn', context: 'console', message: '[WebJS] slow' }),
      expect.objectContaining({ level: 'error', context: 'MessagesService', message: 'send failed' }),
    ]);
  });

  it('leaves debug lines out by default (they name phone numbers), and prints them at debug', () => {
    useAppLogger({});
    new Logger('MessagesService').debug('Normalized JID: output="628123456789@s.whatsapp.net"');
    console.debug('[WebJS] state');
    expect(out).toEqual([]);

    useAppLogger({ LOG_LEVEL: 'debug' });
    new Logger('MessagesService').debug('Normalized JID');
    console.debug('[WebJS] state');
    expect(out.join('')).toContain('Normalized JID');
    expect(out.join('')).toContain('[WebJS] state');
  });
});
