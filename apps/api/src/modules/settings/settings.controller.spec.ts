// Server-wide settings (SMTP, storage) are the server owner's: the owner of the oldest organization, checked by the
// auth guard (@Roles + @ServerOwnerOnly), not by each handler. A test gets the form as it was sent (the service fills
// in a secret it left masked), and a new SMTP config reaches the email transporter at once.
import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { GUARDS_METADATA } from '@nestjs/common/constants';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
vi.mock('@multiwa/engine-runtime', () => ({ EmailService: class {} }));

import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { SERVER_OWNER_KEY } from '../auth/decorators/server-owner.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SettingsController } from './settings.controller';

describe('SettingsController', () => {
  it("is for the server's owner, signed in", () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, SettingsController)).toEqual([JwtAuthGuard]);
    expect(Reflect.getMetadata(ROLES_KEY, SettingsController)).toEqual(['owner']);
    expect(Reflect.getMetadata(SERVER_OWNER_KEY, SettingsController)).toBe(true);
  });
});

describe('SettingsController routes', () => {
  const settings = {
    getStorageConfigMasked: vi.fn().mockResolvedValue('storage masked'),
    updateStorageConfig: vi.fn(),
    testStorageConnection: vi.fn().mockResolvedValue('storage tested'),
    getSmtpConfigMasked: vi.fn().mockResolvedValue('smtp masked'),
    updateSmtpConfig: vi.fn(),
    testSmtpConnection: vi.fn().mockResolvedValue('smtp tested'),
  };
  const email = { reconfigure: vi.fn().mockResolvedValue({ configured: true }) };
  const controller = new SettingsController(settings as any, email as any);
  const STORAGE = { type: 's3' as const, s3Endpoint: 'https://s3.example.com', s3AccessKey: 'AK••••••' };
  const SMTP = { host: 'smtp.example.com', pass: 'pa••••••' };

  it('reads, saves and tests the storage config', async () => {
    expect(await controller.getStorageConfig()).toBe('storage masked');
    expect(await controller.updateStorageConfig(STORAGE)).toEqual({ success: true, message: 'Storage configuration updated' });
    expect(settings.updateStorageConfig).toHaveBeenCalledWith(STORAGE);

    expect(await controller.testStorageConnection(STORAGE)).toBe('storage tested');
    expect(settings.testStorageConnection).toHaveBeenLastCalledWith(STORAGE, { createBucketIfMissing: false });
    await controller.testStorageConnection(STORAGE, 'true');
    expect(settings.testStorageConnection).toHaveBeenLastCalledWith(STORAGE, { createBucketIfMissing: true });
  });

  it('reads, saves and tests the SMTP config, and reloads the transporter after a save', async () => {
    expect(await controller.getSmtpConfig()).toBe('smtp masked');
    expect(await controller.updateSmtpConfig(SMTP)).toEqual({ success: true, message: 'SMTP configuration updated', smtp: { configured: true } });
    expect(settings.updateSmtpConfig).toHaveBeenCalledWith(SMTP);
    expect(email.reconfigure).toHaveBeenCalledTimes(1);

    expect(await controller.testSmtpConnection(SMTP, 'owner@example.com')).toBe('smtp tested');
    expect(settings.testSmtpConnection).toHaveBeenCalledWith(SMTP, { sendTestTo: 'owner@example.com' });
  });
});
