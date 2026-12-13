// Every notifications endpoint works on the signed-in user's own notifications and push subscriptions: the user comes
// from the token, never from the request.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { NotificationsController } from './notifications.controller';

const service = {
  getAll: vi.fn(),
  getUnreadCount: vi.fn(),
  markAsRead: vi.fn(),
  markAllAsRead: vi.fn(),
  delete: vi.fn(),
  clearAll: vi.fn(),
};
const push = {
  getVapidPublicKey: vi.fn(),
  getSubscriptions: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  sendPushWithDiagnostics: vi.fn(),
};
const controller = new NotificationsController(service as any, push as any);
const req = { user: { id: 'u1' } };

describe('NotificationsController', () => {
  beforeEach(() => {
    for (const fn of [...Object.values(service), ...Object.values(push)]) fn.mockReset().mockResolvedValue(undefined);
  });

  it('lists the notifications of the user, 50 from the start unless asked otherwise', async () => {
    await controller.getAll(req);
    expect(service.getAll).toHaveBeenLastCalledWith('u1', { unreadOnly: false, limit: 50, offset: 0 });
    await controller.getAll(req, 'true', '20', '40');
    expect(service.getAll).toHaveBeenLastCalledWith('u1', { unreadOnly: true, limit: 20, offset: 40 });
  });

  it('counts the unread ones of the user', async () => {
    service.getUnreadCount.mockResolvedValue(4);
    await expect(controller.getUnreadCount(req)).resolves.toEqual({ count: 4 });
    expect(service.getUnreadCount).toHaveBeenCalledWith('u1');
  });

  it('marks, deletes and clears the notifications of the user only', async () => {
    await expect(controller.markAsRead('n1', req)).resolves.toEqual({ success: true });
    expect(service.markAsRead).toHaveBeenCalledWith('n1', 'u1');
    await expect(controller.markAllAsRead(req)).resolves.toEqual({ success: true });
    expect(service.markAllAsRead).toHaveBeenCalledWith('u1');
    await expect(controller.deleteOne('n1', req)).resolves.toEqual({ success: true });
    expect(service.delete).toHaveBeenCalledWith('n1', 'u1');
    await expect(controller.clearAll(req)).resolves.toEqual({ success: true });
    expect(service.clearAll).toHaveBeenCalledWith('u1');
  });

  it('gives out the public VAPID key', async () => {
    push.getVapidPublicKey.mockResolvedValue('BPublicKey');
    await expect(controller.getVapidPublicKey()).resolves.toEqual({ publicKey: 'BPublicKey' });
  });

  it("lists, saves and removes the user's own push subscriptions", async () => {
    push.getSubscriptions.mockResolvedValue([]);
    await expect(controller.getSubscriptions(req)).resolves.toEqual({ subscriptions: [], hasSubscription: false });
    push.getSubscriptions.mockResolvedValue([{ id: 's1' }]);
    await expect(controller.getSubscriptions(req)).resolves.toEqual({ subscriptions: [{ id: 's1' }], hasSubscription: true });
    expect(push.getSubscriptions).toHaveBeenCalledWith('u1');

    const subscription = { endpoint: 'https://push.example.com/send/abc', keys: { p256dh: 'p', auth: 'a' } };
    await expect(controller.subscribePush(req, subscription as any, 'Firefox')).resolves.toMatchObject({ success: true });
    expect(push.subscribe).toHaveBeenCalledWith('u1', subscription, 'Firefox');
    await expect(controller.unsubscribePush(req, { endpoint: subscription.endpoint })).resolves.toMatchObject({ success: true });
    expect(push.unsubscribe).toHaveBeenCalledWith('u1', subscription.endpoint);
  });

  it('sends the test push to the user', async () => {
    push.sendPushWithDiagnostics.mockResolvedValue({ sent: 1 });
    await expect(controller.testPush(req)).resolves.toEqual({ sent: 1 });
    expect(push.sendPushWithDiagnostics).toHaveBeenCalledWith('u1', 'Test Notification', expect.any(String), { type: 'test' });
  });
});
