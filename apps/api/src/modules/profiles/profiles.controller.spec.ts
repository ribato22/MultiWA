// ProfilesController: each route hands its request to ProfilesService, the list with the caller's organization and a
// new profile with the caller. Deleting a profile, which deletes its recordings, is for owners and admins only.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
vi.mock('./profiles.service', () => ({ ProfilesService: class {} }));

import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { API_KEY_SCOPE } from '../auth/decorators/require-scope.decorator';
import { ProfilesController } from './profiles.controller';

describe('ProfilesController', () => {
  const service = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (calls, name: string) => (calls[name] ??= vi.fn().mockResolvedValue({ from: name })),
  });
  const controller = new ProfilesController(service as never);
  beforeEach(() => vi.clearAllMocks());

  it('hands each route on to the service', async () => {
    const user = { organizationId: 'o1', sub: 'u1' };
    expect(await controller.findAll({ user }, 'w1')).toEqual({ from: 'findAll' });
    await controller.findAll({ user });
    await controller.findOne('p1');
    await controller.create({ workspaceId: 'w1', name: 'Support line' }, { user });
    await controller.update('p1', { name: 'Sales line' });
    await controller.delete('p1');
    await controller.connect('p1');
    await controller.disconnect('p1');
    expect(await controller.status('p1')).toEqual({ from: 'getStatus' });

    expect(service.findAll.mock.calls).toEqual([['o1', 'w1'], ['o1', undefined]]);
    expect(service.create).toHaveBeenCalledWith({ workspaceId: 'w1', name: 'Support line' }, user);
    expect(service.update).toHaveBeenCalledWith('p1', { name: 'Sales line' });
    for (const name of ['findOne', 'delete', 'connect', 'disconnect', 'getStatus']) expect(service[name]).toHaveBeenCalledWith('p1');
  });

  it('lets only owners and admins delete a profile, and reads need profiles:read on a scoped key', () => {
    const meta = (key: string, route: keyof ProfilesController) => Reflect.getMetadata(key, ProfilesController.prototype[route]);
    expect(meta(ROLES_KEY, 'delete')).toEqual(['owner', 'admin']);
    expect(['findAll', 'findOne', 'status'].map((route) => meta(API_KEY_SCOPE, route as keyof ProfilesController))).toEqual(
      Array(3).fill(['profiles:read']),
    );
    expect(Reflect.getMetadata(API_KEY_SCOPE, ProfilesController)).toEqual(['profiles:write']);
  });
});
