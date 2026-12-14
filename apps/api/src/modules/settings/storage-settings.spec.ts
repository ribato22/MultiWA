// Settings → Storage, applied (engine-runtime storage-settings.ts): a process reads the saved storage once, at its
// start, and the stores use it over the environment's. Saved settings that cannot be used leave the environment's in
// effect, and say why, in the log and to the tab, never with a secret. Prisma is mocked: the row is what a test saves.
// The specs of the uploads provider, the inbound media store and the outbound media show the other stores using it.
import 'reflect-metadata';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';

const settings = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock('@multiwa/database', () => ({ prisma: { systemSettings: { findUnique: settings.findUnique } } }));

import { encrypt, loadStorageSettings, storageEnv, storageInEffect } from '@multiwa/engine-runtime';
import { CallRecordingsModule } from '../calls/recordings/call-recordings.module';
import { RECORDING_STORE, type RecordingStore } from '../calls/recordings/recording-store';

/** Settings → Storage as saved: S3, the keys encrypted under the ENCRYPTION_KEY of the moment. */
const savedS3 = () => ({
  type: 's3', s3Endpoint: 'https://s3.example.com', s3Bucket: 'media', s3Region: 'eu-west-1',
  s3AccessKeyEnc: encrypt('AKSAVED'), s3SecretKeyEnc: encrypt('secret-saved'),
});
/** The start of a process, with this row saved, or none. */
const start = (value: unknown) => {
  settings.findUnique.mockResolvedValue(value === null ? null : { key: 'storage', value });
  return loadStorageSettings();
};
const STORAGE_VARS = ['STORAGE_TYPE', 'STORAGE_PATH', 'S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_PUBLIC_URL'];

describe('the storage in effect', () => {
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_KEY', 'a-test-key');
    for (const name of STORAGE_VARS) vi.stubEnv(name, undefined);
    settings.findUnique.mockReset();
    errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await start(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("is the environment's when nothing is saved", async () => {
    vi.stubEnv('STORAGE_TYPE', 's3');
    expect(await start(null)).toEqual({ source: 'env', problem: null, vars: {} });
    expect(storageEnv()).toBe(process.env);
  });

  it("is the saved one, read once, over the environment's; what the tab does not set stays the environment's", async () => {
    vi.stubEnv('STORAGE_TYPE', 'local');
    vi.stubEnv('STORAGE_PATH', '/data/media');
    vi.stubEnv('S3_PUBLIC_URL', 'https://cdn.example.com');
    await start(savedS3());

    expect(settings.findUnique).toHaveBeenCalledWith({ where: { key: 'storage' } });
    expect(storageInEffect()).toMatchObject({ source: 'database', problem: null });
    expect(storageEnv()).toMatchObject({
      STORAGE_TYPE: 's3', S3_ENDPOINT: 'https://s3.example.com', S3_BUCKET: 'media', S3_REGION: 'eu-west-1',
      S3_ACCESS_KEY: 'AKSAVED', S3_SECRET_KEY: 'secret-saved',
      STORAGE_PATH: '/data/media', S3_PUBLIC_URL: 'https://cdn.example.com',
    });
    expect(process.env.STORAGE_TYPE).toBe('local'); // the process's own environment is left as it is
    storageEnv();
    expect(settings.findUnique).toHaveBeenCalledTimes(1); // a store never reads it again
    expect(errors).not.toHaveBeenCalled();
  });

  it('takes a field the saved settings leave out from the environment', async () => {
    vi.stubEnv('S3_ENDPOINT', 'https://s3.env.example.com');
    vi.stubEnv('S3_ACCESS_KEY', 'AKENV');
    vi.stubEnv('S3_SECRET_KEY', 'secret-env');
    await start({ type: 's3', s3Bucket: 'media' });
    expect(storageInEffect().vars).toEqual({
      STORAGE_TYPE: 's3', S3_ENDPOINT: 'https://s3.env.example.com', S3_BUCKET: 'media', S3_REGION: 'us-east-1',
      S3_ACCESS_KEY: 'AKENV', S3_SECRET_KEY: 'secret-env',
    });
  });

  it("saved local storage sets the type alone: the environment's S3 stays, for recordings that name it", async () => {
    vi.stubEnv('STORAGE_TYPE', 's3');
    vi.stubEnv('S3_ENDPOINT', 'https://s3.env.example.com');
    // Its S3 fields are not used, so a key that does not decrypt is no reason to leave it unused.
    await start({ type: 'local', s3Endpoint: 'https://s3.example.com', s3AccessKeyEnc: 'not-encrypted' });
    expect(storageInEffect()).toEqual({ source: 'database', problem: null, vars: { STORAGE_TYPE: 'local' } });
    expect(storageEnv()).toMatchObject({ STORAGE_TYPE: 'local', S3_ENDPOINT: 'https://s3.env.example.com' });
    expect(errors).not.toHaveBeenCalled(); // nor decrypted: a worker without the API's ENCRYPTION_KEY logs no failure
  });

  it.each([
    ['keys sealed under another ENCRYPTION_KEY', () => {
      const row = savedS3();
      vi.stubEnv('ENCRYPTION_KEY', 'another-key');
      return row;
    }, 'the S3 keys cannot be decrypted with this ENCRYPTION_KEY'],
    ['no bucket', () => ({ ...savedS3(), s3Bucket: '' }), 'S3 storage needs a bucket'],
    ['no endpoint nor keys, there or in the environment', () => ({ type: 's3', s3Bucket: 'media' }), 'S3 storage needs an endpoint, an access key, a secret key'],
    ['a type of no store', () => ({ type: 'gcs' }), 'the type must be local or s3'],
  ])("saved settings with %s leave the environment's in effect, and say why with no secret", async (_case, row, problem) => {
    vi.stubEnv('STORAGE_TYPE', 'local');
    expect(await start(row())).toEqual({ source: 'env', problem, vars: {} });
    expect(storageEnv()).toBe(process.env);
    expect(errors).toHaveBeenCalledWith(`The storage saved in Settings is not used, the environment's is: ${problem}`);
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/AKSAVED|secret-saved/);
  });

  it('stops the start when the database does not answer', async () => {
    settings.findUnique.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(loadStorageSettings()).rejects.toThrow('connect ECONNREFUSED');
  });

  describe('call recordings', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'recordings-'));
      vi.stubEnv('CALL_RECORDINGS_STORAGE', undefined);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const recordingStore = () => {
      const providers = Reflect.getMetadata('providers', CallRecordingsModule) as Array<{ provide?: unknown; useFactory?: () => RecordingStore }>;
      return providers.find((p) => p.provide === RECORDING_STORE)!.useFactory!();
    };

    it('go to the saved storage, unless CALL_RECORDINGS_STORAGE names their own', async () => {
      vi.stubEnv('STORAGE_TYPE', 'local');
      await start(savedS3());
      expect(recordingStore()).toMatchObject({ type: 's3', location: 's3:media/call-recordings/', problem: null });

      vi.stubEnv('CALL_RECORDINGS_STORAGE', 'local');
      vi.stubEnv('CALL_RECORDINGS_PATH', dir);
      expect(recordingStore()).toMatchObject({ type: 'local', location: `local:${resolve(dir)}`, problem: null });
    });
  });
});
