// BroadcastController: each route hands its request to BroadcastService, and the bodies it refuses.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ValidationPipe } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { BroadcastController } from './broadcast.controller';
import { CreateBroadcastDto } from './dto';

describe('BroadcastController', () => {
  const service = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (calls, name: string) => (calls[name] ??= vi.fn().mockResolvedValue({ from: name })),
  });
  const controller = new BroadcastController(service as never);
  beforeEach(() => vi.clearAllMocks());

  it('hands each route on to the service', async () => {
    const dto = { profileId: 'p1', name: 'News', message: { type: 'text', text: 'hi' }, recipients: { type: 'all' as const, value: [] } };
    expect(await controller.create(dto)).toEqual({ from: 'create' });
    await controller.findAll('p1', 'running');
    await controller.findOne('b1');
    await controller.update('b1', { name: 'Renamed' });
    await controller.delete('b1');
    await controller.schedule('b1', { scheduledAt: '2027-01-01T09:00:00Z' });
    for (const route of ['start', 'pause', 'resume', 'cancel', 'getStats'] as const) await controller[route]('b1');
    await controller.getRecipients('b1', 'failed', 10, 20);

    expect(service.create).toHaveBeenCalledWith(dto);
    expect(service.findAll).toHaveBeenCalledWith('p1', { status: 'running', limit: undefined, offset: undefined });
    expect(service.findOne).toHaveBeenCalledWith('b1');
    expect(service.update).toHaveBeenCalledWith('b1', { name: 'Renamed' });
    expect(service.delete).toHaveBeenCalledWith('b1');
    expect(service.schedule).toHaveBeenCalledWith('b1', { scheduledAt: '2027-01-01T09:00:00Z' });
    for (const route of ['start', 'pause', 'resume', 'cancel', 'getStats']) expect(service[route]).toHaveBeenCalledWith('b1');
    expect(service.getRecipients).toHaveBeenCalledWith('b1', { status: 'failed', limit: 10, offset: 20 });
  });

  // The snapshot held a number per recipient, so a broadcast to every contact answered with all of them.
  it('answers a broadcast without its recipient snapshot or cursor', async () => {
    const row = { id: 'b1', name: 'News', status: 'paused', resolvedRecipients: ['628111'], cursor: 1, stats: { total: 1 } };
    for (const route of ['create', 'findOne', 'update', 'schedule', 'pause', 'cancel']) service[route].mockResolvedValueOnce(row);
    const answers = [
      await controller.create({} as never),
      await controller.findOne('b1'),
      await controller.update('b1', {}),
      await controller.schedule('b1', { scheduledAt: '2027-01-01T09:00:00Z' }),
      await controller.pause('b1'),
      await controller.cancel('b1'),
    ];
    for (const answer of answers) expect(answer).toEqual({ id: 'b1', name: 'News', status: 'paused', stats: { total: 1 } });

    await controller.findAll('p1', undefined, '20', '40');
    expect(service.findAll).toHaveBeenLastCalledWith('p1', { status: undefined, limit: '20', offset: '40' });
  });

  // With no recipients the broadcast was not stored: Prisma refused the row, and the answer was a 500.
  it('refuses a broadcast with no recipients, or recipients it cannot read', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true } });
    const refused = (value: object) =>
      pipe.transform(value, { type: 'body', metatype: CreateBroadcastDto, data: '' }).then(
        () => 'accepted',
        (e: BadRequestException) => (e.getResponse() as { message: string[] }).message,
      );
    const body = { profileId: 'p1', name: 'News', message: { type: 'text', text: 'hi' } };
    expect(await refused(body)).toEqual(['recipients should not be null or undefined']);
    expect(await refused({ ...body, recipients: { type: 'everyone', value: [] } })).toEqual([
      'recipients.type must be one of the following values: tags, contacts, all',
    ]);
    expect(await refused({ ...body, recipients: { type: 'tags', value: ['vip'] } })).toBe('accepted');
  });
});
