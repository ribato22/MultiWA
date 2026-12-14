// MultiWA Gateway - where a customer's media is kept (shared engine runtime)
// packages/engine-runtime/src/inbound-media-store.ts
//
// Inbound media goes to the storage the server keeps uploads in (local or s3: Settings → Storage, else STORAGE_TYPE),
// under inbound/<profileId>/<uuid>.<ext>, and is read through the API only, with a login (GET /messages/media/...).
//
// That storage is public for uploads: the API serves their folders to anyone holding a link, and puts S3 objects
// public-read, because WhatsApp fetches the media of a send by URL. A customer's media is personal data, so it keeps out
// of both: the public route serves none of inbound/, an S3 object of it carries no ACL, and a bucket that serves it to
// anyone all the same (a bucket policy, as MinIO uses for public uploads) is not used: checkPrivate() fetches a probe
// without credentials first. Call recordings, personal data too, have a store of their own (recording-store.ts).

import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'fs/promises';
import { dirname, join, resolve, sep } from 'path';
import type { Readable } from 'stream';
import { Logger } from '@nestjs/common';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { trimSlashes } from './outbound-media';
import { storageEnv } from './storage-settings';

export interface StoredInboundMedia {
  stream: Readable;
  size: number;
}

export interface InboundMediaStore {
  put(key: string, bytes: Buffer, mimetype: string): Promise<void>;
  /** The bytes under the key, or null when there are none. */
  open(key: string): Promise<StoredInboundMedia | null>;
  /** Deletes these keys; one that is not there is no error. */
  remove(keys: string[]): Promise<void>;
  /** The profiles that have media here: each <profileId> of inbound/<profileId>/. */
  profiles(): Promise<string[]>;
  removeProfile(profileId: string): Promise<void>;
  /** Why the store must not be used (it gives the media to anyone), or null when only the API reads it. */
  checkPrivate(): Promise<string | null>;
}

const ROOT = 'inbound/';
const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Files in a directory of the server's: the API's route for public uploads serves none of inbound/. */
export class LocalInboundMediaStore implements InboundMediaStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error('The key is outside the store');
    return path;
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    // Whole or not at all: a reader never finds half a file.
    const part = `${path}.${randomBytes(4).toString('hex')}.part`;
    await writeFile(part, bytes);
    await rename(part, path);
  }

  async open(key: string): Promise<StoredInboundMedia | null> {
    const path = this.path(key);
    try {
      const { size } = await stat(path);
      return { stream: createReadStream(path), size };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async remove(keys: string[]): Promise<void> {
    await Promise.all(keys.map((key) => rm(this.path(key), { force: true })));
  }

  async profiles(): Promise<string[]> {
    try {
      const entries = await readdir(join(this.root, ROOT), { withFileTypes: true });
      return entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  }

  async removeProfile(profileId: string): Promise<void> {
    await rm(this.path(`${ROOT}${profileId}`), { recursive: true, force: true });
  }

  async checkPrivate(): Promise<string | null> {
    return null;
  }
}

/** Statuses a bucket answers an anonymous read it refuses with. */
const REFUSED = new Set([400, 401, 403, 404]);
const PROBE_FETCH_MS = 5_000;

/** Objects in an S3-compatible bucket, with no ACL: private unless the bucket's policy says otherwise. */
export class S3InboundMediaStore implements InboundMediaStore {
  constructor(
    private readonly client: Pick<S3Client, 'send'>,
    private readonly bucket: string,
    /** Every address the bucket may be read at: the endpoint, and S3_PUBLIC_URL when it is set. */
    private readonly bases: string[],
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async put(key: string, bytes: Buffer, mimetype: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: mimetype }));
  }

  async open(key: string): Promise<StoredInboundMedia | null> {
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return { stream: out.Body as Readable, size: Number(out.ContentLength ?? 0) };
    } catch (e) {
      const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }

  async remove(keys: string[]): Promise<void> {
    for (const key of keys) await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Every page of a listing under the prefix. */
  private async *list(prefix: string, delimiter?: string) {
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, Delimiter: delimiter, ContinuationToken: token }),
      );
      yield page;
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async profiles(): Promise<string[]> {
    const found: string[] = [];
    for await (const page of this.list(ROOT, '/')) {
      for (const p of page.CommonPrefixes ?? []) if (p.Prefix) found.push(p.Prefix.slice(ROOT.length, -1));
    }
    return found;
  }

  async removeProfile(profileId: string): Promise<void> {
    for await (const page of this.list(`${ROOT}${profileId}/`)) {
      await this.remove((page.Contents ?? []).flatMap((o) => (o.Key ? [o.Key] : [])));
    }
  }

  // A probe of bytes of its own, fetched WITHOUT credentials at every address the bucket may be read at: a reply
  // carrying those bytes means anyone can read the media. A refusal is what a private bucket answers, and a 2xx with
  // other bytes (a login page in front) is not the object. Anything else proves nothing, so the check fails.
  async checkPrivate(): Promise<string | null> {
    const key = `${ROOT}.probe-${randomBytes(8).toString('hex')}`;
    const probe = randomBytes(16).toString('hex');
    try {
      await this.put(key, Buffer.from(probe), 'text/plain');
    } catch (e) {
      return `the probe could not be stored: ${reasonOf(e)}`;
    }
    try {
      let unchecked: string | null = null;
      for (const base of this.bases) {
        const url = `${base}/${this.bucket}/${key}`;
        const answer = await this.fetchFn(url, { redirect: 'follow', signal: AbortSignal.timeout(PROBE_FETCH_MS) })
          .then(async (res) => ({ status: res.status, body: await res.text() }))
          .catch((e: unknown) => ({ error: reasonOf(e) }));
        if ('error' in answer) {
          unchecked ??= `${url}: ${answer.error}`;
          continue;
        }
        const success = answer.status >= 200 && answer.status < 300;
        if (success && answer.body === probe) return `${url} is readable without credentials`;
        if (!success && !REFUSED.has(answer.status)) unchecked ??= `${url} answered ${answer.status}`;
      }
      return unchecked;
    } finally {
      await this.remove([key]).catch(() => undefined);
    }
  }
}

