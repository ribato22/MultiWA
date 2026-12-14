// The store a customer's media is kept in (engine-runtime inbound-media-store.ts): files of a directory, or objects
// of an S3 bucket that proved it serves nothing without credentials.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { Readable } from 'stream';
import { Logger } from '@nestjs/common';

const settings = vi.hoisted(() => ({ findUnique: vi.fn().mockResolvedValue(null) }));
vi.mock('@multiwa/database', () => ({ prisma: { systemSettings: { findUnique: settings.findUnique } } }));

import {
  LocalInboundMediaStore,
  S3InboundMediaStore,
  inboundMediaStore,
  inboundMediaStoreFrom,
  loadStorageSettings,
  removeInboundMedia,
  resetInboundMediaStore,
} from '@multiwa/engine-runtime';

const text = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
};

describe('LocalInboundMediaStore', () => {
  let dir: string;
  let store: LocalInboundMediaStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'inbound-'));
    store = new LocalInboundMediaStore(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps the bytes under the key, whole: no part file is left', async () => {
    await store.put('inbound/p1/a.jpg', Buffer.from('hello'));
    const found = await store.open('inbound/p1/a.jpg');
    expect(found!.size).toBe(5);
    expect(await text(found!.stream)).toBe('hello');
    expect(readdirSync(join(dir, 'inbound/p1'))).toEqual(['a.jpg']);
  });

  it('finds nothing under a key it does not have, and deletes one as easily', async () => {
    expect(await store.open('inbound/p1/none.jpg')).toBeNull();
    await expect(store.remove(['inbound/p1/none.jpg'])).resolves.toBeUndefined();
  });

  it('refuses a key that leads out of its directory', async () => {
    await expect(store.put('../x', Buffer.from('x'))).rejects.toThrow('The key is outside the store');
    await expect(store.open('inbound/../../x')).rejects.toThrow('The key is outside the store');
    // A directory beside it whose name starts with its own.
    await expect(store.put(`../${basename(dir)}-beside/x`, Buffer.from('x'))).rejects.toThrow('The key is outside the store');
  });

  it('lists the profiles it has media of, deletes one profile, and one media', async () => {
    expect(await store.profiles()).toEqual([]);
    await store.put('inbound/p1/a.jpg', Buffer.from('a'));
    await store.put('inbound/p1/b.jpg', Buffer.from('b'));
    await store.put('inbound/p2/c.jpg', Buffer.from('c'));
    expect((await store.profiles()).sort()).toEqual(['p1', 'p2']);

    await store.remove(['inbound/p1/a.jpg']);
    expect(existsSync(join(dir, 'inbound/p1/a.jpg'))).toBe(false);
    await store.removeProfile('p2');
    expect(await store.profiles()).toEqual(['p1']);
  });

  it('a read that fails for another reason than a missing file is an error', async () => {
    await store.put('inbound/p1/dir.jpg/x', Buffer.from('x')); // dir.jpg is a directory
    await expect(store.open('inbound/p1/dir.jpg/x/y')).rejects.toThrow();
  });

  it('is private: the public route serves none of inbound/', async () => {
    expect(await store.checkPrivate()).toBeNull();
  });
});

