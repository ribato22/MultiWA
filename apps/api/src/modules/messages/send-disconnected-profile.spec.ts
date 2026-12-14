// A send through a profile with no live engine answers 409, not a false success.
//
// With ENGINE_HOST=api and DURABLE_SEND off, queueMessage used to find no engine,
// leave the row `pending` and answer 201 { success: true, status: 'pending' }.
// Nothing ever resends a `pending` row, so the caller was told its message was
// queued while it was lost — and every internal caller that trusts `success`
// (a scheduled send, a bulk batch) recorded a false "sent".

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpException, Logger } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    profile: { findUnique: vi.fn() },
    conversation: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    message: { create: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
    $executeRaw: vi.fn(),
    scheduledMessage: { findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  },
}));

// The lane classifier reads the database; its answer is irrelevant to this guard.
vi.mock('@multiwa/engine-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@multiwa/engine-runtime')>()),
  classifyColdSend: vi.fn().mockResolvedValue(false),
}));

// Keep @multiwa/engines -> baileys -> libsignal (an optional native dep) out of the import graph.
vi.mock('../profiles/engine-manager.service', () => ({
  EngineManagerService: class {},
}));

import { prisma } from '@multiwa/database';
import { classifyColdSend } from '@multiwa/engine-runtime';
import { AppEvents } from '@multiwa/core';
import { MessagesService } from './messages.service';
import { ScheduledMessageCron } from './scheduled-message.cron';

const DTO = { profileId: 'p1', to: '628123456789', text: 'secret-body-text' };
const REASON = 'Profile is not connected; the message was not sent';

function makeService() {
  const engineManager = { getEngine: vi.fn().mockReturnValue(undefined) }; // profile disconnected
  const sendGate = { executeWithGate: vi.fn() };
  const eventEmitter = { emit: vi.fn() };
  const outboundQueue = { add: vi.fn() };
  const realtime = { emitOutgoingMessage: vi.fn() };
  const svc = new MessagesService(
    engineManager as any,
    sendGate as any,
    eventEmitter as any,
    outboundQueue as any,
    {} as any, // engineCommands
    realtime as any,
  );
  return { svc, engineManager, sendGate, eventEmitter, outboundQueue, realtime };
}

