// The queued send (@multiwa/engine-runtime's deliverQueuedSend), which the API runs with DURABLE_SEND=true and the
// worker with ENGINE_HOST=worker. A send that went out is marked sent; what a retry cannot mend (an engine failure, a
// daily limit, a media URL refused, a timeout) fails it at once; anything else throws, so BullMQ tries again, until the
// last attempt fails it.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException, HttpStatus } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: { message: { findUnique: vi.fn(), update: vi.fn() }, $executeRaw: vi.fn() },
}));

import { prisma } from '@multiwa/database';
import { AppEvents } from '@multiwa/core';
import { deliverQueuedSend, type OutboundSendJob } from '@multiwa/engine-runtime';

const JOB: OutboundSendJob = { messageDbId: 'm1', profileId: 'p1', to: '628123@s.whatsapp.net', type: 'text', content: { text: 'Hi' } };

function deps(engine: unknown = { sendText: vi.fn().mockResolvedValue({ success: true, messageId: 'wa-1' }) }) {
  const sendGate = { executeWithGate: vi.fn((_profileId: string, send: () => Promise<unknown>) => send()) };
  const events = { emit: vi.fn() };
  return { engines: { getEngine: vi.fn().mockReturnValue(engine) }, sendGate: sendGate as any, events };
}
// The failure markSendFailed writes to the row: the raw UPDATE's parameters carry it as JSON.
const failureWritten = () => JSON.parse(String(vi.mocked(prisma.$executeRaw).mock.calls.at(-1)?.[1])).failure;
const failedEvent = (d: ReturnType<typeof deps>) => d.events.emit.mock.calls.find(([event]) => event === AppEvents.MESSAGE.FAILED)?.[1];

beforeEach(() => {
  vi.mocked(prisma.message.findUnique).mockReset().mockResolvedValue({ lane: 'cold' } as any);
  vi.mocked(prisma.message.update).mockReset().mockResolvedValue({} as any);
  vi.mocked(prisma.$executeRaw).mockReset().mockResolvedValue(1 as any);
});

describe('deliverQueuedSend', () => {
  it('sends through the gate in the lane stored at enqueue, marks the row sent and emits message.sent', async () => {
    const d = deps();
    await deliverQueuedSend(d, JOB, false);
    expect(d.sendGate.executeWithGate).toHaveBeenCalledWith('p1', expect.any(Function), JOB.to, true, 'Hi');
    expect(prisma.message.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { messageId: 'wa-1', status: 'sent' } });
    expect(d.events.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.SENT, { profileId: 'p1', messageId: 'm1', waMessageId: 'wa-1', to: JOB.to, type: 'text' });
  });

  it('fails a send the engine refuses, without a retry: the engine may have sent it anyway', async () => {
    const d = deps({ sendText: vi.fn().mockResolvedValue({ success: false, error: 'client not ready' }) });
    await deliverQueuedSend(d, JOB, false);
    expect(failureWritten()).toMatchObject({ code: 'ENGINE_ERROR' });
    expect(failedEvent(d)).toEqual({ profileId: 'p1', messageId: 'm1', to: JOB.to, type: 'text', error: 'client not ready', code: 'ENGINE_ERROR' });
    expect(d.events.emit).not.toHaveBeenCalledWith(AppEvents.MESSAGE.SENT, expect.anything());
  });

  it.each([
    [HttpStatus.TOO_MANY_REQUESTS, { error: 'DAILY_LIMIT_REACHED' }, 'DAILY_LIMIT_REACHED'],
    [HttpStatus.BAD_REQUEST, 'media URL refused', 'media URL refused'],
    [HttpStatus.GATEWAY_TIMEOUT, { error: 'SEND_TIMEOUT' }, 'SEND_TIMEOUT'],
  ])('fails a %s at once, on any attempt: a retry would be refused again, or send twice', async (status, body, error) => {
    const d = deps();
    d.sendGate.executeWithGate.mockRejectedValue(new HttpException(body, status));
    await expect(deliverQueuedSend(d, JOB, false)).resolves.toBeUndefined();
    expect(failedEvent(d)).toMatchObject({ messageId: 'm1', error });
  });

  it('throws on any other error so BullMQ tries again, and fails it on the last attempt', async () => {
    const d = deps();
    d.sendGate.executeWithGate.mockRejectedValue(new Error('socket hang up'));
    await expect(deliverQueuedSend(d, JOB, false)).rejects.toThrow('socket hang up');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    await deliverQueuedSend(d, JOB, true);
    expect(failedEvent(d)).toMatchObject({ messageId: 'm1', error: 'socket hang up' });
  });

  it('waits for a profile that is not connected, and fails the send on the last attempt', async () => {
    const d = deps(null);
    await expect(deliverQueuedSend(d, JOB, false)).rejects.toThrow('Profile p1 not connected');
    await deliverQueuedSend(d, JOB, true);
    expect(failureWritten()).toMatchObject({ code: 'PROFILE_DISCONNECTED' });
    expect(failedEvent(d)).toMatchObject({ error: 'Profile not connected', code: 'PROFILE_DISCONNECTED' });
    expect(d.sendGate.executeWithGate).not.toHaveBeenCalled();
  });
});