describe('S3InboundMediaStore', () => {
  const sent: any[] = [];
  let answer: (cmd: any) => any;
  const client = { send: vi.fn(async (cmd: any) => { sent.push(cmd); return answer(cmd); }) };
  const store = (fetchFn?: any) => new S3InboundMediaStore(client as any, 'bucket', ['http://s3.example.com', 'https://cdn.example.com'], fetchFn);
  const named = (name: string) => sent.filter((c) => c.constructor.name === name).map((c) => c.input);

  beforeEach(() => {
    sent.length = 0;
    answer = () => ({});
  });

  it('puts an object with its type and no ACL', async () => {
    await store().put('inbound/p1/a.jpg', Buffer.from('a'), 'image/jpeg');
    expect(named('PutObjectCommand')).toEqual([{ Bucket: 'bucket', Key: 'inbound/p1/a.jpg', Body: Buffer.from('a'), ContentType: 'image/jpeg' }]);
  });

  it('reads an object as a stream with its size; one not there is null; another error is thrown', async () => {
    const body = Readable.from(['hi']);
    answer = () => ({ Body: body, ContentLength: 2 });
    expect(await store().open('inbound/p1/a.jpg')).toEqual({ stream: body, size: 2 });

    answer = () => ({ Body: body });
    expect((await store().open('inbound/p1/a.jpg'))!.size).toBe(0);

    answer = () => { throw Object.assign(new Error('gone'), { name: 'NoSuchKey' }); };
    expect(await store().open('inbound/p1/a.jpg')).toBeNull();
    answer = () => { throw Object.assign(new Error('gone'), { $metadata: { httpStatusCode: 404 } }); };
    expect(await store().open('inbound/p1/a.jpg')).toBeNull();
    answer = () => { throw new Error('denied'); };
    await expect(store().open('inbound/p1/a.jpg')).rejects.toThrow('denied');
  });

  it('lists the profiles page by page, and deletes every object of one', async () => {
    const pages: any[] = [
      { CommonPrefixes: [{ Prefix: 'inbound/p1/' }, {}], IsTruncated: true, NextContinuationToken: 't2' },
      { CommonPrefixes: [{ Prefix: 'inbound/p2/' }], IsTruncated: false },
    ];
    answer = (cmd) => (cmd.constructor.name === 'ListObjectsV2Command' ? pages.shift() : {});
    expect(await store().profiles()).toEqual(['p1', 'p2']);
    expect(named('ListObjectsV2Command')).toEqual([
      { Bucket: 'bucket', Prefix: 'inbound/', Delimiter: '/', ContinuationToken: undefined },
      { Bucket: 'bucket', Prefix: 'inbound/', Delimiter: '/', ContinuationToken: 't2' },
    ]);

    sent.length = 0;
    answer = (cmd) => (cmd.constructor.name === 'ListObjectsV2Command' ? { Contents: [{ Key: 'inbound/p1/a.jpg' }, {}, { Key: 'inbound/p1/b.jpg' }] } : {});
    await store().removeProfile('p1');
    expect(named('ListObjectsV2Command')[0]).toMatchObject({ Prefix: 'inbound/p1/' });
    expect(named('DeleteObjectCommand')).toEqual([{ Bucket: 'bucket', Key: 'inbound/p1/a.jpg' }, { Bucket: 'bucket', Key: 'inbound/p1/b.jpg' }]);

    sent.length = 0;
    answer = () => ({});
    expect(await store().profiles()).toEqual([]);
    await store().removeProfile('p9');
    expect(named('DeleteObjectCommand')).toEqual([]);
  });

  describe('checkPrivate', () => {
    // The bytes of the probe last put.
    const probe = () => named('PutObjectCommand').slice(-1)[0].Body.toString();
    const fetchOf = (reply: (url: string) => { status: number; body?: string } | Error) =>
      vi.fn(async (url: string, _init?: RequestInit) => {
        const r = reply(url);
        if (r instanceof Error) throw r;
        return { status: r.status, text: async () => r.body ?? '' };
      });

    it('fails when an address serves the probe without credentials, and deletes the probe', async () => {
      const fetchFn = fetchOf((url) => (url.startsWith('https://cdn') ? { status: 200, body: probe() } : { status: 403 }));
      expect(await store(fetchFn).checkPrivate()).toMatch(/^https:\/\/cdn\.example\.com\/bucket\/inbound\/\.probe-[0-9a-f]{16} is readable without credentials$/);
      expect(fetchFn.mock.calls[0][0]).toMatch(/^http:\/\/s3\.example\.com\/bucket\/inbound\/\.probe-/);
      expect(fetchFn.mock.calls[0][1]).toMatchObject({ redirect: 'follow' });
      expect(named('DeleteObjectCommand')).toEqual([{ Bucket: 'bucket', Key: named('PutObjectCommand')[0].Key }]);
    });

    it('passes when every address refuses it, or answers with other bytes (a login page)', async () => {
      expect(await store(fetchOf(() => ({ status: 403 }))).checkPrivate()).toBeNull();
      expect(await store(fetchOf(() => ({ status: 200, body: '<html>Sign in</html>' }))).checkPrivate()).toBeNull();
    });

    it('fails when an address cannot be asked, or answers something else, unless another serves the probe', async () => {
      expect(await store(fetchOf(() => new Error('ECONNREFUSED'))).checkPrivate()).toMatch(/^http:\/\/s3\.example\.com\/bucket\/inbound\/\.probe-\w+: ECONNREFUSED$/);
      expect(await store(fetchOf(() => ({ status: 500 }))).checkPrivate()).toMatch(/ answered 500$/);
      const mixed = fetchOf((url) => (url.startsWith('http://s3') ? new Error('timeout') : { status: 200, body: probe() }));
      expect(await store(mixed).checkPrivate()).toMatch(/is readable without credentials$/);
    });

    it('fails when the probe cannot be stored', async () => {
      answer = () => { throw new Error('AccessDenied'); };
      expect(await store(fetchOf(() => ({ status: 403 }))).checkPrivate()).toBe('the probe could not be stored: AccessDenied');
    });
  });
});