beforeEach(() => {
  vi.stubEnv('ENGINE_HOST', 'api');
  vi.stubEnv('DURABLE_SEND', 'false');
  vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue({ id: 'p1' } as any);
  vi.mocked(prisma.conversation.findFirst).mockReset().mockResolvedValue({ id: 'c1' } as any);
  vi.mocked(prisma.conversation.update).mockReset().mockResolvedValue({} as any);
  vi.mocked(prisma.message.create).mockReset().mockResolvedValue({ id: 'm1' } as any);
  vi.mocked(prisma.message.update).mockReset().mockResolvedValue({} as any);
  vi.mocked(prisma.message.findUnique).mockReset().mockResolvedValue({ id: 'm1', status: 'failed' } as any);
  vi.mocked(prisma.scheduledMessage.findMany).mockReset();
  vi.mocked(prisma.scheduledMessage.update).mockReset().mockResolvedValue({} as any);
  // The cron claims each row before it sends it; here every claim wins.
  vi.mocked(prisma.scheduledMessage.updateMany).mockReset().mockResolvedValue({ count: 1 } as any);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('MessagesService: send through a disconnected profile (API-hosted synchronous path)', () => {
  it('rejects with 409 PROFILE_DISCONNECTED and never reaches the send gate', async () => {
    const { svc, sendGate } = makeService();

    const err = await svc.sendText(DTO as any).catch((e) => e);

    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual({ statusCode: 409, error: 'PROFILE_DISCONNECTED', message: REASON });
    expect(sendGate.executeWithGate).not.toHaveBeenCalled();
  });

  it('marks the message row failed (not left pending) and emits message.failed', async () => {
    const { svc, eventEmitter } = makeService();

    await svc.sendText(DTO as any).catch(() => undefined);

    expect(prisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"code":"PROFILE_DISCONNECTED"'), 'm1');
    expect(eventEmitter.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.FAILED, {
      profileId: 'p1',
      messageId: 'm1',
      to: '628123456789@s.whatsapp.net',
      type: 'text',
      conversationId: 'c1',
      error: 'Profile not connected',
      code: 'PROFILE_DISCONNECTED',
    });
  });

  it('logs one warn line that carries ids only, never the recipient or the body', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc } = makeService();

    await svc.sendText(DTO as any).catch(() => undefined);

    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('m1');
    expect(line).not.toContain('628123456789');
    expect(line).not.toContain('secret-body-text');
  });

  it('leaves the durable path alone: a disconnected profile is still enqueued, not rejected', async () => {
    vi.stubEnv('DURABLE_SEND', 'true');
    const { svc, engineManager, outboundQueue } = makeService();

    const res = await svc.sendText(DTO as any);

    expect(res).toMatchObject({ success: true, messageId: 'm1', status: 'queued' });
    expect(outboundQueue.add).toHaveBeenCalledTimes(1);
    expect(engineManager.getEngine).not.toHaveBeenCalled();
  });

  it('shows a send it refuses before queueing (a daily limit) in the open chats, failed, as a send at once does', async () => {
    vi.stubEnv('DURABLE_SEND', 'true');
    vi.mocked(prisma.profile.findUnique).mockResolvedValue(
      { id: 'p1', dailyMessageLimit: 5, dailyMessageCount: 5, dailyResetAt: new Date(Date.now() + 3_600_000) } as any,
    );
    const failed = { id: 'm1', status: 'failed', metadata: { failure: { code: 'DAILY_LIMIT_REACHED' } } };
    vi.mocked(prisma.message.findUnique).mockResolvedValue(failed as any);
    const { svc, outboundQueue, realtime } = makeService();

    await expect(svc.sendText(DTO as any)).rejects.toMatchObject({ status: 429 });

    expect(outboundQueue.add).not.toHaveBeenCalled();
    expect(realtime.emitOutgoingMessage).toHaveBeenCalledExactlyOnceWith('p1', failed);
  });

  it("ramps a cold send's warm-up by the days of the profile's organization before queueing it", async () => {
    vi.stubEnv('DURABLE_SEND', 'true');
    vi.useFakeTimers({ now: new Date('2026-12-01T05:00:00Z'), toFake: ['Date'] }); // 1 Dec: 00:00 in New York, 12:00 in Jakarta
    try {
      vi.mocked(classifyColdSend).mockResolvedValueOnce(true);
      vi.mocked(prisma.profile.findUnique).mockResolvedValue({
        id: 'p1', dailyMessageLimit: 100, coldMessageCount: 20, dailyResetAt: new Date('2026-12-02T05:00:00Z'),
        warmupEnabled: true, warmupStartPerDay: 20, warmupRampDays: 5, warmupStartedAt: new Date('2026-12-01T03:00:00Z'),
        workspace: { organization: { timezone: 'America/New_York' } },
      } as any);
      const { svc, outboundQueue } = makeService();

      // Day 1 of the ramp in New York, where it started on 30 November: a cap of 40. In Jakarta it is still day 0, 20.
      await expect(svc.sendText(DTO as any)).resolves.toMatchObject({ status: 'queued' });
      expect(outboundQueue.add).toHaveBeenCalledTimes(1);
      expect(prisma.profile.findUnique).toHaveBeenCalledWith({
        where: { id: 'p1' },
        include: { workspace: { select: { organization: { select: { timezone: true } } } } },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

// Internal callers that used to read the old 201 as "sent". The scheduled cron keeps a
// sent-vs-failed verdict per message, so it is pinned here against the real
// MessagesService. The rule engine, broadcast (a bulk batch is one) and OTP catch the
// same throw (the broadcast failed-recipient path is covered in broadcast.service.spec.ts).
describe('internal callers record the failure instead of a false "sent"', () => {
  it('a scheduled message is marked failed with the reason, not sent', async () => {
    vi.mocked(prisma.scheduledMessage.findMany).mockResolvedValue([
      { id: 's1', profileId: 'p1', to: '628123456789', type: 'text', content: { text: 'hi' } },
    ] as any);
    const { svc } = makeService();

    await new ScheduledMessageCron(svc).processScheduledMessages();

    expect(prisma.scheduledMessage.update).toHaveBeenCalledTimes(1);
    expect(prisma.scheduledMessage.update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { status: 'failed', error: REASON },
    });
  });
});
