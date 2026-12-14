// SettingsService keeps the S3 and SMTP secrets encrypted. A secret an earlier release stored must still read back, and
// a new one is stored encrypted, never as it was typed. The GET shows a secret masked; a form that sends it back masked
// keeps the saved one, when saved and when tested, and a test is of the form as it would be saved. The storage GET also
// says which storage is in effect since the API started, and whether the saved one waits for a restart; a storage
// config that could not be used at the next start is not saved.
import { BadRequestException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: { systemSettings: { findUnique: vi.fn(), upsert: vi.fn() } } }));

const s3 = vi.hoisted(() => ({ config: undefined as any, send: vi.fn() }));
vi.mock('@aws-sdk/client-s3', () => {
  const command = (name: string) => class { name = name; constructor(public input: unknown) {} };
  return {
    S3Client: class { constructor(config: unknown) { s3.config = config; } send = s3.send; },
    ListBucketsCommand: command('ListBuckets'),
    HeadBucketCommand: command('HeadBucket'),
    CreateBucketCommand: command('CreateBucket'),
  };
});
const smtp = vi.hoisted(() => ({ options: undefined as any, verify: vi.fn(), sendMail: vi.fn() }));
vi.mock('nodemailer', () => ({
  createTransport: (options: unknown) => {
    smtp.options = options;
    return { verify: smtp.verify, sendMail: smtp.sendMail };
  },
}));

import { prisma } from '@multiwa/database';
import { loadStorageSettings } from '@multiwa/engine-runtime';
import { SettingsService } from './settings.service';

const db = prisma as any;
const HEX_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
// 'lookup-token-1', encrypted under HEX_KEY with the IV 00112233445566778899aabbccddeeff.
const STORED = '00112233445566778899aabbccddeeff:da307f0b3f43ce1b77f14e89077ed84e:2f76d72d7e8d2054d5f1ee1142d3';

describe('SettingsService secrets', () => {
  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_KEY', HEX_KEY);
    db.systemSettings.findUnique.mockReset();
    db.systemSettings.upsert.mockReset().mockResolvedValue({});
  });
  afterEach(() => vi.unstubAllEnvs());

  it('reads back an S3 secret key stored by an earlier release', async () => {
    db.systemSettings.findUnique.mockResolvedValue({ key: 'storage', value: { type: 's3', s3SecretKeyEnc: STORED } });
    expect((await new SettingsService().getStorageConfig()).s3SecretKey).toBe('lookup-token-1');
  });

  it('stores a new SMTP password encrypted, and reads it back', async () => {
    db.systemSettings.findUnique.mockResolvedValue(null);
    await new SettingsService().updateSmtpConfig({ host: 'smtp.example.com', port: 587, pass: 'p4ss-w0rd' });
    const stored = db.systemSettings.upsert.mock.calls[0][0].create.value.passEnc;
    expect(stored).toMatch(/^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(JSON.stringify(db.systemSettings.upsert.mock.calls)).not.toContain('p4ss-w0rd');
    db.systemSettings.findUnique.mockResolvedValue({ key: 'smtp', value: { host: 'smtp.example.com', passEnc: stored } });
    expect((await new SettingsService().getSmtpConfig()).pass).toBe('p4ss-w0rd');
  });
});

describe('SettingsService storage type', () => {
  beforeEach(() => db.systemSettings.findUnique.mockReset().mockResolvedValue(null));
  afterEach(() => vi.unstubAllEnvs());

  // Uploads go where STORAGE_TYPE says. S3_ENDPOINT alone may be there for call recordings (CALL_RECORDINGS_STORAGE=s3).
  it('reports the storage STORAGE_TYPE picks for uploads, not S3 because an S3 endpoint is set', async () => {
    vi.stubEnv('S3_ENDPOINT', 'https://s3.example.com');
    vi.stubEnv('STORAGE_TYPE', 'local');
    expect((await new SettingsService().getStorageConfig()).type).toBe('local');
    vi.stubEnv('STORAGE_TYPE', 's3');
    expect((await new SettingsService().getStorageConfig()).type).toBe('s3');
  });
});

