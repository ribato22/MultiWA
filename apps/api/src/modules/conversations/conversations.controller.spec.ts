// ConversationsController: each route hands its request to ConversationsService, with the caller where it needs one.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';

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
      type: 'group', limit: 20, offset: 40, search: 'Ana', status: 'open', assignee: 'me', userId: 'u1',
    });
    expect(service.findOne).toHaveBeenCalledWith('c1', 10);
    expect(service.update).toHaveBeenCalledWith('c1', { status: 'resolved' }, 'u1');
    for (const route of ['markAsRead', 'archive', 'unarchive', 'toggleMute', 'togglePin', 'clearMessages', 'delete']) {
      expect(service[route]).toHaveBeenCalledWith('c1');
    }
    expect(service.getMessages).toHaveBeenCalledWith('c1', { limit: 30, before: 'm9' });
  });

  it("counts the unread messages of the caller's organization", async () => {
    service.getOrgUnreadCount.mockResolvedValueOnce(7);
    expect(await controller.unreadCount(req)).toEqual({ count: 7 });
    expect(service.getOrgUnreadCount).toHaveBeenCalledWith('o1');
  });
});