describe('the store the settings name', () => {
  let dir: string;
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'inbound-'));
    resetInboundMediaStore();
    logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    resetInboundMediaStore();
    vi.restoreAllMocks();
  });

  it('is a directory by default, STORAGE_PATH or ./media', () => {
    expect(inboundMediaStoreFrom({ STORAGE_PATH: dir })).toBeInstanceOf(LocalInboundMediaStore);
    expect((inboundMediaStoreFrom({}) as any).root).toBe(join(process.cwd(), 'media'));
  });

  it('is the S3 bucket with STORAGE_TYPE=s3, asked at its endpoint and its public URL; a missing setting is named', () => {
    const s3 = inboundMediaStoreFrom({ STORAGE_TYPE: 's3', S3_ENDPOINT: 'http://s3.example.com/', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's', S3_PUBLIC_URL: 'https://cdn.example.com/' });
    expect(s3).toBeInstanceOf(S3InboundMediaStore);
    expect((s3 as any).bucket).toBe('multiwa-media');
    expect((s3 as any).bases).toEqual(['http://s3.example.com', 'https://cdn.example.com']);
    expect((inboundMediaStoreFrom({ STORAGE_TYPE: 's3', S3_ENDPOINT: 'http://s3.example.com', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's', S3_BUCKET: 'b' }) as any).bases).toEqual(['http://s3.example.com']);
    expect(inboundMediaStoreFrom({ STORAGE_TYPE: 's3', S3_ACCESS_KEY: 'k' })).toBe('STORAGE_TYPE=s3 needs S3_ENDPOINT, S3_SECRET_KEY');
  });

  it('is checked once a process when it proved private', async () => {
    const env = { STORAGE_PATH: dir };
    const first = await inboundMediaStore(env, 0);
    expect(first).toBeInstanceOf(LocalInboundMediaStore);
    expect(await inboundMediaStore(env, 10 ** 12)).toBe(first);
  });

  it('is none when it fails, so media stays in the database, and is checked again 10 minutes later', async () => {
    const env = { STORAGE_TYPE: 's3' };
    expect(await inboundMediaStore(env, 0)).toBeNull();
    expect(logged).toHaveBeenCalledWith('Inbound media stays in the database, up to 5 MB each: STORAGE_TYPE=s3 needs S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY');
    await inboundMediaStore(env, 599_999);
    expect(logged).toHaveBeenCalledTimes(1);
    await inboundMediaStore(env, 600_000);
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it('is the storage in effect: Settings → Storage, saved over the environment', async () => {
    vi.stubEnv('STORAGE_TYPE', 's3'); // with no endpoint nor keys: the environment alone names no store
    vi.stubEnv('STORAGE_PATH', dir);
    settings.findUnique.mockResolvedValueOnce({ key: 'storage', value: { type: 'local' } });
    await loadStorageSettings();
    try {
      expect(await inboundMediaStore()).toBeInstanceOf(LocalInboundMediaStore);
    } finally {
      await loadStorageSettings(); // none saved: the environment's again
      vi.unstubAllEnvs();
    }
  });

  it('a check that throws counts as failed', async () => {
    vi.spyOn(LocalInboundMediaStore.prototype, 'checkPrivate').mockRejectedValueOnce(new Error('boom'));
    expect(await inboundMediaStore({ STORAGE_PATH: dir }, 0)).toBeNull();
    expect(logged).toHaveBeenCalledWith('Inbound media stays in the database, up to 5 MB each: the check failed: boom');
  });

  describe('removeInboundMedia', () => {
    it("deletes the stored media of deleted messages, and only the store's own keys", async () => {
      vi.stubEnv('STORAGE_PATH', dir);
      const store = (await inboundMediaStore())!;
      await store.put('inbound/p1/a.jpg', Buffer.from('a'), 'image/jpeg');
      const remove = vi.spyOn(store, 'remove');

      await removeInboundMedia(['inbound/p1/a.jpg', undefined, null, 'media/x.jpg']);

      expect(remove).toHaveBeenCalledWith(['inbound/p1/a.jpg']);
      expect(existsSync(join(dir, 'inbound/p1/a.jpg'))).toBe(false);
      await removeInboundMedia([undefined]);
      expect(remove).toHaveBeenCalledTimes(1);
      vi.unstubAllEnvs();
    });

    it('logs a delete that fails, and throws nothing; with no store it does nothing', async () => {
      vi.stubEnv('STORAGE_PATH', dir);
      const warned = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await expect(removeInboundMedia(['inbound/../../outside'])).resolves.toBeUndefined();
      expect(warned).toHaveBeenCalledWith('Could not delete 1 stored media: The key is outside the store');

      resetInboundMediaStore();
      vi.stubEnv('STORAGE_TYPE', 's3');
      await expect(removeInboundMedia(['inbound/p1/a.jpg'])).resolves.toBeUndefined();
      vi.unstubAllEnvs();
    });
  });
});
