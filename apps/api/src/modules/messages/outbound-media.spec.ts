// A media URL in a send: MultiWA downloads it itself (engine-runtime outbound-media.ts), so the engines never fetch
// a URL or read a path on the server's disk. A real HTTP server on loopback plays the media host.

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

const settings = vi.hoisted(() => ({ findUnique: vi.fn().mockResolvedValue(null) }));
vi.mock('@multiwa/database', () => ({ prisma: { systemSettings: { findUnique: settings.findUnique } } }));

import {
  resolveOutboundMedia, readCapped, MAX_MEDIA_BYTES, apiBaseUrl, dispatchToEngine, loadStorageSettings,
} from '@multiwa/engine-runtime';
import { SendDocumentDto, SendImageDto } from './dto';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

/** Answers every path: /redirect with a 302, /missing with a 404, /down with a 503, anything else with the PNG. */
function mediaHost(host: string): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    if (req.url === '/uploads/file/redirect') {
      res.writeHead(302, { Location: '/uploads/file/media/x.png' }).end();
    } else if (req.url?.endsWith('/missing')) {
      res.writeHead(404).end();
    } else if (req.url?.endsWith('/down')) {
      res.writeHead(503).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG);
    }
  });
  return new Promise((resolve) =>
    server.listen(0, host, () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, base: `http://${host.includes(':') ? `[${host}]` : host}:${port}` });
    }),
  );
}

async function refusal(content: Parameters<typeof resolveOutboundMedia>[0]): Promise<{ status: number; error: string; message: string }> {
  try {
    await resolveOutboundMedia(content);
  } catch (e) {
    expect(e).toBeInstanceOf(HttpException);
    const ex = e as HttpException;
    return { status: ex.getStatus(), ...(ex.getResponse() as { error: string; message: string }) };
  }
  throw new Error('expected the media URL to be refused');
}

const ENV = ['WEBHOOK_ALLOW_PRIVATE_TARGETS', 'API_BASE_URL', 'API_HOST', 'API_PORT', 'S3_PUBLIC_URL', 'S3_ENDPOINT', 'MEDIA_ALLOW_PRIVATE_TARGETS'] as const;

describe("this API's own base URL", () => {
  it('is API_BASE_URL, else where main.ts listens, with /api/v1 where the routes are', () => {
    expect(apiBaseUrl({})).toBe('http://localhost:3000/api/v1');
    expect(apiBaseUrl({ API_HOST: '0.0.0.0', API_PORT: '3333' })).toBe('http://localhost:3333/api/v1');
    expect(apiBaseUrl({ API_HOST: '::', PORT: '8080' })).toBe('http://localhost:8080/api/v1');
    expect(apiBaseUrl({ API_HOST: '192.0.2.10', API_PORT: '3333' })).toBe('http://192.0.2.10:3333/api/v1');
    expect(apiBaseUrl({ API_HOST: '::1', API_PORT: '3333' })).toBe('http://[::1]:3333/api/v1');
    expect(apiBaseUrl({ API_BASE_URL: 'https://wa.example.com/api/v1//', API_PORT: '3333' })).toBe('https://wa.example.com/api/v1');
  });
});

