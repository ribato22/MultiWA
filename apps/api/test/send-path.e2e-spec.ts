// The send path with nothing stubbed: HTTP → auth, role and tenant checks → MessagesService → send gate →
// EngineManagerService → engine → Postgres, and the engine's ACKs back into the message row. The other e2e specs stub
// the engine manager; this one runs the engines in the API (ENGINE_HOST=api, DURABLE_SEND off) with the mock engine,
// which links in about 2 s without a browser and acknowledges each send as sent, delivered, then read.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { prisma } from '@multiwa/database';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { EngineManagerService } from '../src/modules/profiles/engine-manager.service';
import { InterruptedSendCron } from '../src/modules/messages/interrupted-send.cron';

const tag = `sp${Date.now()}`;
// Every request comes from its own address: registration allows 5 a minute per address, and every route 120.
let clientSeq = 0;
const nextAddress = () => `10.81.${Math.floor(++clientSeq / 254) % 254}.${(clientSeq % 254) + 1}`;

// Reads until ok() holds or the time is up, and returns the last value read, so a failing expect shows it.
async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('Send path (e2e, mock engine)', () => {
  let app: NestFastifyApplication;
  let token: string;
  let organizationId: string;
  let profileId: string;
  const sessions = mkdtempSync(path.join(tmpdir(), 'multiwa-e2e-sessions-'));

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
    vi.stubEnv('DURABLE_SEND', 'false');
    // Empty, so the boot finds no session to reconnect.
    vi.stubEnv('SESSIONS_DIR', sessions);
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
    await app?.close();
    vi.unstubAllEnvs();
    rmSync(sessions, { recursive: true, force: true });
  });

  it('a text sent through the API leaves through the engine, and its row follows the ACKs to read', async () => {
    const workspace = await prisma.workspace.findFirstOrThrow({ where: { organizationId } });
    const created = await send('POST', '/profiles', { workspaceId: workspace.id, name: `${tag} line`, engine: 'mock' });
    expect(created.statusCode, created.body).toBe(201);
    profileId = created.json().id;

    const connect = await send('POST', `/profiles/${profileId}/connect`);
    expect(connect.statusCode, connect.body).toBe(201);
    const profile = await until(
      () => send('GET', `/profiles/${profileId}`).then((res) => res.json()),
      (p) => p.status === 'connected',
    );
    expect(profile).toMatchObject({ status: 'connected', phoneNumber: '6281234567890' });

    const sent = await send('POST', '/messages/text', { profileId, to: '0812-3456-7000', text: 'Halo dari uji e2e' });
    expect(sent.statusCode, sent.body).toBe(201);
    const body = sent.json();
    expect(body).toMatchObject({ success: true, status: 'sent', waMessageId: expect.stringMatching(/^mock_text_/) });

    const row = await until(
      () => prisma.message.findUniqueOrThrow({ where: { id: body.messageId }, include: { conversation: true } }),
      (m) => m.status === 'read',
    );
    expect(row).toMatchObject({
      profileId,
      direction: 'outgoing',
      type: 'text',
      content: { text: 'Halo dari uji e2e' },
      messageId: body.waMessageId,
      status: 'read',
      conversation: { jid: '6281234567000@s.whatsapp.net' },
    });
  });

  it("a broadcast sends to each recipient, and lists and counts them as WhatsApp's receipts say", async () => {
    await prisma.contact.upsert({
      where: { profileId_phone: { profileId, phone: '6281234567010' } },
      create: { profileId, phone: '6281234567010', name: 'Ana' },
      update: { name: 'Ana' },
    });
    const created = await send('POST', '/broadcast', {
      profileId,
      name: `${tag} news`,
      message: { type: 'text', text: 'Kabar untuk {{name}} ({{phone}}) dari uji e2e' },
      recipients: { type: 'contacts', value: ['6281234567010', '6281234567011'] },
      settings: { delayMin: 1, delayMax: 2 },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id;
    // Not started: the recipients it would send to
    const draft = (await send('GET', `/broadcast/${id}/recipients`)).json();
    expect(draft.recipients.map((r: any) => [r.phone, r.status])).toEqual([['6281234567010', 'pending'], ['6281234567011', 'pending']]);

    const started = await send('POST', `/broadcast/${id}/start`);
    expect(started.statusCode, started.body).toBe(201);
    const listed = await until(
      () => send('GET', `/broadcast/${id}/recipients`).then((res) => res.json()),
      (r) => r.recipients.every((x: any) => x.status === 'read'),
    );
    expect(listed).toMatchObject({
      total: 2,
      recipients: [
        { index: 0, phone: '6281234567010', status: 'read', messageId: expect.any(String), failure: null, attemptedAt: expect.any(String) },
        { index: 1, phone: '6281234567011', status: 'read', messageId: expect.any(String), failure: null, attemptedAt: expect.any(String) },
      ],
    });
    const message = await prisma.message.findUniqueOrThrow({ where: { id: listed.recipients[0].messageId }, include: { conversation: true } });
    expect(message).toMatchObject({ content: { text: 'Kabar untuk Ana (6281234567010) dari uji e2e' }, conversation: { jid: '6281234567010@s.whatsapp.net' } });
    // No contact for the second number: its {{name}} is the number.
    const second = await prisma.message.findUniqueOrThrow({ where: { id: listed.recipients[1].messageId } });
    expect(second.content).toMatchObject({ text: 'Kabar untuk 6281234567011 (6281234567011) dari uji e2e' });

    const stats = await until(
      () => send('GET', `/broadcast/${id}/stats`).then((res) => res.json()),
      (b) => b.status === 'completed',
    );
    expect(stats).toMatchObject({ status: 'completed', stats: { total: 2, pending: 0, sent: 2, delivered: 2, read: 2, failed: 0, successRate: 100 } });
    const [listedBroadcast] = (await send('GET', `/broadcast?profileId=${profileId}`)).json();
    expect(listedBroadcast.stats).toMatchObject({ delivered: 2, read: 2 });
    // Neither the list nor the broadcast carries the snapshot of numbers it sent to, or the loop's cursor.
    const page = (await send('GET', `/broadcast?profileId=${profileId}&limit=1`)).json();
    const one = (await send('GET', `/broadcast/${id}`)).json();
    expect(page).toHaveLength(1);
    for (const row of [page[0], one]) {
      expect(row).toMatchObject({ id, status: 'completed' });
      expect(row).not.toHaveProperty('resolvedRecipients');
      expect(row).not.toHaveProperty('cursor');
    }
    expect(await prisma.broadcast.findUniqueOrThrow({ where: { id } })).toMatchObject({ resolvedRecipients: ['6281234567010', '6281234567011'], cursor: 2 });
    expect((await send('GET', `/broadcast/${id}/recipients?status=read&limit=1&offset=1`)).json()).toMatchObject({
      total: 2,
      recipients: [{ phone: '6281234567011' }],
    });
  });

  // Prisma refused a broadcast with no recipients, and a scheduledAt that is not a date: both answered 500.
  it('a broadcast with no recipients, or scheduled for a time that is not one, is a 400', async () => {
    const message = { type: 'text', text: 'Tidak dikirim' };
    const none = await send('POST', '/broadcast', { profileId, name: `${tag} none`, message });
    expect([none.statusCode, none.json().message]).toEqual([400, ['recipients should not be null or undefined']]);
    const draft = await send('POST', '/broadcast', { profileId, name: `${tag} later`, message, recipients: { type: 'all', value: [] } });
    expect(draft.statusCode, draft.body).toBe(201);
    const scheduled = await send('POST', `/broadcast/${draft.json().id}/schedule`, { scheduledAt: 'next week' });
    expect([scheduled.statusCode, scheduled.json().message]).toEqual([400, 'scheduledAt must be a date, such as 2026-12-01 or 2026-12-01T09:00:00Z']);
    expect(await prisma.broadcast.findUniqueOrThrow({ where: { id: draft.json().id } })).toMatchObject({ status: 'draft', scheduledAt: null });
  });

  // A cursor that was not one of the chat's messages was taken as one: its time cut the page.
  it("a chat's messages page back from one of its own, and a message of another chat is a 400", async () => {
    const chat = await prisma.conversation.findFirstOrThrow({ where: { profileId, jid: '6281234567000@s.whatsapp.net' } });
    const elsewhere = await prisma.message.findFirstOrThrow({ where: { profileId, conversationId: { not: chat.id } } });
    expect((await send('POST', '/messages/text', { profileId, to: '6281234567000', text: 'Pesan kedua' })).statusCode).toBe(201);
    const page = await until(
      () => send('GET', `/conversations/${chat.id}/messages`).then((res) => res.json()),
      (p) => p.messages?.length === 2,
    );
    const [older, newer] = page.messages;
    expect(newer.content).toEqual({ text: 'Pesan kedua' });
    expect((await send('GET', `/conversations/${chat.id}/messages?before=${newer.id}`)).json()).toMatchObject({
      messages: [{ id: older.id }],
      hasMore: false,
    });
    const refused = await send('GET', `/conversations/${chat.id}/messages?before=${elsewhere.id}`);
    expect([refused.statusCode, refused.json().message]).toEqual([400, 'before must be the id of a message of this conversation']);
  });

  // AutomationModule and MessagesModule hand the engine manager these when the app boots (useAutomation, useGatedText):
  // an inbound message's automations, and the send gate a call's auto-reject reply goes out through.
  it('the engine manager runs the automations and the send gate the modules handed it at boot', async () => {
    const engines = app.get(EngineManagerService) as any;
    const inbound = {
      profileId,
      conversationId: 'none',
      senderJid: '6281234567030@s.whatsapp.net',
      senderName: 'Ana',
      messageType: 'text',
      content: { text: 'Halo' },
      timestamp: new Date(),
      isGroup: false,
      isNewContact: false,
    };
    // This profile has no automation, reply webhook or AI hook: nothing runs, and nothing fails.
    await expect(engines.processAutomation(inbound)).resolves.toEqual([]);
    const reply = await engines.sendGatedText({ profileId, to: '6281234567030', text: 'Maaf, panggilan tidak bisa diterima' });
    expect(reply).toMatchObject({ success: true, status: 'sent' });
  });

  // A server that stopped in the middle of a send left its message pending for good. The API, which hosts the engines
  // here, fails it as SEND_INTERRUPTED when it starts and each minute; a queued send and a send still young are left.
  it('a send a stopped server left pending is failed as SEND_INTERRUPTED, and nothing else is', async () => {
    const chat = await prisma.conversation.create({ data: { profileId, jid: '6281234567099@s.whatsapp.net', name: 'Terputus', type: 'user' } });
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    const row = (status: string, createdAt: Date) =>
      prisma.message.create({
        data: {
          profileId, conversationId: chat.id, messageId: `pending_${status}_${createdAt.getTime()}`, direction: 'outgoing',
          senderJid: '6281234567890', type: 'text', content: { text: 'Terputus' }, status, timestamp: createdAt, createdAt,
        },
      });
    const stuck = await row('pending', new Date(Date.now() - 20 * 60_000)); // within the hour: failed with its events
    const old = await row('pending', new Date(Date.now() - 2 * 24 * 60 * 60_000)); // days ago: failed with none
    const young = await row('pending', new Date());
    const queued = await row('queued', hourAgo);

    await app.get(InterruptedSendCron).sweep();

    for (const { id } of [stuck, old]) {
      expect(await prisma.message.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: 'failed',
        metadata: { failure: { code: 'SEND_INTERRUPTED', reason: expect.stringContaining('may have gone out') } },
      });
    }
    expect((await prisma.message.findUniqueOrThrow({ where: { id: young.id } })).status).toBe('pending');
    expect((await prisma.message.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe('queued');
  });

  // A send through the API waited its turn however long the pacing took, past the time a client or a proxy waits.
  it("a send the profile's pacing would hold past SEND_WAIT_MAX_MS is refused at once with 429 and Retry-After", async () => {
    const { messageDelayMs } = await prisma.profile.findUniqueOrThrow({ where: { id: profileId } });
    await prisma.profile.update({ where: { id: profileId }, data: { messageDelayMs: 120_000 } });
    try {
      const started = Date.now();
      const res = await send('POST', '/messages/text', { profileId, to: '6281234567002', text: 'Terlalu lama menunggu' });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(res.statusCode, res.body).toBe(429);
      expect(res.json()).toMatchObject({ error: 'SEND_QUEUE_FULL', retryInMs: expect.any(Number) });
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);
      const row = await prisma.message.findFirstOrThrow({ where: { profileId, conversation: { jid: '6281234567002@s.whatsapp.net' } } });
      expect(row).toMatchObject({ status: 'failed', metadata: { failure: { code: 'SEND_QUEUE_FULL' } } });
    } finally {
      await prisma.profile.update({ where: { id: profileId }, data: { messageDelayMs } });
    }
  });

  // A client that got no answer to a send could not send it again without risking a second message.
  it('a send repeated with its Idempotency-Key gets the first answer and goes out once, at the same moment too', async () => {
    const withKey = (key: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/messages/text',
        remoteAddress: nextAddress(),
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
        payload,
      });
    const rows = (jid: string) => prisma.message.count({ where: { profileId, conversation: { jid } } });
    const once = { profileId, to: '6281234567003', text: 'Sekali saja' };

    const first = await withKey(`${tag}-a`, once);
    expect(first.statusCode, first.body).toBe(201);
    const again = await withKey(`${tag}-a`, once);
    expect([again.statusCode, again.json(), again.headers['idempotent-replayed']]).toEqual([201, first.json(), 'true']);
    expect(await rows('6281234567003@s.whatsapp.net')).toBe(1);
    const other = await withKey(`${tag}-a`, { ...once, text: 'Pesan lain' });
    expect([other.statusCode, other.json().error]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);

    // One of two at once sends; the other hears that it has not finished, or its answer when it has.
    const twice = { ...once, to: '6281234567004' };
    const both = await Promise.all([withKey(`${tag}-b`, twice), withKey(`${tag}-b`, twice)]);
    expect([[201, 201], [201, 409]]).toContainEqual(both.map((res) => res.statusCode).sort());
    expect(await rows('6281234567004@s.whatsapp.net')).toBe(1);
  });

  it('once the profile is disconnected, a send answers 409 and its row is failed', async () => {
    const disconnect = await send('POST', `/profiles/${profileId}/disconnect`);
    expect(disconnect.statusCode, disconnect.body).toBe(201);

    const res = await send('POST', '/messages/text', { profileId, to: '6281234567001', text: 'Tidak terkirim' });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: 'PROFILE_DISCONNECTED' });
    const row = await prisma.message.findFirstOrThrow({ where: { profileId, conversation: { jid: '6281234567001@s.whatsapp.net' } } });
    expect(row.status).toBe('failed');
  });
});
