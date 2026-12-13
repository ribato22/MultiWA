// Each groups route hands its input to the service as it came. Who may call a route, the scope an API key needs, and
// the tenant check of its profile are held by role-route-coverage.spec.ts and tenant-route-coverage.spec.ts.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
vi.mock('./groups.service', () => ({ GroupsService: class {} }));

import { GroupsController } from './groups.controller';
import type { GroupsService } from './groups.service';

const MEMBERS = { profileId: 'p1', participants: ['628111'] };

describe('GroupsController', () => {
  it.each([
    ['getAll', ['p1'], ['p1']],
    ['getById', ['1@g.us', 'p1'], ['p1', '1@g.us']],
    ['create', [{ profileId: 'p1', name: 'New', participants: ['628111'] }], [{ profileId: 'p1', name: 'New', participants: ['628111'] }]],
    ['update', ['1@g.us', { profileId: 'p1', name: 'Team 2' }], ['1@g.us', { profileId: 'p1', name: 'Team 2' }]],
    ['addParticipants', ['1@g.us', MEMBERS], ['1@g.us', MEMBERS]],
    ['removeParticipants', ['1@g.us', MEMBERS], ['1@g.us', MEMBERS]],
    ['promoteParticipants', ['1@g.us', MEMBERS], ['1@g.us', MEMBERS]],
    ['demoteParticipants', ['1@g.us', MEMBERS], ['1@g.us', MEMBERS]],
    ['leave', ['1@g.us', 'p1'], ['p1', '1@g.us']],
    ['getInviteLink', ['1@g.us', 'p1'], ['p1', '1@g.us']],
    ['revokeInviteLink', ['1@g.us', 'p1'], ['p1', '1@g.us']],
  ] as const)('%s', async (route, args, expected) => {
    const service = { [route]: vi.fn().mockResolvedValue('answer') };
    const controller = new GroupsController(service as unknown as GroupsService);

    await expect((controller[route] as (...a: unknown[]) => Promise<unknown>)(...args)).resolves.toBe('answer');
    expect(service[route]).toHaveBeenCalledWith(...expected);
  });
});
