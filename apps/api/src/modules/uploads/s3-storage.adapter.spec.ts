// The S3 adapter: what it puts in the bucket and the URL it hands out for it. The client is stubbed; nothing is sent.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const s3 = vi.hoisted(() => ({ config: undefined as unknown, send: vi.fn() }));
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    constructor(config: unknown) {
      s3.config = config;
    }
    send = s3.send;
  },
  PutObjectCommand: class {
    constructor(readonly input: unknown) {}
  },
}));

import { S3StorageAdapter } from './s3-storage.adapter';

const CONFIG = { endpoint: 'https://s3.example.com/', region: 'us-east-1', accessKeyId: 'key', secretAccessKey: 'secret', bucket: 'media' };

describe('S3StorageAdapter', () => {
  beforeEach(() => {
    s3.send.mockReset();
    s3.send.mockResolvedValue({});
  });

  it('talks to the endpoint path-style, as MinIO needs, with the keys it was given', () => {
    new S3StorageAdapter(CONFIG);
    expect(s3.config).toEqual({ endpoint: CONFIG.endpoint, region: 'us-east-1', credentials: { accessKeyId: 'key', secretAccessKey: 'secret' }, forcePathStyle: true });
  });

  it('puts the file public-read under its key and type, and answers its URL and size', async () => {
    const adapter = new S3StorageAdapter({ ...CONFIG, publicUrl: 'https://cdn.example.com/' });
    const stored = await adapter.upload(Buffer.from('hello'), 'image/a.png', 'image/png');
    expect(s3.send.mock.lastCall?.[0].input).toEqual({ Bucket: 'media', Key: 'image/a.png', Body: Buffer.from('hello'), ContentType: 'image/png', ACL: 'public-read' });
    expect(stored).toEqual({ url: 'https://cdn.example.com/media/image/a.png', key: 'image/a.png', size: 5 });
  });

  it('serves the URL from the endpoint when no public URL is set', () => {
    expect(new S3StorageAdapter(CONFIG).getUrl('image/a.png')).toBe('https://s3.example.com/media/image/a.png');
  });

  it('fails the upload when S3 refuses it', async () => {
    s3.send.mockRejectedValue(new Error('Access Denied'));
    await expect(new S3StorageAdapter(CONFIG).upload(Buffer.from('x'), 'image/a.png', 'image/png')).rejects.toThrow('Access Denied');
  });
});
