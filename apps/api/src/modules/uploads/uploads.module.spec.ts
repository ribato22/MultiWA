import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The adapters are stubbed so building the provider never touches the disk or S3.
const adapters = vi.hoisted(() => ({ local: vi.fn(), s3: vi.fn() }));
vi.mock('./local-storage.adapter', () => ({ LocalStorageAdapter: adapters.local }));
vi.mock('./s3-storage.adapter', () => ({ S3StorageAdapter: adapters.s3 }));
const settings = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock('@multiwa/database', () => ({ prisma: { systemSettings: { findUnique: settings.findUnique } } }));

import { encrypt, loadStorageSettings } from '@multiwa/engine-runtime';
import { UploadsModule } from './uploads.module';
import { STORAGE_ADAPTER } from './storage.interface';

type Factory = () => unknown;

const storageFactory = (): Factory => {
  const providers = Reflect.getMetadata('providers', UploadsModule) as Array<{
    provide?: unknown;
    useFactory?: Factory;
  }>;
  return providers.find((p) => p.provide === STORAGE_ADAPTER)!.useFactory!;
};

const KEYS = ['STORAGE_TYPE', 'STORAGE_PATH', 'S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_BUCKET', 'S3_REGION', 'S3_PUBLIC_URL'];
/**
 * The environment as these variables set it: one left out is unset, and one set to '' is empty, as a compose `${VAR}`
 * that expands to nothing passes it.
 */
const envWith = (vars: Record<string, string>) => {
  for (const key of KEYS) vi.stubEnv(key, vars[key]);
};
/** Puts these settings saved in Settings → Storage in effect (or none), as the API's start does. */
const saved = async (value: object | null) => {
  settings.findUnique.mockResolvedValue(value && { key: 'storage', value });
  await loadStorageSettings();
};

describe('storage adapter provider', () => {
  beforeEach(() => {
    adapters.local.mockClear();
    adapters.s3.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('keeps an explicit STORAGE_PATH', () => {
    envWith({ STORAGE_TYPE: 'local', STORAGE_PATH: '/data/uploads' });
    storageFactory()();
    expect(adapters.local).toHaveBeenCalledWith('/data/uploads', expect.any(String));
  });

  it('uses ./media when STORAGE_PATH is missing', () => {
    envWith({});
    storageFactory()();
    expect(adapters.local).toHaveBeenCalledWith('./media', expect.any(String));
  });

  // resolve('') is the process working directory: an empty path would write uploads into,
  // and serve the media route out of, the application directory.
  it('uses ./media, never an empty path, when STORAGE_PATH is set but empty', () => {
    envWith({ STORAGE_TYPE: 'local', STORAGE_PATH: '' });
    storageFactory()();
    expect(adapters.local).toHaveBeenCalledTimes(1);
    expect(adapters.local.mock.calls[0][0]).toBe('./media');
  });

  it('still falls back to local storage when STORAGE_TYPE is empty', () => {
    envWith({ STORAGE_TYPE: '' });
    storageFactory()();
    expect(adapters.local).toHaveBeenCalledTimes(1);
    expect(adapters.s3).not.toHaveBeenCalled();
  });

  const S3 = { STORAGE_TYPE: 's3', S3_ENDPOINT: 'https://s3.example.net', S3_ACCESS_KEY: 'key', S3_SECRET_KEY: 'secret' };

  it('still builds the S3 adapter when asked to', () => {
    envWith(S3);
    storageFactory()();
    expect(adapters.s3).toHaveBeenCalledTimes(1);
    expect(adapters.s3).toHaveBeenCalledWith({
      endpoint: 'https://s3.example.net', region: 'us-east-1', accessKeyId: 'key', secretAccessKey: 'secret', bucket: 'multiwa-media', publicUrl: undefined,
    });
    expect(adapters.local).not.toHaveBeenCalled();
  });

  // MultiWA bundles no object store: S3 without its address or keys stops the start, instead of uploading to
  // http://localhost:9000 with the well-known minio/minio123.
  it.each(['S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'])('refuses S3 storage without %s, missing or empty', (key) => {
    const { [key]: _dropped, ...missing } = S3 as Record<string, string>;
    envWith(missing);
    expect(() => storageFactory()()).toThrow(`STORAGE_TYPE=s3 needs ${key}`);
    envWith({ ...S3, [key]: '' });
    expect(() => storageFactory()()).toThrow(`STORAGE_TYPE=s3 needs ${key}`);
    expect(adapters.s3).not.toHaveBeenCalled();
  });

  describe('with storage saved in Settings → Storage', () => {
    afterEach(() => saved(null));

    it('uploads to the saved bucket, with the saved keys, whatever the environment says', async () => {
      vi.stubEnv('ENCRYPTION_KEY', 'a-test-key');
      envWith({ STORAGE_TYPE: 'local', STORAGE_PATH: '/data/media', S3_PUBLIC_URL: 'https://cdn.example.com' });
      await saved({
        type: 's3', s3Endpoint: 'https://s3.example.com', s3Bucket: 'uploads', s3Region: 'eu-west-1',
        s3AccessKeyEnc: encrypt('AKSAVED'), s3SecretKeyEnc: encrypt('secret-saved'),
      });

      storageFactory()();

      expect(adapters.s3).toHaveBeenCalledWith({
        endpoint: 'https://s3.example.com', region: 'eu-west-1', accessKeyId: 'AKSAVED', secretAccessKey: 'secret-saved', bucket: 'uploads',
        publicUrl: 'https://cdn.example.com', // the environment's: the tab does not set it
      });
      expect(adapters.local).not.toHaveBeenCalled();
    });

    it('keeps files on the server when local storage is saved over the environment\'s S3', async () => {
      envWith({ ...S3, STORAGE_PATH: '/data/media' });
      await saved({ type: 'local' });

      storageFactory()();

      expect(adapters.local).toHaveBeenCalledWith('/data/media', expect.any(String));
      expect(adapters.s3).not.toHaveBeenCalled();
    });
  });
});
