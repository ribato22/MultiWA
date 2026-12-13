// AccountsController: each route hands its request to AccountsService, with the caller's user id where it needs one.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { AccountsController } from './accounts.controller';

describe('AccountsController', () => {
  const service = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (calls, name: string) => (calls[name] ??= vi.fn().mockResolvedValue({ from: name })),
  });
  const controller = new AccountsController(service as never);
  beforeEach(() => vi.clearAllMocks());

  it('hands each route on to the service', async () => {
    expect(await controller.findOne('a1')).toEqual({ from: 'findOne' });
    await controller.update('a1', { name: 'Support' });
    await controller.remove('a1');
    await controller.getProfiles('a1');
    await controller.createProfile('a1', { name: 'Support line' });
    for (const route of ['getProfile', 'deleteProfile', 'connectProfile', 'disconnectProfile', 'getQr'] as const) {
      await controller[route]('a1', 'p1');
    }

    expect(service.findOne).toHaveBeenCalledWith('a1');
    expect(service.update).toHaveBeenCalledWith('a1', { name: 'Support' });
    expect(service.remove).toHaveBeenCalledWith('a1');
    expect(service.getProfiles).toHaveBeenCalledWith('a1');
    expect(service.createProfile).toHaveBeenCalledWith('a1', { name: 'Support line' });
    for (const route of ['getProfile', 'deleteProfile', 'connectProfile', 'disconnectProfile', 'getQr']) {
      expect(service[route]).toHaveBeenCalledWith('a1', 'p1');
    }
  });

  // A JWT carries the user id as sub, an API key's user as id.
  it("lists and creates for the caller's user, signed in or by API key", async () => {
    await controller.findAll({ user: { sub: 'u1' } });
    await controller.findAll({ user: { id: 'u2' } });
    await controller.create({ name: 'Sales' }, { user: { sub: 'u1' } });
    await controller.create({ name: 'Sales' }, { user: { id: 'u2' } });
    expect(service.findAll.mock.calls).toEqual([['u1'], ['u2']]);
    expect(service.create.mock.calls).toEqual([
      [{ name: 'Sales' }, 'u1'],
      [{ name: 'Sales' }, 'u2'],
    ]);
  });
});
