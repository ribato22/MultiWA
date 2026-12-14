// An organization's bell rings for every active user, or only for the roles given: an alert that only an owner or admin
// can act on, and that the others should not read, names its roles.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({
  prisma: {
    user: { findMany: vi.fn(), findUnique: vi.fn() },
    notification: { create: vi.fn(), findMany: vi.fn(), count: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  },
}));

import { prisma } from '@multiwa/database';
import { NotificationsService, NotificationType } from './notifications.service';

const db = prisma as any;
const SELECT = { id: true, email: true, preferences: true };

describe('NotificationsService.createForOrg', () => {
  // Neither email nor push configured: the bell only.
  const service = new NotificationsService({ enabled: false } as any, { enabled: false } as any);
  beforeEach(() => {
    db.user.findMany.mockReset().mockResolvedValue([{ id: 'u1', email: 'owner@example.com', preferences: {} }]);
    db.notification.create.mockReset().mockResolvedValue({ id: 'n1' });
  });

  it('every active user of the organization, without roles', async () => {
    expect(await service.createForOrg('o1', NotificationType.SYSTEM, 'Title', 'Body', { kind: 'k' })).toEqual([{ id: 'n1' }]);
    expect(db.user.findMany).toHaveBeenCalledWith({ where: { organizationId: 'o1', isActive: true }, select: SELECT });
    expect(db.notification.create).toHaveBeenCalledWith({ data: { userId: 'u1', type: 'system', title: 'Title', body: 'Body', metadata: { kind: 'k' } } });
  });

  it('only the active users of the roles given', async () => {
    await service.createForOrg('o1', NotificationType.SYSTEM, 'Title', 'Body', { kind: 'k' }, ['owner', 'admin']);
    expect(db.user.findMany).toHaveBeenCalledWith({ where: { organizationId: 'o1', isActive: true, role: { in: ['owner', 'admin'] } }, select: SELECT });
  });

  it.each([
    [NotificationType.MESSAGE, { notifyOnMessage: false }],
    [NotificationType.CONNECTION, { notifyOnConnect: false }],
    [NotificationType.DISCONNECTION, { notifyOnDisconnect: false }],
  ])('not a user who turned %s off', async (type, preferences) => {
    db.user.findMany.mockResolvedValue([{ id: 'u1', preferences }, { id: 'u2', preferences: null }]);
    await service.createForOrg('o1', type, 'Title', 'Body');
    expect(db.notification.create).toHaveBeenCalledTimes(1);
    expect(db.notification.create.mock.calls[0][0].data.userId).toBe('u2');
  });

  it('a system alert even to a user who turned the other types off', async () => {
    db.user.findMany.mockResolvedValue([{ id: 'u1', preferences: { notifyOnMessage: false, notifyOnConnect: false, notifyOnDisconnect: false } }]);
    await service.createForOrg('o1', NotificationType.SYSTEM, 'Title', 'Body');
    expect(db.notification.create).toHaveBeenCalledTimes(1);
  });

  it('the other users when the notification of one cannot be written', async () => {
    db.user.findMany.mockResolvedValue([{ id: 'u1', preferences: {} }, { id: 'u2', preferences: {} }]);
    db.notification.create.mockRejectedValueOnce(new Error('Foreign key constraint violated')).mockResolvedValueOnce({ id: 'n2' });
    await expect(service.createForOrg('o1', NotificationType.SYSTEM, 'Title', 'Body')).resolves.toEqual([{ id: 'n2' }]);
    expect(db.notification.create).toHaveBeenCalledTimes(2);
  });
});

