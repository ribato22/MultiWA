// MultiWA Gateway - the media storage in effect (shared engine runtime)
// packages/engine-runtime/src/storage-settings.ts
//
// The server's owner can save the media storage in Settings → Storage: the `storage` row of system_settings, its keys
// encrypted (secret-box). A process reads it once, at its start (loadStorageSettings), so a change saved later applies
// at the next restart of the api and the worker, and moves no file. What the saved settings set (STORAGE_TYPE, and
// S3_* for S3) goes over the environment, so every store reads the variables it always read (storageEnv): uploads,
// customers' media, call recordings, and the links of this server's own uploads. Saved settings that cannot be used (a
// key that does not decrypt, a required field missing) leave the environment's storage in effect, and say why.

import { Logger } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { decrypt } from './secret-box';

/** The media storage as Settings → Storage shows it. */
export interface StorageConfig {
  type: 'local' | 's3';
  s3Endpoint?: string;
  s3Bucket?: string;
  s3Region?: string;
  s3AccessKey?: string;
  s3SecretKey?: string;
}

/** What Settings → Storage saves: the keys encrypted. */
interface SavedStorage {
  type?: string;
  s3Endpoint?: string;
  s3Bucket?: string;
  s3Region?: string;
  s3AccessKeyEnc?: string;
  s3SecretKeyEnc?: string;
}

/**
 * The saved settings (the `storage` row's value) over the environment's, field by field, the keys decrypted ('' for one
 * that does not decrypt); the environment's when none are saved.
 */
export function storageConfig(saved: unknown, env: NodeJS.ProcessEnv = process.env): StorageConfig {
  const fromEnv: StorageConfig = {
    // What uploads use: S3_ENDPOINT may be set for call recordings alone (CALL_RECORDINGS_STORAGE=s3).
    type: env.STORAGE_TYPE === 's3' ? 's3' : 'local',
    s3Endpoint: env.S3_ENDPOINT,
    s3Bucket: env.S3_BUCKET,
    s3Region: env.S3_REGION || 'us-east-1',
    s3AccessKey: env.S3_ACCESS_KEY,
    s3SecretKey: env.S3_SECRET_KEY,
  };
  if (!saved) return fromEnv;
  const row = saved as SavedStorage;
  // A saved key, decrypted, or the environment's.
  const keyOr = (encrypted: string | undefined, fallback: string | undefined) => (encrypted ? decrypt(encrypted) : fallback);
  return {
    type: (row.type as StorageConfig['type']) || fromEnv.type,
    s3Endpoint: row.s3Endpoint || fromEnv.s3Endpoint,
    s3Bucket: row.s3Bucket || fromEnv.s3Bucket,
    s3Region: row.s3Region || fromEnv.s3Region,
    s3AccessKey: keyOr(row.s3AccessKeyEnc, fromEnv.s3AccessKey),
    s3SecretKey: keyOr(row.s3SecretKeyEnc, fromEnv.s3SecretKey),
  };
}

export interface StorageInEffect {
  /** Where the storage in effect comes from: the saved settings, or the environment. */
  source: 'database' | 'env';
  /** Why the saved settings are not in effect, when they cannot be used. It names settings, never their values. */
  problem: string | null;
  /** What the saved settings set over the environment: STORAGE_TYPE, and S3_* for S3. None for the environment's. */
  vars: Record<string, string>;
}

const FROM_ENV: StorageInEffect = { source: 'env', problem: null, vars: {} };
const SAVED_LOCAL: StorageInEffect = { source: 'database', problem: null, vars: { STORAGE_TYPE: 'local' } };

/** Why these saved settings cannot be used, or null. */
function problemOf(row: SavedStorage, config: StorageConfig): string | null {
  if (config.type !== 'local' && config.type !== 's3') return 'the type must be local or s3';
  if (config.type === 'local') return null;
  if ((row.s3AccessKeyEnc && !config.s3AccessKey) || (row.s3SecretKeyEnc && !config.s3SecretKey)) {
    return 'the S3 keys cannot be decrypted with this ENCRYPTION_KEY';
  }
  const required: Array<[string, string | undefined]> = [
    ['an endpoint', config.s3Endpoint], ['a bucket', config.s3Bucket], ['an access key', config.s3AccessKey], ['a secret key', config.s3SecretKey],
  ];
  const missing = required.filter(([, value]) => !value).map(([name]) => name);
  return missing.length ? `S3 storage needs ${missing.join(', ')}` : null;
}

/**
 * The storage these saved settings (the `storage` row's value, or null) put in effect: theirs, or the environment's
 * when they cannot be used.
 */
export function resolveStorage(saved: unknown, env: NodeJS.ProcessEnv = process.env): StorageInEffect {
  if (!saved) return FROM_ENV;
  // Local storage reads no key: none is decrypted, so a worker without the API's ENCRYPTION_KEY logs no failure.
  if ((saved as SavedStorage).type === 'local') return SAVED_LOCAL;
  const config = storageConfig(saved, env);
  const problem = problemOf(saved as SavedStorage, config);
  if (problem) return { ...FROM_ENV, problem };
  if (config.type === 'local') return SAVED_LOCAL;
  const vars: Record<string, string> = {
    STORAGE_TYPE: 's3', S3_ENDPOINT: config.s3Endpoint, S3_BUCKET: config.s3Bucket, S3_REGION: config.s3Region,
    S3_ACCESS_KEY: config.s3AccessKey, S3_SECRET_KEY: config.s3SecretKey,
  };
  return { source: 'database', problem: null, vars };
}

const logger = new Logger('StorageSettings');
let inEffect: StorageInEffect = FROM_ENV;

/**
 * Reads the saved settings, at the start of a process and before any store is made: the api's, and the worker's when
 * it hosts the engines. A database that does not answer stops the start: a process on the environment's storage while
 * the other one uses the saved one would keep files where the other does not read them.
 */
export async function loadStorageSettings(): Promise<StorageInEffect> {
  const row = await prisma.systemSettings.findUnique({ where: { key: 'storage' } });
  inEffect = resolveStorage(row?.value ?? null);
  if (inEffect.problem) logger.error(`The storage saved in Settings is not used, the environment's is: ${inEffect.problem}`);
  else if (inEffect.source === 'database') logger.log(`Media storage: ${inEffect.vars.STORAGE_TYPE}, as saved in Settings`);
  return inEffect;
}

/** The storage in effect in this process: what loadStorageSettings found, or the environment's before it ran. */
export function storageInEffect(): StorageInEffect {
  return inEffect;
}

/** The environment the stores read (STORAGE_*, S3_*, CALL_RECORDINGS_*), with the saved settings in effect over it. */
export function storageEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return inEffect.source === 'database' ? { ...env, ...inEffect.vars } : env;
}
