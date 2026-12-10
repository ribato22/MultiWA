// PushService Unit Tests
// Tests push notification subscription management and delivery

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';

// DNS answers come from the test, not the network. By default a host resolves to a public address.
const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: any[]) => lookupMock(...args) }));

// Mock web-push
vi.mock('web-push', () => ({
  setVapidDetails: vi.fn(),
  sendNotification: vi.fn(),
  generateVAPIDKeys: vi.fn().mockReturnValue({
    publicKey: 'mock-public-key-base64',
    privateKey: 'mock-private-key-base64',
  }),
}));

// Mock Prisma
vi.mock('@multiwa/database', () => ({
  prisma: {
    pushSubscription: {
      upsert: vi.fn(),
      deleteMany: vi.fn(),
      delete: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
  },
}));

import * as webpush from 'web-push';
import { prisma } from '@multiwa/database';
import { PushService } from '@multiwa/engine-runtime';

describe('PushService', () => {
  let pushService: PushService;

  beforeEach(() => {
    vi.clearAllMocks();
    lookupMock.mockReset().mockResolvedValue([{ address: '142.250.4.95', family: 4 }]);
    pushService = new PushService();
  });
  afterEach(() => {
    delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
  });

  describe('subscribe', () => {
    it('should save a push subscription via upsert', async () => {
      vi.mocked(prisma.pushSubscription.upsert).mockResolvedValue({} as any);

      await pushService.subscribe('user-1', {
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        keys: { p256dh: 'key1', auth: 'key2' },
      });

      expect(prisma.pushSubscription.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' },
          create: expect.objectContaining({
            userId: 'user-1',
            endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
            p256dh: 'key1',
            auth: 'key2',
          }),
        }),
      );
    });
  });

  describe('unsubscribe', () => {
    it('should remove a push subscription by userId and endpoint', async () => {
      vi.mocked(prisma.pushSubscription.deleteMany).mockResolvedValue({ count: 1 });

      await pushService.unsubscribe('user-1', 'https://fcm.googleapis.com/fcm/send/abc');

      expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-1',
          endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        },
      });
    });
  });

  describe('hasSubscription', () => {
    it('should return true when user has subscriptions', async () => {
      vi.mocked(prisma.pushSubscription.count).mockResolvedValue(2);

      const result = await pushService.hasSubscription('user-1');

      expect(result).toBe(true);
    });

    it('should return false when user has no subscriptions', async () => {
      vi.mocked(prisma.pushSubscription.count).mockResolvedValue(0);

      const result = await pushService.hasSubscription('user-1');

      expect(result).toBe(false);
    });
  });

  describe('getSubscriptions', () => {
    it('should return all subscriptions for a user', async () => {
      const mockSubs = [
        { id: 'sub-1', endpoint: 'https://fcm.googleapis.com/1', p256dh: 'k1', auth: 'a1' },
        { id: 'sub-2', endpoint: 'https://fcm.googleapis.com/2', p256dh: 'k2', auth: 'a2' },
      ];
      vi.mocked(prisma.pushSubscription.findMany).mockResolvedValue(mockSubs as any);

      const result = await pushService.getSubscriptions('user-1');

      expect(result).toHaveLength(2);
      expect(prisma.pushSubscription.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        select: expect.any(Object),
      });
    });

    it('should return empty array for user with no subscriptions', async () => {
      vi.mocked(prisma.pushSubscription.findMany).mockResolvedValue([]);

      const result = await pushService.getSubscriptions('user-1');

      expect(result).toHaveLength(0);
    });
  });

  describe('sendPush', () => {
    it('should return 0 if no subscriptions found', async () => {
      vi.mocked(prisma.pushSubscription.findMany).mockResolvedValue([]);

      const result = await pushService.sendPush('user-1', 'Test', 'Hello');

      expect(result).toBe(0);
    });
  });

  describe('enabled', () => {
    it('should return false when not configured', () => {
      // A freshly created instance should not be configured
      expect(pushService.enabled).toBe(false);
    });
  });

  describe('a push endpoint never points the server at an address of the caller\'s choosing', () => {
    const keys = { p256dh: 'key1', auth: 'key2' };
    const FCM = 'https://fcm.googleapis.com/fcm/send/abc';

    it.each([
      ['plain http', 'http://fcm.googleapis.com/fcm/send/abc'],
      ['cloud metadata', 'https://169.254.169.254/latest/meta-data/'],
      ['a private address', 'https://10.0.0.5/x'],
      ['loopback', 'https://127.0.0.1:6379/'],
      ['not a URL', 'not a url'],
    ])('subscribe refuses %s and saves nothing', async (_label, endpoint) => {
      await expect(pushService.subscribe('user-1', { endpoint, keys })).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.pushSubscription.upsert).not.toHaveBeenCalled();
    });

    it('refuses a host that resolves to a private address, even with WEBHOOK_ALLOW_PRIVATE_TARGETS=true', async () => {
      process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = 'true';
      lookupMock.mockResolvedValue([{ address: '10.1.2.3', family: 4 }]);

      await expect(pushService.subscribe('user-1', { endpoint: 'https://push.attacker.example/x', keys })).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.pushSubscription.upsert).not.toHaveBeenCalled();
    });

    it('skips a stored endpoint that fails the check, and keeps it', async () => {
      (pushService as any).isConfigured = true;
      vi.mocked(prisma.pushSubscription.findMany).mockResolvedValue([
        { id: 's1', endpoint: 'https://169.254.169.254/latest/meta-data/', p256dh: 'p', auth: 'a' },
        { id: 's2', endpoint: FCM, p256dh: 'p', auth: 'a' },
      ] as any);
      vi.mocked(webpush.sendNotification).mockResolvedValue({ statusCode: 201, headers: {}, body: '' });

      expect(await pushService.sendPush('user-1', 'Title', 'Body')).toBe(1);
      expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
      expect(vi.mocked(webpush.sendNotification).mock.calls[0][0]).toMatchObject({ endpoint: FCM });
      expect(prisma.pushSubscription.delete).not.toHaveBeenCalled();
    });

    it('the test push reports the status, never the headers or body the push service answered with', async () => {
      (pushService as any).isConfigured = true;
      vi.mocked(prisma.pushSubscription.findMany).mockResolvedValue([
        { id: 's1', endpoint: FCM, p256dh: 'p', auth: 'a', createdAt: new Date() },
        { id: 's2', endpoint: FCM + '2', p256dh: 'p', auth: 'a', createdAt: new Date() },
      ] as any);
      vi.mocked(webpush.sendNotification)
        .mockResolvedValueOnce({ statusCode: 201, headers: { 'x-internal': '1' }, body: 'answer' })
        .mockRejectedValueOnce(Object.assign(new Error('Received unexpected response code'), { statusCode: 500, headers: { 'x-internal': '1' }, body: 'answer' }));

      const diagnostics = await pushService.sendPushWithDiagnostics('user-1', 'Title', 'Body');

      expect(diagnostics.results[0]).toMatchObject({ status: 201, success: true });
      expect(diagnostics.results[1]).toMatchObject({ statusCode: 500, success: false });
      for (const result of diagnostics.results) {
        expect(result).not.toHaveProperty('headers');
        expect(result).not.toHaveProperty('body');
      }
    });
  });

  describe('VAPID subject', () => {
    const REPO = 'https://github.com/ribato22/MultiWA';
    const configure = async (stored: unknown) => {
      const settings = { get: vi.fn().mockResolvedValue(stored), set: vi.fn() };
      (pushService as any).settingsService = settings;
      await pushService.onModuleInit();
      return settings;
    };

    it('names the repository when it generates the keys', async () => {
      const settings = await configure(null);

      expect(webpush.setVapidDetails).toHaveBeenCalledWith(REPO, 'mock-public-key-base64', 'mock-private-key-base64');
      expect(settings.set).toHaveBeenCalledWith('vapid', expect.objectContaining({ subject: REPO }));
    });

    it('replaces the old subject on a domain nobody owns, and saves the change', async () => {
      const settings = await configure({ publicKey: 'pub', privateKey: 'priv', subject: 'mailto:admin@multiwa.id' });

      expect(webpush.setVapidDetails).toHaveBeenCalledWith(REPO, 'pub', 'priv');
      expect(settings.set).toHaveBeenCalledWith('vapid', { publicKey: 'pub', privateKey: 'priv', subject: REPO });
    });

    it('keeps a subject that the operator set', async () => {
      const settings = await configure({ publicKey: 'pub', privateKey: 'priv', subject: 'mailto:ops@example.com' });

      expect(webpush.setVapidDetails).toHaveBeenCalledWith('mailto:ops@example.com', 'pub', 'priv');
      expect(settings.set).not.toHaveBeenCalled();
    });
  });
});
