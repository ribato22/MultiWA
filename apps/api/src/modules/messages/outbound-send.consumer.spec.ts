// Durable outbound send — MessagesService.deliverQueued unit tests.
// Covers: success, retry vs final-failure on a disconnected profile, permanent
// daily-limit failure (no retry), a send timeout (no retry), an engine soft failure
// (failed, not sent), and transient-error retry vs last-attempt fail.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException, HttpStatus } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  // updateMany: the claim, queued to pending, before the engine call
  prisma: { message: { update: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }), findUnique: vi.fn() }, $executeRaw: vi.fn() },
}));

// Stub the engine-manager module so importing MessagesService does not pull in
// @multiwa/engines -> baileys -> libsignal (an optional native dep absent in CI/dev).
vi.mock('../profiles/engine-manager.service', () => ({
  EngineManagerService: class {},
}));

import { prisma } from '@multiwa/database';
import { MessagesService } from './messages.service';
import { AppEvents } from '@multiwa/core';
import { OutboundSendJob } from './outbound-send';

const JOB: OutboundSendJob = {
  messageDbId: 'm1',
  profileId: 'p1',
  to: '628111@s.whatsapp.net',
  type: 'text',
  content: { text: 'hello' },
};

function makeService(over: { engine?: any; gate?: any } = {}) {
  const engine = over.engine ?? { sendText: vi.fn().mockResolvedValue({ messageId: 'wa-123' }) };
  const engineManager = { getEngine: vi.fn().mockReturnValue(over.engine === null ? null : engine) };
  // default gate just runs the sendFn (proves dispatchToEngine is reached)
  const sendGate = over.gate ?? { executeWithGate: vi.fn((_pid: string, fn: () => Promise<any>) => fn()) };
  const eventEmitter = { emit: vi.fn() };
  const queue = { add: vi.fn() };
  const engineCommands = {};
  const realtime = { emitOutgoingMessage: vi.fn() };
  const svc = new MessagesService(engineManager as any, sendGate as any, eventEmitter as any, queue as any, engineCommands as any, realtime as any);
  return { svc, engine, engineManager, sendGate, eventEmitter, realtime };
}

describe('MessagesService.deliverQueued', () => {
  beforeEach(() => {
    vi.mocked(prisma.message.update).mockReset().mockResolvedValue({} as any);
    vi.mocked(prisma.$executeRaw).mockReset().mockResolvedValue(1 as any);
    // deliverQueued reads the persisted lane to gate cold vs service.
    vi.mocked(prisma.message.findUnique).mockReset().mockResolvedValue({ lane: null } as any);
  });

  it('sends through the gate and marks the message sent + emits message.sent', async () => {
    const { svc, engine, eventEmitter } = makeService();
    await svc.deliverQueued(JOB, false);

    expect(engine.sendText).toHaveBeenCalledWith('628111@s.whatsapp.net', 'hello', { quotedMessageId: undefined });
    expect(prisma.message.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'm1' }, data: expect.objectContaining({ status: 'sent', messageId: 'wa-123' }) }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.SENT, expect.objectContaining({ messageId: 'm1', waMessageId: 'wa-123' }));
  });

  it('throws (to retry) when the profile is not connected and it is not the last attempt', async () => {
    const { svc } = makeService({ engine: null });
    await expect(svc.deliverQueued(JOB, false)).rejects.toThrow(/not connected/);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('marks failed (no throw) when not connected on the last attempt', async () => {
    const { svc, eventEmitter } = makeService({ engine: null });
    await expect(svc.deliverQueued(JOB, true)).resolves.toBeUndefined();
    expect(prisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"code":"PROFILE_DISCONNECTED"'), 'm1');
    expect(eventEmitter.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.FAILED, expect.objectContaining({ messageId: 'm1', error: 'Profile not connected', code: 'PROFILE_DISCONNECTED' }));
  });

  it('marks failed without retry on a daily-limit 429 (permanent)', async () => {
    const gate = {
      executeWithGate: vi.fn().mockRejectedValue(
        new HttpException({ error: 'DAILY_LIMIT_REACHED' }, HttpStatus.TOO_MANY_REQUESTS),
      ),
    };
    const { svc, eventEmitter } = makeService({ gate });
    await expect(svc.deliverQueued(JOB, false)).resolves.toBeUndefined(); // not last attempt, but still no retry
    expect(prisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"code":"DAILY_LIMIT_REACHED"'), 'm1');
    expect(eventEmitter.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.FAILED, expect.objectContaining({ error: 'DAILY_LIMIT_REACHED', code: 'DAILY_LIMIT_REACHED' }));
  });

  it('marks failed without retry on a SEND_TIMEOUT 504, as the engine may still deliver it', async () => {
    const gate = {
      executeWithGate: vi.fn().mockRejectedValue(
        new HttpException({ error: 'SEND_TIMEOUT' }, HttpStatus.GATEWAY_TIMEOUT),
      ),
    };
    const { svc, eventEmitter } = makeService({ gate });
    await expect(svc.deliverQueued(JOB, false)).resolves.toBeUndefined(); // a retry could send it twice
    expect(prisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"code":"SEND_TIMEOUT"'), 'm1');
    expect(eventEmitter.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.FAILED, expect.objectContaining({ error: 'SEND_TIMEOUT', code: 'SEND_TIMEOUT' }));
  });

  it('marks failed, not sent, when the engine answers { success: false }', async () => {
    const engine = { sendText: vi.fn().mockResolvedValue({ success: false, error: 'Client not ready' }) };
    const { svc, eventEmitter } = makeService({ engine });
    await expect(svc.deliverQueued(JOB, false)).resolves.toBeUndefined(); // no retry: the error may be ambiguous
    expect(prisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"reason":"Client not ready"'), 'm1');
    expect(eventEmitter.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.FAILED, expect.objectContaining({ error: 'Client not ready', code: 'ENGINE_ERROR' }));
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(AppEvents.MESSAGE.SENT, expect.anything());
  });

  it('rethrows a transient error when not the last attempt (BullMQ retries)', async () => {
    const gate = { executeWithGate: vi.fn().mockRejectedValue(new Error('engine boom')) };
    const { svc } = makeService({ gate });
    await expect(svc.deliverQueued(JOB, false)).rejects.toThrow('engine boom');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('marks failed on a transient error on the last attempt', async () => {
    const gate = { executeWithGate: vi.fn().mockRejectedValue(new Error('engine boom')) };
    const { svc, eventEmitter } = makeService({ gate });
    await expect(svc.deliverQueued(JOB, true)).resolves.toBeUndefined();
    expect(prisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"reason":"engine boom"'), 'm1');
    expect(eventEmitter.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.FAILED, expect.objectContaining({ error: 'engine boom', code: 'ENGINE_ERROR' }));
  });
});
