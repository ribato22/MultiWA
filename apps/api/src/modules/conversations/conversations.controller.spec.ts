// ConversationsController: each route hands its request to ConversationsService, with the caller where it needs one.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ForbiddenException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
vi.mock('./conversations.service', () => ({ ConversationsService: class {} }));

import { ConversationsController } from './conversations.controller';

describe('ConversationsController', () => {
  const service = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (calls, name: string) => (calls[name] ??= vi.fn().mockResolvedValue({ from: name })),
  });
  const controller = new ConversationsController(service as never);
  const req = { user: { id: 'u1', organizationId: 'o1' } };
  beforeEach(() => vi.clearAllMocks());

  it('hands each route on to the service', async () => {
    expect(await controller.findAll(req, 'p1', 'group', 20, 40, 'Ana', 'open', 'me')).toEqual({ from: 'findAll' });
    await controller.findOne('c1', 10);
    await controller.update(req, 'c1', { status: 'resolved' });
    for (const route of ['markAsRead', 'archive', 'unarchive', 'toggleMute', 'togglePin', 'clearMessages', 'delete'] as const) {
      await controller[route]('c1');
    }
    await controller.getMessages('c1', 30, 'm9');

    expect(service.findAll).toHaveBeenCalledWith('p1', {
      type: 'group', limit: 20, offset: 40, search: 'Ana', status: 'open', assignee: 'me', userId: 'u1', organizationId: 'o1',
    });
    expect(service.findOne).toHaveBeenCalledWith('c1', 10);
    expect(service.update).toHaveBeenCalledWith('c1', { status: 'resolved' }, 'u1');
    for (const route of ['markAsRead', 'archive', 'unarchive', 'toggleMute', 'togglePin', 'clearMessages', 'delete']) {
      expect(service[route]).toHaveBeenCalledWith('c1');
    }
    expect(service.getMessages).toHaveBeenCalledWith('c1', { limit: 30, before: 'm9' });
  });

  // GET /profiles needs profiles:read of a key with a scope list: the list of every profile's chats does too.
  it("lists every profile's chats for a login, or a key that may list the profiles", async () => {
    for (const user of [req.user, { ...req.user, apiKeyScopes: [] }, { ...req.user, apiKeyScopes: ['messages:read', 'profiles:read'] }]) {
      expect(await controller.findAll({ user })).toEqual({ from: 'findAll' });
    }
    expect(service.findAll).toHaveBeenCalledTimes(3);
    expect(service.findAll).toHaveBeenLastCalledWith(undefined, expect.objectContaining({ organizationId: 'o1' }));

    await expect(controller.findAll({ user: { ...req.user, apiKeyScopes: ['messages:read'] } })).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.findAll).toHaveBeenCalledTimes(3);
    // One profile's chats need no more than today.
    await controller.findAll({ user: { ...req.user, apiKeyScopes: ['messages:read'] } }, 'p1');
    expect(service.findAll).toHaveBeenLastCalledWith('p1', expect.objectContaining({ organizationId: 'o1' }));
  });

  it("counts the unread messages of the caller's organization, per profile for a caller who may list the profiles", async () => {
    service.getOrgUnreadCount.mockResolvedValue({ count: 7, byProfile: { p1: 7 } });
    expect(await controller.unreadCount(req)).toEqual({ count: 7, byProfile: { p1: 7 } });
    expect(await controller.unreadCount({ user: { ...req.user, apiKeyScopes: ['messages:read', 'profiles:read'] } })).toEqual({ count: 7, byProfile: { p1: 7 } });
    expect(await controller.unreadCount({ user: { ...req.user, apiKeyScopes: ['messages:read'] } })).toEqual({ count: 7 });
    expect(service.getOrgUnreadCount).toHaveBeenCalledWith('o1');
  });
});
