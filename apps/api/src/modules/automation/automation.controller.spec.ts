// AutomationController: each route hands its request to AutomationService, and the bodies it refuses.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ValidationPipe } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { AutomationController } from './automation.controller';
import { CreateAutomationDto, UpdateAutomationDto } from './dto';

describe('AutomationController', () => {
  const service = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (calls, name: string) => (calls[name] ??= vi.fn().mockResolvedValue({ from: name })),
  });
  const controller = new AutomationController(service as never);
  beforeEach(() => vi.clearAllMocks());

  it('hands each route on to the service', async () => {
    const rule = { profileId: 'p1', name: 'Welcome', triggerType: 'all', triggerConfig: {}, actions: [] };
    expect(await controller.create(rule)).toEqual({ from: 'create' });
    await controller.findAll('p1', 'keyword', true);
    for (const route of ['findOne', 'delete', 'toggle', 'getStats'] as const) await controller[route]('a1');
    await controller.update('a1', { name: 'Hello' });
    await controller.test('a1', { message: 'halo' });
    await controller.reorder({ profileId: 'p1', order: ['a2', 'a1'] });

    expect(service.create).toHaveBeenCalledWith(rule);
    expect(service.findAll).toHaveBeenCalledWith('p1', { triggerType: 'keyword', isActive: true });
    for (const route of ['findOne', 'delete', 'toggle', 'getStats']) expect(service[route]).toHaveBeenCalledWith('a1');
    expect(service.update).toHaveBeenCalledWith('a1', { name: 'Hello' });
    expect(service.testRule).toHaveBeenCalledWith('a1', 'halo');
    expect(service.reorder).toHaveBeenCalledWith('p1', ['a2', 'a1']);
  });

  describe('the bodies it refuses', () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true } });
    const refused = (metatype: typeof CreateAutomationDto | typeof UpdateAutomationDto, value: object) =>
      pipe.transform(value, { type: 'body', metatype, data: '' }).then(
        () => 'accepted',
        (e: BadRequestException) => (e.getResponse() as { message: string[] }).message,
      );
    const rule = { profileId: 'p1', name: 'Welcome', triggerConfig: {}, actions: [{ type: 'reply', message: 'Hi' }] };
    const TRIGGERS = 'keyword, regex, new_contact, message_type, all, all_messages, message.received';

    // The API listed schedule and webhook as triggers, and stored any word: a rule nothing would ever run.
    it('a trigger the rule engine does not run', async () => {
      expect(await refused(CreateAutomationDto, { ...rule, triggerType: 'schedule' })).toEqual([
        `triggerType must be one of the following values: ${TRIGGERS}`,
      ]);
      expect(await refused(UpdateAutomationDto, { triggerType: 'webhook' })).toEqual([`triggerType must be one of the following values: ${TRIGGERS}`]);
      for (const triggerType of ['keyword', 'all', 'all_messages', 'message.received']) {
        expect(await refused(CreateAutomationDto, { ...rule, triggerType })).toBe('accepted');
      }
    });

    // The columns are 32-bit integers: a fraction was cut without a word, and a number past them was a 500. A negative cap never
    // ran the rule.
    it('a cooldown, a daily cap or a priority that is not a whole number from 0 to 2147483647', async () => {
      expect(await refused(CreateAutomationDto, { ...rule, triggerType: 'all', cooldownSecs: 1.5, maxTriggersPerDay: -1 })).toEqual([
        'cooldownSecs must be an integer number',
        'maxTriggersPerDay must not be less than 0',
      ]);
      expect(await refused(UpdateAutomationDto, { priority: 3_000_000_000, maxTriggersPerDay: 2.5 })).toEqual([
        'maxTriggersPerDay must be an integer number',
        'priority must not be greater than 2147483647',
      ]);
      expect(await refused(UpdateAutomationDto, { cooldownSecs: 0, maxTriggersPerDay: 0, priority: 0 })).toBe('accepted');
    });
  });
});
