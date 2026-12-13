// A tenant's pattern runs on every inbound message, in the process that hosts every WhatsApp session: one that
// backtracks for very long (ReDoS) is refused when it is saved, and matches nothing when it was saved before.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BadRequestException, Logger } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    automation: { aggregate: vi.fn(), create: vi.fn((args) => args.data), findUnique: vi.fn(), update: vi.fn((args) => args.data) },
  },
}));
// Keep @multiwa/engines -> baileys -> libsignal (an optional native dep) out of the import graph.
vi.mock('../profiles/engine-manager.service', () => ({ EngineManagerService: class {} }));
vi.mock('../messages/messages.service', () => ({ MessagesService: class {} }));

import { prisma } from '@multiwa/database';
import { MAX_TENANT_PATTERN, MAX_TENANT_REGEX_INPUT, matchTenantRegex, testTenantRegex, unsafePatternReason } from '@multiwa/engine-runtime';
import { AutomationService } from './automation.service';
import { BulkService } from '../bulk/bulk.service';

const EVIL = '^(a+)+$';
const EVIL_TEXT = 'a'.repeat(30) + '!';

describe('unsafePatternReason', () => {
  it.each([
    ['a repetition inside a repetition', EVIL],
    ['the same, with words', '^(\\w+\\s?)+$'],
    ['too long', 'a'.repeat(MAX_TENANT_PATTERN + 1)],
    ['not a pattern', '(unclosed'],
    ['empty', ''],
  ])('refuses %s', (_label, pattern) => {
    expect(unsafePatternReason(pattern)).toEqual(expect.any(String));
  });

  it('accepts an ordinary pattern, and refuses flags that are not text', () => {
    expect(unsafePatternReason('order\\s+#?(\\d+)', 'i')).toBeNull();
    expect(unsafePatternReason('\\b(price|harga)\\b')).toBeNull();
    expect(unsafePatternReason('x', 3)).toEqual(expect.any(String));
  });
});

describe('testTenantRegex', () => {
  it('matches nothing, at once, for a pattern saved before it was refused', () => {
    const started = Date.now();
    expect(testTenantRegex(EVIL, 'i', EVIL_TEXT)).toBe(false);
    expect(Date.now() - started).toBeLessThan(50); // run as a RegExp, this text alone takes over a second
  });

  it('tests the start of the text only, and the same way each time (no g state)', () => {
    expect(testTenantRegex('promo', 'gi', 'PROMO today')).toBe(true);
    expect(testTenantRegex('promo', 'gi', 'PROMO today')).toBe(true);
    expect(testTenantRegex('x$', 'i', 'a'.repeat(MAX_TENANT_REGEX_INPUT) + 'x')).toBe(false);
  });
});

// No repetition inside a repetition, so safe-regex2 lets it through; but three .* in a row try every way to split the
// text, about n³ steps: 500 characters take seconds. Each test uses a pattern of its own: stops are counted per pattern.
const SLOW_TEXT = 'a'.repeat(500);

describe('a pattern safe-regex2 lets through, but that backtracks', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('is saved, and stopped on a message at the timeout', () => {
    const slow = '.*.*.*=x';
    expect(unsafePatternReason(slow)).toBeNull();

    const started = Date.now();
    expect(testTenantRegex(slow, 'i', SLOW_TEXT)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000); // run to the end, this text takes seconds
    expect(testTenantRegex(slow, 'i', 'a=x')).toBe(true); // stopped once: it still runs
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ran past 50 ms and was stopped (1 of 3)'));
  });

  it('matches nothing once it was stopped three times, and the log says so', () => {
    const slow = '.*.*.*=y';
    expect(matchTenantRegex(slow, 'i', SLOW_TEXT)).toBe('timeout');
    expect(matchTenantRegex(slow, 'i', SLOW_TEXT)).toBe('timeout');
    expect(matchTenantRegex(slow, 'i', SLOW_TEXT)).toBe('timeout');

    expect(matchTenantRegex(slow, 'i', 'a=y')).toBeNull();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('(3 of 3: it now matches nothing until a restart)'));
  });

  it('gives its match and groups when it does not run long', () => {
    expect(matchTenantRegex('^order (?<item>\\w+)', 'i', 'Order rice')).toMatchObject({ 0: 'Order rice', groups: { item: 'rice' } });
  });
});

describe('AutomationService refuses an unsafe pattern when it is saved', () => {
  const service = new AutomationService();
  const A = prisma.automation as any;
  const base = { profileId: 'p1', name: 'Price', actions: [{ type: 'reply', config: { text: 'hi' } }] };

  beforeEach(() => {
    vi.clearAllMocks();
    A.aggregate.mockResolvedValue({ _max: { priority: 0 } });
    A.findUnique.mockResolvedValue({ id: 'a1', triggerType: 'regex', triggerConfig: { pattern: 'price' }, conditions: [] });
  });

  it('a regex trigger, or a message_matches condition', async () => {
    await expect(service.create({ ...base, triggerType: 'regex', triggerConfig: { pattern: EVIL } } as any)).rejects.toThrow(BadRequestException);
    await expect(
      service.create({ ...base, triggerType: 'all', triggerConfig: {}, conditions: [{ type: 'message_matches', value: EVIL }] } as any),
    ).rejects.toThrow(BadRequestException);
    await expect(service.update('a1', { triggerConfig: { pattern: EVIL } } as any)).rejects.toThrow(BadRequestException);
    expect(A.create).not.toHaveBeenCalled();
    expect(A.update).not.toHaveBeenCalled();
  });

  it('saves a safe one, and a change that touches no pattern', async () => {
    await expect(service.create({ ...base, triggerType: 'regex', triggerConfig: { pattern: 'price|harga' } } as any)).resolves.toBeDefined();
    A.findUnique.mockResolvedValueOnce({ id: 'a1', triggerType: 'regex', triggerConfig: { pattern: EVIL }, conditions: [] });
    await expect(service.update('a1', { name: 'Renamed' } as any)).resolves.toEqual({ name: 'Renamed' });
  });

  it('testRule answers why, and does not run the pattern', async () => {
    A.findUnique.mockResolvedValueOnce({ id: 'a1', triggerType: 'regex', triggerConfig: { pattern: EVIL }, conditions: [] });
    const started = Date.now();
    expect(await service.testRule('a1', EVIL_TEXT)).toEqual({ error: expect.stringMatching(/repeats a repetition/) });
    expect(Date.now() - started).toBeLessThan(50);
  });
});

describe('bulk message variables', () => {
  it('replace a key as plain text, and keep a $ in the value', () => {
    const bulk = new BulkService({} as any) as any;
    expect(bulk.substituteVariables('Hi {name}, {(a+)+} owes {amount}', { name: 'Ana', '(a+)+': 'x', amount: '$& 5' })).toBe('Hi Ana, x owes $& 5');
  });
});