// A notification goes out by email and push too, where they are configured: by email to a user who turned email on
// (Settings shows it off until then), by push unless the user turned push off. Neither holds the notification up, and
// neither failing loses it.
describe('NotificationsService.create, by email and push', () => {
  const email = { enabled: true, send: vi.fn() };
  const push = { enabled: true, sendPush: vi.fn() };
  const service = new NotificationsService(email as any, push as any);
  const assigned = { userId: 'u1', type: NotificationType.ASSIGNMENT, title: 'A chat was assigned to you', body: 'Ana', metadata: { conversationId: 'c1' } };
  /** Lets the email and the push, which create does not wait for, finish. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    db.notification.create.mockReset().mockResolvedValue({ id: 'n1' });
    db.user.findUnique.mockReset().mockResolvedValue({ email: 'agent@example.com', preferences: { emailNotifications: true } });
    email.send.mockReset().mockResolvedValue(undefined);
    push.sendPush.mockReset().mockResolvedValue(undefined);
  });

  it('does not email a user who never turned email on, as Settings shows, and still pushes', async () => {
    db.user.findUnique.mockResolvedValue({ email: 'agent@example.com', preferences: {} });
    await service.create(assigned);
    await settle();
    expect(email.send).not.toHaveBeenCalled();
    expect(push.sendPush).toHaveBeenCalledTimes(1);
  });

  it('emails a user who turned email on, and pushes to one who has not turned push off', async () => {
    await expect(service.create(assigned)).resolves.toEqual({ id: 'n1' });
    await settle();
    expect(email.send).toHaveBeenCalledWith({ to: 'agent@example.com', subject: '[MultiWA] A chat was assigned to you', text: 'Ana' });
    expect(push.sendPush).toHaveBeenCalledWith('u1', 'A chat was assigned to you', 'Ana', { conversationId: 'c1' });
  });

  it('neither emails nor pushes a user who turned them off, and does not email a user without an address', async () => {
    db.user.findUnique.mockResolvedValue({ email: 'agent@example.com', preferences: { emailNotifications: false, pushNotifications: false } });
    await service.create(assigned);
    await settle();
    expect(email.send).not.toHaveBeenCalled();
    expect(push.sendPush).not.toHaveBeenCalled();

    db.user.findUnique.mockResolvedValue({ email: null, preferences: null });
    await service.create(assigned);
    await settle();
    expect(email.send).not.toHaveBeenCalled();
    expect(push.sendPush).toHaveBeenCalledTimes(1);
  });

  it('keeps the notification when the email and the push fail', async () => {
    email.send.mockRejectedValue(new Error('SMTP unreachable'));
    push.sendPush.mockRejectedValue(new Error('push service unreachable'));
    await expect(service.create(assigned)).resolves.toEqual({ id: 'n1' });
    await settle();
    expect(email.send).toHaveBeenCalled();
    expect(push.sendPush).toHaveBeenCalled();
  });

  it('reads no preferences where neither is configured', async () => {
    const bellOnly = new NotificationsService({ enabled: false } as any, { enabled: false } as any);
    await bellOnly.create(assigned);
    await settle();
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});

// GET /notifications passes its `limit` through: NaN for one that is not a number.
describe('NotificationsService.getAll', () => {
  const service = new NotificationsService({ enabled: false } as any, { enabled: false } as any);
  beforeEach(() => {
    db.notification.findMany.mockReset().mockResolvedValue([]);
    db.notification.count.mockReset().mockResolvedValue(0);
  });

  it.each([[undefined, 50], [20, 20], [100_000, 1000], [Number.NaN, 50]])('a limit of %s loads a page of %i', async (limit, take) => {
    await service.getAll('u1', { limit });
    expect(db.notification.findMany).toHaveBeenCalledWith(expect.objectContaining({ take }));
  });
});

// A user reads, marks and clears only their own notifications: every query names the user.
describe("NotificationsService, one user's bell", () => {
  const service = new NotificationsService({ enabled: false } as any, { enabled: false } as any);
  beforeEach(() => {
    db.notification.findMany.mockReset().mockResolvedValue([]);
    db.notification.count.mockReset().mockResolvedValue(3);
    db.notification.updateMany.mockReset().mockResolvedValue({ count: 1 });
    db.notification.deleteMany.mockReset().mockResolvedValue({ count: 1 });
  });

  it('lists and counts the unread ones of the user', async () => {
    await expect(service.getAll('u1', { unreadOnly: true, offset: 20 })).resolves.toEqual({ notifications: [], total: 3 });
    expect(db.notification.findMany).toHaveBeenCalledWith({ where: { userId: 'u1', isRead: false }, orderBy: { createdAt: 'desc' }, take: 50, skip: 20 });
    await expect(service.getUnreadCount('u1')).resolves.toBe(3);
    expect(db.notification.count).toHaveBeenLastCalledWith({ where: { userId: 'u1', isRead: false } });
  });

  it("marks and deletes a notification only if it is the user's", async () => {
    await service.markAsRead('n1', 'u1');
    expect(db.notification.updateMany).toHaveBeenCalledWith({ where: { id: 'n1', userId: 'u1' }, data: { isRead: true } });
    await service.delete('n1', 'u1');
    expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: { id: 'n1', userId: 'u1' } });
  });

  it("marks all and clears all of the user's own", async () => {
    await service.markAllAsRead('u1');
    expect(db.notification.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', isRead: false }, data: { isRead: true } });
    await service.clearAll('u1');
    expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
  });
});
