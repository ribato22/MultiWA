// safeFetch checks the address it dials, not only the one the URL resolved to when it was checked: a name that
// resolves to a public address at the check and to an internal one at connect time (DNS rebinding) is refused.
// A real HTTP server on loopback stands for the internal service; DNS is mocked, once for the check and once for the dial.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const checkLookup = vi.fn();
const dialLookup = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => checkLookup(...args) }));
vi.mock('node:dns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:dns')>()),
  lookup: (...args: unknown[]) => dialLookup(...args),
}));

import { assertWebhookUrlSafe, guardedLookup, safeFetch, WebhookUrlError } from '@multiwa/engine-runtime';

const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
const dialsTo = (address: string) =>
  dialLookup.mockImplementation((_host: string, _opts: unknown, cb: (e: null, a: unknown) => void) => cb(null, [{ address, family: address.includes(':') ? 6 : 4 }]));

let server: Server;
let port: number;
const seen: Array<{ method?: string; url?: string; headers: IncomingMessage['headers']; body: string }> = [];
let answer: (res: import('node:http').ServerResponse) => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      answer(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

beforeEach(() => {
  seen.length = 0;
  checkLookup.mockReset().mockResolvedValue(PUBLIC);
  dialLookup.mockReset();
  answer = (res) => res.writeHead(200, { 'content-type': 'application/json', 'x-reply': 'yes' }).end('{"reply":"hi"}');
});
afterEach(() => {
  delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
});

const url = (path = '/hook') => `http://rebind.test:${port}${path}`;

describe('safeFetch: DNS rebinding', () => {
  it('refuses a name that was public when checked and is internal when dialed; nothing reaches the server', async () => {
    dialsTo('127.0.0.1');
    await expect(assertWebhookUrlSafe(url())).resolves.toBe(url()); // the check alone passes

    await expect(safeFetch(url())).rejects.toBeInstanceOf(WebhookUrlError);
    expect(dialLookup).toHaveBeenCalled();
    expect(seen).toHaveLength(0);
  });

  it('connects when private targets are allowed, and answers a standard Response', async () => {
    process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = 'true';
    dialsTo('127.0.0.1');

    const res = await safeFetch(url('/hook?x=1'));

    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.headers.get('x-reply')).toBe('yes');
    expect(await res.json()).toEqual({ reply: 'hi' });
    expect(seen[0]).toMatchObject({ method: 'GET', url: '/hook?x=1' });
  });

  it('still refuses a link-local or metadata address when private targets are allowed', async () => {
    process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = 'true';
    for (const address of ['169.254.170.2', '169.254.169.254', '100.100.100.200', 'fe80::1', '64:ff9b::a9fe:a9fe']) {
      dialsTo(address);
      await expect(safeFetch(url()), address).rejects.toBeInstanceOf(WebhookUrlError);
    }
    expect(seen).toHaveLength(0);
  });
});

describe('safeFetch: the request', () => {
  beforeEach(() => {
    process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = 'true';
    dialsTo('127.0.0.1');
  });

  it('posts the body with its length and the caller headers, but never the caller Host or Content-Length', async () => {
    const body = JSON.stringify({ event: 'message.received', text: 'héllo' });
    await safeFetch(url(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MultiWA-Event': 'message.received', Host: 'other.example', 'content-length': '1' },
      body,
    });

    expect(seen[0].method).toBe('POST');
    expect(seen[0].body).toBe(body);
    expect(seen[0].headers['content-length']).toBe(String(Buffer.byteLength(body)));
    expect(seen[0].headers['content-type']).toBe('application/json');
    expect(seen[0].headers['x-multiwa-event']).toBe('message.received');
    expect(seen[0].headers.host).toBe(`rebind.test:${port}`);
  });

  it('refuses a redirect by default, and hands it back with redirect: manual; it never follows one', async () => {
    answer = (res) => res.writeHead(302, { location: 'http://169.254.169.254/' }).end();

    await expect(safeFetch(url())).rejects.toThrow(/Redirect not followed: HTTP 302/);
    const manual = await safeFetch(url(), { redirect: 'manual' });
    expect(manual.status).toBe(302);
    expect(seen).toHaveLength(2);
  });

  it('rejects with the TimeoutError of its signal', async () => {
    answer = () => undefined; // never answers
    const error = await safeFetch(url(), { signal: AbortSignal.timeout(50) }).catch((e: unknown) => e);
    expect((error as Error).name).toBe('TimeoutError');
  });

  it('answers a 204 with no body', async () => {
    answer = (res) => res.writeHead(204).end();
    const res = await safeFetch(url());
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
  });
});

describe('assertWebhookUrlSafe: an IPv6 address that carries a blocked IPv4 one', () => {
  it.each([
    ['NAT64 of the metadata address', 'http://[64:ff9b::a9fe:a9fe]/'],
    ['6to4 of the metadata address', 'http://[2002:a9fe:a9fe::]/'],
    ['IPv4-mapped, in hex', 'http://[::ffff:a9fe:a9fe]/'],
    ['IPv4-compatible', 'http://[::a9fe:a9fe]/'],
  ])('refuses %s, even when private targets are allowed', async (_label, target) => {
    process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = 'true';
    await expect(assertWebhookUrlSafe(target)).rejects.toBeInstanceOf(WebhookUrlError);
  });

  it('refuses NAT64 of a private address by default, and still allows a public IPv6 address', async () => {
    await expect(assertWebhookUrlSafe('http://[64:ff9b::a00:5]/')).rejects.toBeInstanceOf(WebhookUrlError); // 10.0.0.5
    await expect(assertWebhookUrlSafe('http://[2606:4700:4700::1111]/')).resolves.toContain('2606:4700:4700::1111');
  });
});

describe('guardedLookup (the agent web-push uses)', () => {
  const run = (allowPrivate: boolean, all: boolean) =>
    new Promise<{ err: unknown; address: unknown }>((resolve) =>
      guardedLookup(allowPrivate)('push.example', { all } as any, (err, address) => resolve({ err, address })),
    );

  it('refuses a private address, and answers in the form asked for', async () => {
    dialsTo('10.0.0.5');
    expect((await run(false, false)).err).toBeInstanceOf(WebhookUrlError);

    dialsTo('93.184.216.34');
    expect(await run(false, false)).toEqual({ err: null, address: '93.184.216.34' });
    expect(await run(false, true)).toEqual({ err: null, address: [{ address: '93.184.216.34', family: 4 }] });
  });
});
