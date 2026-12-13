// AutomationService.reorder. The tenant guard checks the profile named in the body, so every rule the order names
// must be that profile's: a rule of another profile, or of another organization, is never touched.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Logger, NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    automation: {
      count: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn((args) => args),
      updateMany: vi.fn((args) => args),
      aggregate: vi.fn(),
      create: vi.fn((args) => args.data),
      findMany: vi.fn(async () => []),
      delete: vi.fn(),
    },
    $transaction: vi.fn(async (ops) => ops),
  },
}));

import { prisma } from '@multiwa/database';
import { AutomationService } from './automation.service';

const A = prisma.automation as any;
const transaction = prisma.$transaction as any;

describe('AutomationService.reorder', () => {
  const service = new AutomationService();

  beforeEach(() => vi.clearAllMocks());

  it("refuses an order naming a rule that is not the profile's, and changes nothing", async () => {
    A.count.mockResolvedValueOnce(1);
    await expect(service.reorder('p1', ['a1', 'rule-of-another-org'])).rejects.toThrow(NotFoundException);
    expect(A.count).toHaveBeenCalledWith({ where: { profileId: 'p1', id: { in: ['a1', 'rule-of-another-org'] } } });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("sets the priorities in the order given, on the profile's rules only", async () => {
    A.count.mockResolvedValueOnce(2);
    await expect(service.reorder('p1', ['a2', 'a1'])).resolves.toEqual({ success: true });
    expect(A.updateMany.mock.calls.map(([args]: [unknown]) => args)).toEqual([
      { where: { id: 'a2', profileId: 'p1' }, data: { priority: 1 } },
      { where: { id: 'a1', profileId: 'p1' }, data: { priority: 2 } },
    ]);
    expect(A.update).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});

// POST /automation/:id/test answers as the rule engine matches: every keyword mode, and the all trigger.
describe('AutomationService.testRule', () => {
  const service = new AutomationService();
  const rule = (triggerType: string, triggerConfig: object) =>
    A.findUnique.mockResolvedValueOnce({ id: 'a1', name: 'r', triggerType, triggerConfig, actions: [{ type: 'reply', message: 'hi' }] });

  it('matches a keyword at the end, or as a whole word', async () => {
    rule('keyword', { keywords: ['thanks'], matchMode: 'endsWith' });
    expect(await service.testRule('a1', 'ok, thanks')).toMatchObject({ matches: true, matchDetails: { matchedKeyword: 'thanks' } });
    rule('keyword', { keywords: ['price'], matchMode: 'word' });
    expect(await service.testRule('a1', 'what is the price?')).toMatchObject({ matches: true });
    rule('keyword', { keywords: ['price'], matchMode: 'word' });
    expect(await service.testRule('a1', 'pricelist')).toMatchObject({ matches: false });
  });

  it('matches any message with the all trigger, and says nothing runs a trigger the engine does not run', async () => {
    rule('all', {});
    expect(await service.testRule('a1', 'anything')).toMatchObject({ matches: true });
    rule('webhook', {});
    expect(await service.testRule('a1', 'anything')).toMatchObject({ matches: false, matchDetails: { note: 'Nothing runs this trigger type' } });
  });
});

describe('AutomationService: a rule kept and changed', () => {
  const service = new AutomationService();
  const stored = { id: 'a1', name: 'Welcome', isActive: true, triggerType: 'all', triggerConfig: {}, conditions: [], maxTriggersPerDay: 50, cooldownSecs: 60 };
  beforeEach(() => vi.clearAllMocks());

  it("comes after the profile's last rule, active and with no count yet, unless the body says otherwise", async () => {
    A.aggregate.mockResolvedValueOnce({ _max: { priority: 5 } }).mockResolvedValueOnce({ _max: { priority: null } });
    const base = { profileId: 'p1', name: 'Welcome', triggerType: 'all', triggerConfig: {}, actions: [{ type: 'reply', message: 'Hi' }] };
    expect(await service.create(base)).toEqual({
      ...base,
      isActive: true,
      priority: 6,
      conditions: [],
      cooldownSecs: 0,
      maxTriggersPerDay: undefined,
      stats: { triggerCount: 0, lastTriggered: null, todayCount: 0 },
    });
    expect(await service.create({ ...base, isActive: false, cooldownSecs: 30, maxTriggersPerDay: 10 })).toMatchObject({
      isActive: false,
      priority: 1,
      cooldownSecs: 30,
      maxTriggersPerDay: 10,
    });
    expect(A.aggregate).toHaveBeenCalledWith({ where: { profileId: 'p1' }, _max: { priority: true } });
  });

  it("lists a profile's rules by priority, of a trigger type and active or not when asked", async () => {
    await service.findAll('p1', {});
    await service.findAll('p1', { triggerType: 'keyword', isActive: false });
    expect(A.findMany.mock.calls.map(([args]: [any]) => args)).toEqual([
      { where: { profileId: 'p1' }, orderBy: { priority: 'asc' } },
      { where: { profileId: 'p1', triggerType: 'keyword', isActive: false }, orderBy: { priority: 'asc' } },
    ]);
  });

  it('a rule that is not there is a 404, and nothing is changed or deleted', async () => {
    A.findUnique.mockResolvedValue(null);
    for (const call of [service.findOne('gone'), service.update('gone', { name: 'x' }), service.delete('gone'), service.toggle('gone'), service.getStats('gone')]) {
      await expect(call).rejects.toThrow(new NotFoundException('Automation not found'));
    }
    expect(A.update).not.toHaveBeenCalled();
    expect(A.delete).not.toHaveBeenCalled();
  });

  it('changes what the body names, deletes, and turns a rule on or off', async () => {
    A.findUnique.mockResolvedValue(stored);
    expect(await service.update('a1', { name: 'Hello' })).toEqual({ where: { id: 'a1' }, data: { name: 'Hello' } });
    expect(await service.delete('a1')).toEqual({ success: true });
    expect(A.delete).toHaveBeenCalledWith({ where: { id: 'a1' } });
    expect(await service.toggle('a1')).toEqual({ where: { id: 'a1' }, data: { isActive: false } });
  });

  it('reports how often a rule ran, as 0 before it ever did', async () => {
    A.findUnique.mockResolvedValueOnce({ ...stored, stats: { triggerCount: 7, todayCount: 2, lastTriggered: '2026-12-13T08:00:00.000Z' } });
    expect(await service.getStats('a1')).toEqual({
      id: 'a1', name: 'Welcome', isActive: true, triggerCount: 7, todayCount: 2, lastTriggered: '2026-12-13T08:00:00.000Z', maxTriggersPerDay: 50, cooldownSecs: 60,
    });
    A.findUnique.mockResolvedValueOnce({ ...stored, stats: {} });
    expect(await service.getStats('a1')).toMatchObject({ triggerCount: 0, todayCount: 0, lastTriggered: undefined });
  });
});

describe('AutomationService.testRule, the other triggers', () => {
  const service = new AutomationService();
  const rule = (triggerType: string, triggerConfig: object) =>
    A.findUnique.mockResolvedValueOnce({ id: 'a1', name: 'r', triggerType, triggerConfig, actions: [{ type: 'reply', message: 'hi' }] });

  it('a regex gives its match and named groups, and the actions it would run', async () => {
    rule('regex', { pattern: '^order (?<item>\\w+)' });
    expect(await service.testRule('a1', 'Order rice please')).toEqual({
      automation: { id: 'a1', name: 'r', triggerType: 'regex' },
      testMessage: 'Order rice please',
      matches: true,
      matchDetails: { match: 'Order rice', groups: { item: 'rice' } },
      actions: [{ type: 'reply', message: 'hi' }],
    });
    rule('regex', { pattern: '^order', flags: 'u' });
    expect(await service.testRule('a1', 'Order rice')).toMatchObject({ matches: false, actions: null });
  });

  it('a regex that runs past the timeout is stopped, and the answer says why', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    rule('regex', { pattern: '.*.*.*=z' }); // safe-regex2 lets it through; 500 characters take seconds

    expect(await service.testRule('a1', 'a'.repeat(500))).toEqual({
      error: 'The pattern ran longer than 50 ms on this text and was stopped: it can stall the server',
    });
    warn.mockRestore();
  });

  it('a new contact matches, and a message type is not told by its text', async () => {
    rule('new_contact', {});
    expect(await service.testRule('a1', 'hi')).toMatchObject({ matches: true, matchDetails: { note: 'This trigger fires for new contacts only' } });
    rule('message_type', { types: ['image'] });
    expect(await service.testRule('a1', 'hi')).toMatchObject({
      matches: false,
      matchDetails: { note: 'This trigger fires on the type of a message, not on its text' },
      actions: null,
    });
  });
});