describe('SettingsService, the forms', () => {
  // The saved S3 config, its keys encrypted under HEX_KEY.
  let SAVED_STORAGE: Record<string, unknown>;
  let SAVED_SMTP: Record<string, unknown>;
  const service = new SettingsService();

  beforeEach(async () => {
    vi.stubEnv('ENCRYPTION_KEY', HEX_KEY);
    const { encrypt } = await import('../../common/crypto/secret-box');
    SAVED_STORAGE = {
      type: 's3', s3Endpoint: 'https://s3.example.com', s3Bucket: 'media', s3Region: 'eu-west-1',
      s3AccessKeyEnc: encrypt('AKSAVED'), s3SecretKeyEnc: encrypt('secret-saved'),
    };
    SAVED_SMTP = { host: 'smtp.example.com', port: 587, from: 'bot@example.com', secure: false, userEnc: encrypt('bot@example.com'), passEnc: encrypt('pass-saved') };
    db.systemSettings.findUnique.mockReset().mockImplementation(async ({ where }: any) =>
      ({ storage: { key: 'storage', value: SAVED_STORAGE }, smtp: { key: 'smtp', value: SAVED_SMTP } })[where.key as string] ?? null);
    db.systemSettings.upsert.mockReset().mockResolvedValue({});
    s3.config = undefined;
    s3.send.mockReset().mockResolvedValue({});
    smtp.options = undefined;
    smtp.verify.mockReset().mockResolvedValue(true);
    smtp.sendMail.mockReset().mockResolvedValue({});
  });
  afterEach(() => vi.unstubAllEnvs());
  const stored = (key: string) => db.systemSettings.upsert.mock.calls.find(([args]: any) => args.where.key === key)?.[0].create.value;

  it('show the secrets masked, and say where the config comes from', async () => {
    expect(await service.getStorageConfigMasked()).toMatchObject({ s3AccessKey: 'AK••••••', s3SecretKey: 'se••••••', source: 'database' });
    expect(await service.getSmtpConfigMasked()).toMatchObject({ user: 'bot@example.com', pass: 'pa••••••', source: 'database' });

    db.systemSettings.findUnique.mockResolvedValue(null);
    vi.stubEnv('SMTP_HOST', 'smtp.env.example.com');
    vi.stubEnv('SMTP_USER', 'env@example.com');
    vi.stubEnv('SMTP_PASS', 'ab');
    expect(await service.getSmtpConfigMasked()).toMatchObject({ host: 'smtp.env.example.com', pass: '••••••', source: 'env' });
    vi.stubEnv('SMTP_HOST', '');
    expect((await service.getSmtpConfigMasked()).source).toBe('none');
  });

  it('keep a saved secret the form sent back masked, and encrypt one typed anew', async () => {
    await service.updateStorageConfig({
      type: 's3', s3Endpoint: 'https://s3.example.com', s3Bucket: 'media', s3AccessKey: 'AK••••••', s3SecretKey: 'new-secret',
    });
    expect(stored('storage')).toMatchObject({ s3AccessKeyEnc: SAVED_STORAGE.s3AccessKeyEnc });
    expect(stored('storage')).not.toHaveProperty('s3ForcePathStyle'); // every store addresses the bucket path-style
    expect(stored('storage').s3SecretKeyEnc).not.toBe(SAVED_STORAGE.s3SecretKeyEnc);
    expect(JSON.stringify(db.systemSettings.upsert.mock.calls)).not.toContain('new-secret');

    await service.updateSmtpConfig({ host: 'smtp.example.com', user: 'bot@example.com', pass: 'pa••••••' });
    expect(stored('smtp')).toMatchObject({ passEnc: SAVED_SMTP.passEnc, port: 587, secure: false });
    expect((await service.getStorageConfig()).s3AccessKey).toBe('AKSAVED');
  });

  it('take what the saved SMTP config leaves out from the environment', async () => {
    vi.stubEnv('SMTP_HOST', 'smtp.env.example.com');
    vi.stubEnv('SMTP_PASS', 'pass-env');
    SAVED_SMTP = { port: 2525, userEnc: SAVED_SMTP.userEnc };
    expect(await service.getSmtpConfig()).toMatchObject({ host: 'smtp.env.example.com', port: 2525, user: 'bot@example.com', pass: 'pass-env' });

    vi.stubEnv('SMTP_PASS', '');
    expect((await service.getSmtpConfigMasked()).pass).toBeUndefined();
  });

  it('keep the saved SMTP user and password when a save leaves them out', async () => {
    await service.updateSmtpConfig({ host: 'smtp.example.com', port: 2525 });
    expect(stored('smtp')).toEqual({
      host: 'smtp.example.com', port: 2525, from: undefined, secure: false, userEnc: SAVED_SMTP.userEnc, passEnc: SAVED_SMTP.passEnc,
    });
  });

  describe('the storage in effect', () => {
    // As the API's start reads it: once.
    const start = () => loadStorageSettings();
    afterEach(async () => {
      db.systemSettings.findUnique.mockResolvedValue(null);
      await start();
    });

    it('is the environment\'s until a start reads the saved one, which a restart then needs', async () => {
      vi.stubEnv('STORAGE_TYPE', 'local');
      expect(await service.getStorageConfigMasked()).toMatchObject({
        type: 's3', s3Bucket: 'media', source: 'database', // the form: the saved config
        inEffect: { source: 'env', problem: null, type: 'local' },
        restartNeeded: true,
      });
    });

    it('is the saved one after a start, keys left out; a key saved since waits for a restart', async () => {
      await start();
      const read = await service.getStorageConfigMasked();
      expect(read.inEffect).toEqual({
        source: 'database', problem: null, type: 's3', s3Endpoint: 'https://s3.example.com', s3Bucket: 'media', s3Region: 'eu-west-1',
      });
      expect(read.restartNeeded).toBe(false);
      expect(JSON.stringify(read)).not.toMatch(/AKSAVED|secret-saved/);

      // A new key saved since: in effect at the next start only.
      await service.updateStorageConfig({ type: 's3', s3Endpoint: 'https://s3.example.com', s3Bucket: 'media', s3AccessKey: 'AK••••••', s3SecretKey: 'rotated' });
      SAVED_STORAGE = stored('storage');
      expect((await service.getStorageConfigMasked()).restartNeeded).toBe(true);
    });

    it('needs no restart for a saved config that is what the environment has', async () => {
      vi.stubEnv('STORAGE_TYPE', 'local');
      SAVED_STORAGE = { type: 'local' };
      expect(await service.getStorageConfigMasked()).toMatchObject({ inEffect: { source: 'env', type: 'local' }, restartNeeded: false });
    });

    it('says why the saved config was not used at the start: the environment\'s storage is in effect', async () => {
      vi.stubEnv('STORAGE_TYPE', 'local');
      vi.stubEnv('ENCRYPTION_KEY', 'another-key'); // not the key the saved keys are under
      await start();
      expect(await service.getStorageConfigMasked()).toMatchObject({
        inEffect: { source: 'env', problem: 'the S3 keys cannot be decrypted with this ENCRYPTION_KEY', type: 'local' },
        restartNeeded: false, // a restart would not use it either
      });
    });

    it('a config that could not be used at the next start is not saved: the reason, and nothing stored', async () => {
      await expect(service.updateStorageConfig({ type: 's3', s3Endpoint: 'https://s3.example.com', s3AccessKey: 'AK', s3SecretKey: 'SK' })).rejects.toThrow(
        new BadRequestException('Storage config not saved: S3 storage needs a bucket'),
      );
      vi.stubEnv('ENCRYPTION_KEY', 'another-key'); // the saved keys, kept as the form sent them back masked, do not decrypt
      await expect(service.updateStorageConfig({ type: 's3', s3Bucket: 'media', s3AccessKey: 'AK••••••', s3SecretKey: 'se••••••' })).rejects.toThrow(
        'Storage config not saved: the S3 keys cannot be decrypted with this ENCRYPTION_KEY',
      );
      expect(db.systemSettings.upsert).not.toHaveBeenCalled();

      await service.updateStorageConfig({ type: 'local' });
      expect(stored('storage')).toEqual({ type: 'local', s3AccessKeyEnc: SAVED_STORAGE.s3AccessKeyEnc, s3SecretKeyEnc: SAVED_STORAGE.s3SecretKeyEnc });
    });
  });

  describe('the S3 test', () => {
    it("tests the form's endpoint and bucket, with the saved keys where the form left them masked", async () => {
      const result = await service.testStorageConnection({
        type: 's3', s3Endpoint: 'https://s3-new.example.com', s3Bucket: 'media-new', s3AccessKey: 'AK••••••', s3SecretKey: 'se••••••',
      });

      expect(result).toEqual({ success: true, message: 'Connected to https://s3-new.example.com, bucket "media-new" is accessible' });
      expect(s3.config).toEqual({
        endpoint: 'https://s3-new.example.com',
        region: 'eu-west-1',
        credentials: { accessKeyId: 'AKSAVED', secretAccessKey: 'secret-saved' },
        forcePathStyle: true,
      });
      expect(s3.send.mock.calls.map(([c]) => [c.name, c.input])).toEqual([['ListBuckets', {}], ['HeadBucket', { Bucket: 'media-new' }]]);
    });

    it('tests keys typed anew, keeps a saved field the form left out, and tests the saved config when no form is sent', async () => {
      await service.testStorageConnection({ type: 's3', s3Endpoint: undefined, s3AccessKey: 'AKNEW', s3SecretKey: 'secret-new' });
      expect(s3.config).toMatchObject({ endpoint: 'https://s3.example.com', credentials: { accessKeyId: 'AKNEW', secretAccessKey: 'secret-new' } });

      await service.testStorageConnection();
      expect(s3.config.credentials).toEqual({ accessKeyId: 'AKSAVED', secretAccessKey: 'secret-saved' });
    });

    it('local storage needs no test; an S3 config with a part missing fails without a call', async () => {
      expect(await service.testStorageConnection({ type: 'local' })).toEqual({ success: true, message: 'Local storage is always available' });
      db.systemSettings.findUnique.mockResolvedValue(null);
      expect(await service.testStorageConnection({ type: 's3', s3Endpoint: 'https://s3.example.com' })).toEqual({
        success: false, message: 'Missing required S3 configuration (endpoint, access key, secret key, bucket)',
      });
      expect(s3.send).not.toHaveBeenCalled();
    });

    it('a bucket that is not there: says so, or creates it when asked, and says why it could not', async () => {
      s3.send.mockImplementation(async (c: any) => {
        if (c.name === 'HeadBucket') throw new Error('NotFound');
        return {};
      });
      expect(await service.testStorageConnection()).toEqual({ success: false, bucketMissing: true, message: 'Bucket "media" not found or not accessible' });

      expect(await service.testStorageConnection(undefined, { createBucketIfMissing: true })).toEqual({
        success: true, bucketCreated: true, message: 'Bucket "media" created successfully at https://s3.example.com',
      });
      expect(s3.send).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'CreateBucket', input: { Bucket: 'media' } }));

      s3.send.mockImplementation(async (c: any) => {
        if (c.name !== 'ListBuckets') throw new Error('AccessDenied');
        return {};
      });
      expect(await service.testStorageConnection(undefined, { createBucketIfMissing: true })).toEqual({
        success: false, message: 'Failed to create bucket "media": AccessDenied',
      });
    });

    it('keys S3 refuses: the reason', async () => {
      s3.send.mockRejectedValue(new Error('InvalidAccessKeyId'));

      expect(await service.testStorageConnection()).toEqual({ success: false, message: 'Connection failed: InvalidAccessKeyId' });
    });
  });

  describe('the SMTP test', () => {
    it("tests the form's host and port, with the saved password where the form left it masked", async () => {
      expect(await service.testSmtpConnection({ host: 'smtp-new.example.com', port: 465, user: 'bot@example.com', pass: 'pa••••••' })).toEqual({
        success: true, message: 'SMTP connection to smtp-new.example.com:465 verified successfully',
      });
      expect(smtp.options).toEqual({
        host: 'smtp-new.example.com',
        port: 465,
        secure: false,
        auth: { user: 'bot@example.com', pass: 'pass-saved' },
      });
    });

    it('sends a test email when asked, from the from address', async () => {
      expect(await service.testSmtpConnection(undefined, { sendTestTo: 'owner@example.com' })).toEqual({
        success: true, message: 'SMTP connected and test email sent to owner@example.com',
      });
      expect(smtp.sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: 'bot@example.com', to: 'owner@example.com', subject: '✅ MultiWA SMTP Test' }));
    });

    it('sends from the user when no from address is saved', async () => {
      vi.stubEnv('SMTP_FROM', '');
      vi.stubEnv('SMTP_USER', '');
      SAVED_SMTP = { ...SAVED_SMTP, from: undefined };
      await service.testSmtpConnection(undefined, { sendTestTo: 'owner@example.com' });
      expect(smtp.sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: 'bot@example.com' }));
    });

    it('a config with no password fails without a call; a server that refuses: the reason', async () => {
      db.systemSettings.findUnique.mockResolvedValue(null);
      expect(await service.testSmtpConnection({ host: 'smtp.example.com', user: 'bot@example.com' })).toEqual({
        success: false, message: 'Missing required SMTP configuration (host, user, password)',
      });
      expect(smtp.verify).not.toHaveBeenCalled();

      smtp.verify.mockRejectedValue(new Error('Invalid login'));
      expect(await service.testSmtpConnection({ host: 'smtp.example.com', user: 'bot@example.com', pass: 'typed' })).toEqual({
        success: false, message: 'SMTP connection failed: Invalid login',
      });
    });
  });
});
