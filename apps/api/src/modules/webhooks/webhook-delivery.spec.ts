// deliverWebhook (@multiwa/engine-runtime): one attempt, as the worker's deliveries and the API's test delivery make it.
// A real HTTP server on loopback stands for the target: WEBHOOK_ALLOW_PRIVATE_TARGETS lets safeFetch dial it, on [::1]
// since it rewrites localhost and 127.0.0.1 to host.docker.internal. The body is signed with the webhook's secret, a
// redirect is not followed, an answer is read no further than MAX_WEBHOOK_ANSWER_CHARS, and each attempt is logged,
// one with no answer too.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('@multiwa/database', () => ({ prisma: { webhookLog: { create: vi.fn() } } }));

import { prisma } from '@multiwa/database';
import { deliverWebhook, logKeptInFull, MAX_WEBHOOK_ANSWER_CHARS, policedLogPayload, webhookTimeoutMs } from '@multiwa/engine-runtime';

const logCreate = vi.mocked(prisma.webhookLog.create);
let server: Server;
let url = '';
let seen: { headers: IncomingMessage['headers']; body: string } | undefined;
let answer: (res: ServerResponse) => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen = { headers: req.headers, body };
      answer(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '::1', resolve));
  url = `http://[::1]:${(server.address() as AddressInfo).port}/hook`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const webhook = () => ({ id: 'w1', url, secret: 's3cret', profileId: 'p1', headers: { 'X-Team': 'ops' } });
const logged = () => logCreate.mock.calls.map(([query]) => (query as { data: Record<string, unknown> }).data);

beforeEach(() => {
  vi.stubEnv('WEBHOOK_ALLOW_PRIVATE_TARGETS', 'true');
  logCreate.mockReset().mockResolvedValue({} as never);
  seen = undefined;
  answer = (res) => res.end('ok');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('deliverWebhook', () => {
  it('posts the event signed with the secret, with the custom headers, and logs the answer', async () => {
    const attempt = await deliverWebhook(webhook(), 'message.received', { id: 'm1', body: 'hello' }, { id: 'm1' });
    expect(attempt).toEqual({ statusCode: 200, success: true, response: 'ok' });

    const { headers, body } = seen!;
    expect(headers['x-multiwa-signature']).toBe(`sha256=${createHmac('sha256', 's3cret').update(body).digest('hex')}`);
    expect(headers).toMatchObject({ 'content-type': 'application/json', 'x-multiwa-event': 'message.received', 'x-team': 'ops' });
    expect(JSON.parse(body)).toEqual({ event: 'message.received', timestamp: expect.any(String), profileId: 'p1', data: { id: 'm1', body: 'hello' } });
    expect(logged()).toEqual([{ webhookId: 'w1', event: 'message.received', payload: { id: 'm1' }, statusCode: 200, success: true, response: 'ok' }]);
  });

  it('logs the payload itself when it is given no other', async () => {
    await deliverWebhook(webhook(), 'test', { test: true });
    expect(logged()[0].payload).toEqual({ test: true });
  });

  it('an answer that is not a 2xx is a failed attempt, with its status and text', async () => {
    answer = (res) => {
      res.statusCode = 500;
      res.end('nope');
    };
    expect(await deliverWebhook(webhook(), 'test', {})).toEqual({ statusCode: 500, success: false, response: 'nope' });
    expect(logged()[0]).toMatchObject({ statusCode: 500, success: false, response: 'nope' });
  });

  it('follows no redirect: no answer, and why', async () => {
    answer = (res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/' });
      res.end();
    };
    const attempt = await deliverWebhook(webhook(), 'test', {});
    expect(attempt).toMatchObject({ statusCode: null, success: false, response: 'Redirect not followed: HTTP 302' });
    expect(logged()[0]).toEqual(expect.objectContaining({ statusCode: null, success: false, response: 'Redirect not followed: HTTP 302' }));
  });

  it('a target the SSRF guard refuses gets no request, and the attempt says why', async () => {
    vi.stubEnv('WEBHOOK_ALLOW_PRIVATE_TARGETS', 'false');
    const attempt = await deliverWebhook(webhook(), 'test', {});
    expect(attempt).toMatchObject({ statusCode: null, success: false, error: expect.any(Error) });
    expect(attempt.response).toMatch(/not allowed/);
    expect(seen).toBeUndefined();
  });

  it('gives up on a target that does not answer within WEBHOOK_TIMEOUT_MS', async () => {
    vi.stubEnv('WEBHOOK_TIMEOUT_MS', '200');
    answer = () => undefined;
    const attempt = await deliverWebhook(webhook(), 'test', {});
    expect(attempt).toMatchObject({ statusCode: null, success: false, response: expect.stringMatching(/timeout/i) });
  });

  it('reads an answer that does not end only as far as MAX_WEBHOOK_ANSWER_CHARS', async () => {
    let writes = 0;
    answer = (res) => {
      const chunk = 'x'.repeat(10_000); // not a divisor of the limit: the last read goes past it
      const timer = setInterval(() => {
        writes += 1;
        if (!res.write(chunk) || res.destroyed) clearInterval(timer);
      }, 1);
      res.on('close', () => clearInterval(timer));
    };
    const attempt = await deliverWebhook(webhook(), 'test', {});
    expect(attempt.statusCode).toBe(200);
    expect(attempt.response).toHaveLength(MAX_WEBHOOK_ANSWER_CHARS);
    expect(writes).toBeLessThan(1000);
  });

  it('waits WEBHOOK_TIMEOUT_MS for an answer, 30 s when it is unset or not a positive number', () => {
    expect(webhookTimeoutMs()).toBe(30000);
    for (const [value, ms] of [['5000', 5000], ['0', 30000], ['-5', 30000], ['soon', 30000]] as const) {
      vi.stubEnv('WEBHOOK_TIMEOUT_MS', value);
      expect(webhookTimeoutMs()).toBe(ms);
    }
  });
});

describe('a logged payload kept in full', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is one the log kept whole, so a redelivery sends what was sent', () => {
    const payload = { profileId: 'p1', id: 'm1', body: 'x'.repeat(512), caption: 'a photo' };
    expect(logKeptInFull(policedLogPayload(payload))).toBe(true); // 512 characters: not cut
    vi.stubEnv('WEBHOOK_LOG_PAYLOAD_MAX_BYTES', '-1');
    expect(logKeptInFull(policedLogPayload({ ...payload, body: 'x'.repeat(5000) }))).toBe(true);
  });

  it('is not one whose text the policy cut, nor one it left out', () => {
    const payload = { profileId: 'p1', id: 'm1', body: 'x'.repeat(513) };
    expect(logKeptInFull(policedLogPayload(payload))).toBe(false);
    vi.stubEnv('WEBHOOK_LOG_PAYLOAD_MAX_BYTES', '0');
    expect(logKeptInFull(policedLogPayload(payload))).toBe(false);
    for (const logged of [null, 'text', [], {}]) expect(logKeptInFull(logged)).toBe(false);
  });
});
