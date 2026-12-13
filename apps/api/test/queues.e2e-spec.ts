// The two queues a send goes through, on a real Redis. With DURABLE_SEND=true a send is a job on `outbound-send`,
// which the API's consumer hands to the engine (the mock engine, as in send-path.e2e-spec.ts). The message.sent it
// fires is a job on `webhooks`, which this spec runs through the worker's own WebhookProcessor: it posts the event,
// signed, to a receiver here, and BullMQ tries again when the receiver answers 500. The other e2e specs send
// synchronously and run no queue.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { prisma } from '@multiwa/database';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { WebhookProcessor, type WebhookJob } from '../../worker/src/processors/webhook.processor';

const tag = `qu${Date.now()}`;
// Every request comes from its own address: registration allows 5 a minute per address, and every route 120.
let clientSeq = 0;
const nextAddress = () => `10.82.${Math.floor(++clientSeq / 254) % 254}.${(clientSeq % 254) + 1}`;

// Reads until ok() holds or the time is up, and returns the last value read, so a failing expect shows it.
async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('Queues on a real Redis (e2e, mock engine)', () => {
  let app: NestFastifyApplication;
  let token: string;
  let organizationId: string;
  let webhookWorker: Worker<WebhookJob> | undefined;
  let connection: IORedis | undefined;
  const sessions = mkdtempSync(path.join(tmpdir(), 'multiwa-e2e-sessions-'));

  // The webhook's receiver: it answers each post with the next status in `answers`, then 200.
  const received: { headers: IncomingHttpHeaders; body: string }[] = [];
  const answers = [500];
  const receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.statusCode = answers.shift() ?? 200;
      res.end();
    });
  });

  const send = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      remoteAddress: nextAddress(),
      headers: { authorization: `Bearer ${token}` },
      ...(payload ? { payload } : {}),
    });

  beforeAll(async () => {
    vi.stubEnv('ENGINE_HOST', 'api');
    vi.stubEnv('DURABLE_SEND', 'true');
    vi.stubEnv('SESSIONS_DIR', sessions);
    // The receiver is on this machine, and its 500 is tried again in 0.2 s instead of 30.
    vi.stubEnv('WEBHOOK_ALLOW_PRIVATE_TARGETS', 'true');
    vi.stubEnv('WEBHOOK_RETRY_DELAY_MS', '200');
    // On [::1]: with private targets allowed, a webhook to localhost or 127.0.0.1 goes to host.docker.internal.
    await new Promise<void>((resolve) => receiver.listen(0, '::1', resolve));

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      remoteAddress: nextAddress(),
      payload: { email: `${tag}@test.local`, password: 'password1234!', name: tag, organizationName: tag },
    });
    expect(registered.statusCode, registered.body).toBe(201);
    ({ accessToken: token, user: { organizationId } } = registered.json());
  }, 60_000);

  afterAll(async () => {
    await webhookWorker?.close();
    await connection?.quit();
    await app?.close();
    receiver.close();
    vi.unstubAllEnvs();
    rmSync(sessions, { recursive: true, force: true });
  });

  it('a send goes through outbound-send to the engine, and its webhook through webhooks, signed, again after a 500', async () => {
    const workspace = await prisma.workspace.findFirstOrThrow({ where: { organizationId } });
    const created = await send('POST', '/profiles', { workspaceId: workspace.id, name: `${tag} line`, engine: 'mock' });
    expect(created.statusCode, created.body).toBe(201);
    const profileId: string = created.json().id;
    const connect = await send('POST', `/profiles/${profileId}/connect`);
    expect(connect.statusCode, connect.body).toBe(201);
    const profile = await until(
      () => send('GET', `/profiles/${profileId}`).then((res) => res.json()),
      (p) => p.status === 'connected',
    );
    expect(profile.status).toBe('connected');

    const { port } = receiver.address() as AddressInfo;
    const hook = await send('POST', '/webhooks', { profileId, url: `http://[::1]:${port}/hook`, events: ['message.sent'] });
    expect(hook.statusCode, hook.body).toBe(201);
    const { id: webhookId, secret } = hook.json();

    // The worker's side of the webhooks queue, for this webhook's jobs only.
    connection = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', { maxRetriesPerRequest: null });
    const processor = new WebhookProcessor();
    webhookWorker = new Worker<WebhookJob>(
      'webhooks',
      async (job) => (job.data.webhookId === webhookId ? processor.process(job) : undefined),
      { connection },
    );

    const sent = await send('POST', '/messages/text', { profileId, to: '0812-3456-7100', text: 'Lewat antrean' });
    expect(sent.statusCode, sent.body).toBe(201);
    const { messageId } = sent.json();
    expect(sent.json()).toMatchObject({ success: true, status: 'queued' });

    const row = await until(() => prisma.message.findUniqueOrThrow({ where: { id: messageId } }), (m) => m.status === 'read');
    expect(row).toMatchObject({ status: 'read', messageId: expect.stringMatching(/^mock_text_/) });

    // The 500, then the post BullMQ tried again: the same event, each signed with the webhook's secret.
    const logs = await until(
      () => prisma.webhookLog.findMany({ where: { webhookId }, orderBy: { createdAt: 'asc' } }),
      (rows) => rows.length >= 2,
    );
    expect(logs.map((log) => [log.event, log.statusCode, log.success])).toEqual([
      ['message.sent', 500, false],
      ['message.sent', 200, true],
    ]);
    expect(received).toHaveLength(2);
    for (const post of received) {
      expect(post.headers['x-multiwa-event']).toBe('message.sent');
      expect(post.headers['x-multiwa-signature']).toBe(`sha256=${createHmac('sha256', secret).update(post.body).digest('hex')}`);
      expect(JSON.parse(post.body)).toMatchObject({
        event: 'message.sent',
        profileId,
        data: { messageId, waMessageId: row.messageId, to: '6281234567100@s.whatsapp.net', type: 'text' },
      });
    }
  });

  it("a test from the dashboard is posted as a delivery is: signed with the webhook's secret, and logged", async () => {
    const webhook = await prisma.webhook.findFirstOrThrow({ where: { profile: { workspace: { organizationId } } } });
    received.length = 0;
    const tested = await send('POST', `/webhooks/${webhook.id}/test`);
    expect(tested.statusCode, tested.body).toBe(201);
    expect(tested.json()).toEqual({ success: true, message: 'Test webhook delivered successfully' });
    expect(received).toHaveLength(1);
    expect(received[0].headers['x-multiwa-event']).toBe('test');
    expect(received[0].headers['x-multiwa-signature']).toBe(`sha256=${createHmac('sha256', webhook.secret).update(received[0].body).digest('hex')}`);
    const log = await prisma.webhookLog.findFirstOrThrow({ where: { webhookId: webhook.id, event: 'test' } });
    expect([log.statusCode, log.success]).toEqual([200, true]);
  });
});
