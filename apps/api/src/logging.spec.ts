// LOG_LEVEL and LOG_FORMAT (@multiwa/engine-runtime's logging.ts): what the API and the worker print.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { logAsJson, logLevel, redactLogText, requestLogFields, useAppLogger } from '@multiwa/engine-runtime';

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

  it('names no phone number, chat id or email above debug, from Nest or console; debug lines keep them', () => {
    useAppLogger({ LOG_LEVEL: 'debug', LOG_FORMAT: 'json' });
    const messages = new Logger('MessagesService');
    messages.log('📨 Incoming message for profile p1 from 628123456789@c.us: type=chat');
    messages.warn('Broadcast b1: Failed to send to 628123456789 (attempt 1)');
    messages.error('Error processing incoming message', new Error('No LID for user 628123456789@c.us'));
    console.error('[WebJS] Failed to send email to someone@example.com');
    messages.debug('Normalized JID: output="628123456789@s.whatsapp.net"');

    const debugLine = out.find((line) => line.includes('Normalized JID'));
    expect(debugLine).toContain('628123456789@s.whatsapp.net');
    const others = out.filter((line) => line !== debugLine).join('');
    expect(others).not.toMatch(/628123456789|someone@example\.com/);
    expect(others).toContain('from <chat-id>: type=chat');
    expect(others).toContain('Failed to send to <number> (attempt 1)');
    expect(others).toContain('No LID for user <chat-id>');
    expect(others).toContain('send email to <email>');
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

describe('redactLogText', () => {
  it('leaves out phone numbers, chat ids (inside a message id too) and emails', () => {
    expect(redactLogText('ack for true_628123456789@c.us_3EB0ABC and 123456789012345@lid')).toBe(
      'ack for true_<chat-id>_3EB0ABC and <chat-id>',
    );
    expect(redactLogText('send to +628123456789. Retry 628123456789, owner a.b@example.com')).toBe(
      'send to <number>. Retry <number>, owner <email>',
    );
  });

  it('keeps ids, dates, times, durations, versions, ports, decimals and counts', () => {
    const kept =
      'profile 8bf1a58d-5972-4179-86e7-123456789012 resumes 2026-12-15 00:00:00 (2026-12-14T03:17:27.152Z), ' +
      'took 1234 ms, multiwa 2.4.0, postgres:5432, 3 attempts, ratio 12.34567890, group 1203630123456789012345678';
    expect(redactLogText(kept)).toBe(kept);
  });
});

describe('requestLogFields', () => {
  it("writes Fastify's request fields with no phone number or email in the url", () => {
    expect(
      requestLogFields({
        method: 'GET',
        url: '/api/v1/customers/by-phone/%2B628123456789?q=a%40example.com',
        headers: {},
        host: 'gateway.example.com',
        ip: '203.0.113.5',
        socket: { remotePort: 51234 },
      }),
    ).toEqual({
      method: 'GET',
      url: '/api/v1/customers/by-phone/<number>?q=<email>',
      version: undefined,
      host: 'gateway.example.com',
      remoteAddress: '203.0.113.5',
      remotePort: 51234,
    });
  });

  it('redacts a url it cannot decode as it came, without throwing', () => {
    expect(requestLogFields({ method: 'GET', url: '/api/v1/customers/by-phone/628123456789%' }).url).toBe(
      '/api/v1/customers/by-phone/<number>%',
    );
  });
});
