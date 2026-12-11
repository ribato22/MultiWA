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