/** The store the settings name (STORAGE_TYPE, STORAGE_PATH, S3_*), or why there is none. */
export function inboundMediaStoreFrom(env: NodeJS.ProcessEnv): InboundMediaStore | string {
  if ((env.STORAGE_TYPE || 'local') !== 's3') return new LocalInboundMediaStore(env.STORAGE_PATH || './media');
  const missing = ['S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'].filter((key) => !env[key]);
  if (missing.length) return `STORAGE_TYPE=s3 needs ${missing.join(', ')}`;
  const endpoint = trimSlashes(env.S3_ENDPOINT!);
  const client = new S3Client({
    endpoint,
    region: env.S3_REGION || 'us-east-1',
    credentials: { accessKeyId: env.S3_ACCESS_KEY!, secretAccessKey: env.S3_SECRET_KEY! },
    forcePathStyle: true, // MinIO
  });
  const bases = [...new Set([endpoint, env.S3_PUBLIC_URL && trimSlashes(env.S3_PUBLIC_URL)].filter((b): b is string => !!b))];
  return new S3InboundMediaStore(client, env.S3_BUCKET || 'multiwa-media', bases);
}

const logger = new Logger('InboundMedia');
const RECHECK_MS = 10 * 60_000;
let current: { at: number; store: Promise<InboundMediaStore | null> } | undefined;

/**
 * The store for inbound media once it proved private, or null: then media stays in the database, as before, up to 5 MB.
 * Checked once a process, and again 10 minutes after a check that failed.
 * ponytail: a bucket made public after the check is not seen until a restart; re-check nightly if that matters.
 */
export function inboundMediaStore(env: NodeJS.ProcessEnv = storageEnv(), now = Date.now()): Promise<InboundMediaStore | null> {
  if (current && (now - current.at < RECHECK_MS)) return current.store;
  const store = (async () => {
    const found = inboundMediaStoreFrom(env);
    const problem = typeof found === 'string' ? found : await found.checkPrivate().catch((e: unknown) => `the check failed: ${reasonOf(e)}`);
    if (problem === null) {
      current = { at: Infinity, store: Promise.resolve(found as InboundMediaStore) };
      return found as InboundMediaStore;
    }
    logger.error(`Inbound media stays in the database, up to 5 MB each: ${problem}`);
    return null;
  })();
  current = { at: now, store };
  return store;
}

/** Forgets the store, for a test. */
export function resetInboundMediaStore(): void {
  current = undefined;
}

/** Deletes the stored media of deleted messages. A failure is logged, not thrown: the messages are gone either way. */
export async function removeInboundMedia(keys: Array<string | null | undefined>): Promise<void> {
  const mine = keys.filter((k): k is string => typeof k === 'string' && k.startsWith(ROOT));
  if (!mine.length) return;
  const store = await inboundMediaStore();
  if (!store) return;
  await store.remove(mine).catch((e: unknown) => logger.warn(`Could not delete ${mine.length} stored media: ${reasonOf(e)}`));
}