describe('a media URL in a send', () => {
  let v4: { server: Server; base: string };
  beforeAll(async () => {
    v4 = await mediaHost('127.0.0.1');
  });
  afterAll(() => v4.server.close());
  afterEach(() => {
    for (const key of ENV) delete process.env[key];
  });

  it('is never read as a path on the server: not a URL, or not http(s), is a 400', async () => {
    expect(await refusal({ url: '/proc/self/environ' })).toMatchObject({ status: 400, error: 'MEDIA_URL_REFUSED' });
    expect(await refusal({ url: 'file:///proc/self/environ' })).toMatchObject({ status: 400, message: 'Media URL must be http or https' });
  });

  it('is refused on a private address, and on the cloud metadata address even when private targets are allowed', async () => {
    expect(await refusal({ url: `${v4.base}/secret` })).toMatchObject({ status: 400, error: 'MEDIA_URL_REFUSED' });
    process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = 'true';
    expect(await refusal({ url: 'http://169.254.169.254/latest/meta-data/' })).toMatchObject({ status: 400, error: 'MEDIA_URL_REFUSED' });
  });

  it('is refused from a private host when only webhooks may reach private targets', async () => {
    // Any member can send media: with the webhooks' flag, any member could read the private network into a chat.
    process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = 'true';
    expect(await refusal({ url: `${v4.base}/media/photo.png` })).toMatchObject({ status: 400, error: 'MEDIA_URL_REFUSED' });
  });

  it('is downloaded from a private host when MEDIA_ALLOW_PRIVATE_TARGETS=true', async () => {
    const v6 = await mediaHost('::1');
    try {
      process.env.MEDIA_ALLOW_PRIVATE_TARGETS = 'true';
      const out = await resolveOutboundMedia({ url: `${v6.base}/media/photo.png`, caption: 'hi' });
      expect(out).toEqual({ caption: 'hi', base64: PNG.toString('base64'), mimetype: 'image/png', filename: 'photo.png' });
      // Metadata stays out of reach even then.
      expect(await refusal({ url: 'http://169.254.170.2/v2/credentials' })).toMatchObject({ status: 400, error: 'MEDIA_URL_REFUSED' });
    } finally {
      v6.server.close();
    }
  });

  it("downloads this server's own uploads from their private host, and nothing else on that host", async () => {
    process.env.API_BASE_URL = v4.base;
    const out = await resolveOutboundMedia({ url: `${v4.base}/uploads/file/media/a%20b.png`, mimetype: 'image/jpeg' });
    // The answer's own type wins over the caller's default, as the engines did; the name comes from the path.
    expect(out).toEqual({ base64: PNG.toString('base64'), mimetype: 'image/png', filename: 'a b.png' });
    expect(out).not.toHaveProperty('url');
    expect(await refusal({ url: `${v4.base}/api/v1/metrics` })).toMatchObject({ status: 400 });
    expect(await refusal({ url: `${v4.base}/uploads/file/../../api/v1/metrics` })).toMatchObject({ status: 400 });
  });

  it('downloads from the bucket saved in Settings → Storage as from its own uploads', async () => {
    const url = `${v4.base}/uploads/image/x.png`;
    expect(await refusal({ url })).toMatchObject({ status: 400 }); // a private host, until it is this server's bucket
    vi.stubEnv('S3_ACCESS_KEY', 'AKENV');
    vi.stubEnv('S3_SECRET_KEY', 'secret-env');
    settings.findUnique.mockResolvedValueOnce({ key: 'storage', value: { type: 's3', s3Endpoint: v4.base, s3Bucket: 'uploads' } });
    await loadStorageSettings();
    try {
      expect((await resolveOutboundMedia({ url })).base64).toBe(PNG.toString('base64'));
    } finally {
      await loadStorageSettings(); // none saved: the environment's again
      vi.unstubAllEnvs();
    }
  });

  it('without API_BASE_URL, finds its own uploads under /api/v1 where the API listens', async () => {
    const { hostname, port } = new URL(v4.base);
    process.env.API_HOST = hostname;
    process.env.API_PORT = port;
    const out = await resolveOutboundMedia({ url: `${v4.base}/api/v1/uploads/file/media/x.png` });
    expect(out.base64).toBe(PNG.toString('base64'));
    // The old default linked them outside /api/v1, where the API serves nothing: not its own, so not fetched.
    expect(await refusal({ url: `${v4.base}/uploads/file/media/x.png` })).toMatchObject({ status: 400 });
  });

  it('does not follow a redirect; a missing file is a 400, a failing server a 502', async () => {
    process.env.API_BASE_URL = v4.base;
    expect(await refusal({ url: `${v4.base}/uploads/file/redirect` })).toMatchObject({ status: 400, message: 'Media URL answered HTTP 302' });
    expect(await refusal({ url: `${v4.base}/uploads/file/missing` })).toMatchObject({ status: 400, message: 'Media URL answered HTTP 404' });
    expect(await refusal({ url: `${v4.base}/uploads/file/down` })).toMatchObject({ status: 502, error: 'MEDIA_URL_UNAVAILABLE' });
  });

  it('is read up to the cap and no further', async () => {
    expect(MAX_MEDIA_BYTES).toBe(64 * 1024 * 1024);
    expect(await readCapped(new Response('12345678901'), 10)).toBeNull();
    expect((await readCapped(new Response('1234567890'), 10))?.toString()).toBe('1234567890');
  });

  it('leaves media sent as base64 alone', async () => {
    const content = { base64: 'aGk=', mimetype: 'image/png' };
    expect(await resolveOutboundMedia(content)).toBe(content);
  });

  it('reaches the engine as bytes, never as a URL', async () => {
    process.env.API_BASE_URL = v4.base;
    const engine = { sendDocument: vi.fn().mockResolvedValue({ success: true }) };
    await dispatchToEngine(engine, 'document', '628@c.us', { url: `${v4.base}/uploads/file/media/r.pdf`, filename: 'Report.pdf' });
    expect(engine.sendDocument).toHaveBeenCalledWith('628@c.us', { base64: PNG.toString('base64'), mimetype: 'image/png', filename: 'Report.pdf' });
  });

  it('is checked at the API edge: only an http(s) URL passes', async () => {
    const errors = async (dto: any, url: string) =>
      (await validate(plainToInstance(dto, { profileId: 'p', to: '6281234567890', url }))).filter((e) => e.property === 'url');
    for (const url of ['/proc/self/environ', 'file:///etc/passwd', 'ftp://example.com/a.pdf']) {
      expect(await errors(SendDocumentDto, url)).toHaveLength(1);
    }
    for (const url of ['https://example.com/a.pdf', 'http://minio:9000/multiwa-media/media/a.png', `https://cdn.example.com/${'x'.repeat(3000)}.png`]) {
      expect(await errors(SendImageDto, url)).toHaveLength(0);
    }
  });
});
