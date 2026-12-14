// The send of an outgoing message (@multiwa/engine-runtime's outbound-send.ts), which the API and the worker share.
// - storeOutgoingMessage stores it as pending, in its conversation and lane.
// - sendNow sends it at once: the API without DURABLE_SEND, the worker's automation replies. A message it does not send
//   is failed, in its row and by message.failed, and its reason is logged: a send that leaves no trace has happened
//   before (2026-09-20, ~7 % of sends failed with no log line at all).
// - deliverQueuedSend delivers it from the queue: the API with DURABLE_SEND=true, the worker with ENGINE_HOST=worker. A
//   send that went out is marked sent; what a retry cannot mend (an engine failure, a daily limit, a media URL refused,
//   a timeout) fails it at once; anything else throws, so BullMQ tries again, until the last attempt fails it. It is
//   claimed, queued to pending, right before the engine call: a run that finds it pending (its process stopped during
//   the send, and BullMQ ran the stalled job again) fails it instead of sending it twice.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpException, HttpStatus, Logger } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    conversation: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    message: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
    profile: { findMany: vi.fn() },
    $executeRaw: vi.fn(),
  },
}));

import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { prisma } from '@multiwa/database';
import { AppEvents } from '@multiwa/core';
import {
  deliverQueuedSend,
  failInterruptedSends,
  setHostingEngines,
  INTERRUPTED_SEND_EVENT_WINDOW_MS,
  INTERRUPTED_SEND_MS,
  inboundMediaStore,
  resetInboundMediaStore,
  sendNow,
  storeOutgoingMessage,
  type OutboundSendJob,
  type StoredSend,
} from '@multiwa/engine-runtime';

const JOB: OutboundSendJob = { messageDbId: 'm1', profileId: 'p1', to: '628123@s.whatsapp.net', type: 'text', content: { text: 'Hi' } };

function deps(engine: unknown = { sendText: vi.fn().mockResolvedValue({ success: true, messageId: 'wa-1' }) }) {
  const sendGate = { executeWithGate: vi.fn((_profileId: string, send: () => Promise<unknown>) => send()) };
  const events = { emit: vi.fn() };
  const realtime = { emitOutgoingMessage: vi.fn() };
  return { engines: { getEngine: vi.fn().mockReturnValue(engine) }, sendGate: sendGate as any, events, realtime };
}
// The failure markSendFailed writes to the row: the raw UPDATE's parameters carry it as JSON.
const failureWritten = () => JSON.parse(String(vi.mocked(prisma.$executeRaw).mock.lastCall?.[1])).failure;
// Its statement, with ? for each parameter.
const statementWritten = () => (vi.mocked(prisma.$executeRaw).mock.lastCall?.[0] as TemplateStringsArray).join('?');
const failedEvent = (d: ReturnType<typeof deps>) => d.events.emit.mock.calls.find(([event]) => event === AppEvents.MESSAGE.FAILED)?.[1];

beforeEach(() => {
  vi.mocked(prisma.message.findUnique).mockReset().mockResolvedValue({ lane: 'cold' } as any);
  vi.mocked(prisma.message.findMany).mockReset().mockResolvedValue([]);
  vi.mocked(prisma.message.update).mockReset().mockResolvedValue({} as any);
  vi.mocked(prisma.message.updateMany).mockReset().mockResolvedValue({ count: 1 });
  vi.mocked(prisma.$executeRaw).mockReset().mockResolvedValue(1 as any);
});
const claim = { where: { id: 'm1', status: 'queued' }, data: { status: 'pending' } };

describe('deliverQueuedSend', () => {
  it('sends through the gate in the lane stored at enqueue, marks the row sent and emits message.sent', async () => {
    const d = deps();
    await deliverQueuedSend(d, JOB, false);
    expect(d.sendGate.executeWithGate).toHaveBeenCalledWith('p1', expect.any(Function), JOB.to, true, 'Hi');
    expect(prisma.message.updateMany).toHaveBeenCalledWith(claim);
    expect(prisma.message.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { messageId: 'wa-1', status: 'sent' } });
    expect(d.events.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.SENT, { profileId: 'p1', messageId: 'm1', waMessageId: 'wa-1', to: JOB.to, type: 'text' });
  });

  // A message is stored once per profile. A chat sync that read the chat between the send and this row taking the
  // WhatsApp id stored a copy under it: the copy gives way, and the send is not tried (and sent) again.
  it('marks it sent when a chat sync stored a copy under its WhatsApp id meanwhile: the copy gives way', async () => {
    const d = deps();
    vi.mocked(prisma.message.update)
      .mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }))
      .mockResolvedValueOnce({} as any);
    vi.mocked(prisma.message.deleteMany).mockResolvedValue({ count: 1 });
    await expect(deliverQueuedSend(d, JOB, false)).resolves.toBeUndefined();
    expect(prisma.message.deleteMany).toHaveBeenCalledWith({ where: { profileId: 'p1', messageId: 'wa-1', NOT: { id: 'm1' } } });
    expect(vi.mocked(prisma.message.update).mock.calls).toEqual([
      [{ where: { id: 'm1' }, data: { messageId: 'wa-1', status: 'sent' } }],
      [{ where: { id: 'm1' }, data: { messageId: 'wa-1', status: 'sent' } }],
    ]);
    expect(d.engines.getEngine('p1').sendText).toHaveBeenCalledOnce();
    expect(d.events.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.SENT, expect.objectContaining({ messageId: 'm1', waMessageId: 'wa-1' }));
  });

  // A message this number sent is read from the engine too (handleInboundMessage). A send slower than its wait has its
  // echo stored first, media and all: that copy gives way the same, and the media it kept goes with it.
  it("drops the engine's echo of the send, stored first, with the media it kept", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'echo-'));
    vi.stubEnv('STORAGE_PATH', dir);
    resetInboundMediaStore();
    try {
      await (await inboundMediaStore())!.put('inbound/p1/echo.jpg', Buffer.from('x'), 'image/jpeg');
      expect(existsSync(join(dir, 'inbound/p1/echo.jpg'))).toBe(true);
      vi.mocked(prisma.message.update)
        .mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }))
        .mockResolvedValueOnce({} as any);
      vi.mocked(prisma.message.findMany).mockResolvedValueOnce([{ content: { mediaKey: 'inbound/p1/echo.jpg' } }] as any);
      vi.mocked(prisma.message.deleteMany).mockResolvedValue({ count: 1 });

      await deliverQueuedSend(deps(), JOB, false);

      const copies = { profileId: 'p1', messageId: 'wa-1', NOT: { id: 'm1' } };
      expect(prisma.message.findMany).toHaveBeenCalledWith({ where: copies, select: { content: true } });
      expect(prisma.message.deleteMany).toHaveBeenCalledWith({ where: copies });
      expect(existsSync(join(dir, 'inbound/p1/echo.jpg'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      resetInboundMediaStore();
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('queues it again when the engine throws, so that the next attempt claims and sends it', async () => {
    const d = deps({ sendText: vi.fn().mockRejectedValue(new Error('socket hang up')) });
    await expect(deliverQueuedSend(d, JOB, false)).rejects.toThrow('socket hang up');
    expect(vi.mocked(prisma.message.updateMany).mock.calls).toEqual([
      [claim],
      [{ where: { id: 'm1', status: 'pending' }, data: { status: 'queued' } }],
    ]);
  });

  it('fails a message left pending by a run that stopped during the send, and does not send it twice', async () => {
    const engine = { sendText: vi.fn() };
    const d = deps(engine);
    vi.mocked(prisma.message.updateMany).mockResolvedValue({ count: 0 });
    await deliverQueuedSend(d, JOB, false);
    expect(engine.sendText).not.toHaveBeenCalled();
    expect(failureWritten()).toMatchObject({ code: 'SEND_INTERRUPTED' });
    // Only while it is still pending: the sweep of interrupted sends may have failed it first.
    expect(statementWritten()).toContain("WHERE id = ? AND status = 'pending'");
    expect(failedEvent(d)).toEqual({ profileId: 'p1', messageId: 'm1', to: JOB.to, type: 'text', error: 'SEND_INTERRUPTED', code: 'SEND_INTERRUPTED' });
    expect(d.realtime.emitOutgoingMessage).toHaveBeenCalledTimes(1);
  });

  it('leaves a message an earlier run or the sweep settled, or that is gone, as it is, unsent', async () => {
    const engine = { sendText: vi.fn() };
    const d = deps(engine);
    vi.mocked(prisma.message.updateMany).mockResolvedValue({ count: 0 });
    vi.mocked(prisma.$executeRaw).mockResolvedValue(0 as any); // no pending row to fail
    await deliverQueuedSend(d, JOB, false);
    expect(engine.sendText).not.toHaveBeenCalled();
    expect(d.events.emit).not.toHaveBeenCalled();
    expect(d.realtime.emitOutgoingMessage).not.toHaveBeenCalled();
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

describe('storeOutgoingMessage', () => {
  beforeEach(() => {
    vi.mocked(prisma.conversation.findFirst).mockReset().mockResolvedValue({ id: 'c1' } as any);
    vi.mocked(prisma.conversation.create).mockReset().mockResolvedValue({ id: 'c2' } as any);
    vi.mocked(prisma.conversation.update).mockReset().mockResolvedValue({} as any);
    vi.mocked(prisma.message.create).mockReset().mockResolvedValue({ id: 'm1' } as any);
  });

  it("stores it as pending, in its lane, in the chat's conversation, and moves the conversation up", async () => {
    await expect(
      storeOutgoingMessage({ id: 'p1', phoneNumber: '628999' }, JOB.to, '628123', 'text', { text: 'Hi' }, true, 'wa-quoted'),
    ).resolves.toEqual({ conversation: { id: 'c1' }, message: { id: 'm1' } });

    expect(prisma.conversation.create).not.toHaveBeenCalled();
    expect(prisma.message.create).toHaveBeenCalledWith({
      data: {
        profileId: 'p1',
        conversationId: 'c1',
        messageId: expect.stringMatching(/^pending_/),
        direction: 'outgoing',
        senderJid: '628999',
        type: 'text',
        content: { text: 'Hi' },
        status: 'pending',
        lane: 'cold',
        timestamp: expect.any(Date),
        quotedMessageId: 'wa-quoted',
      },
    });
    expect(prisma.conversation.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { lastMessageAt: expect.any(Date) } });
  });

  it('makes the conversation on the first send to a chat: a group for a group JID', async () => {
    vi.mocked(prisma.conversation.findFirst).mockResolvedValue(null);

    await storeOutgoingMessage({ id: 'p1', phoneNumber: null }, '120363012345678901@g.us', 'Support team', 'text', { text: 'Hi' }, false);

    expect(prisma.conversation.create).toHaveBeenCalledWith({
      data: { profileId: 'p1', jid: '120363012345678901@g.us', name: 'Support team', type: 'group' },
    });
    expect(prisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ conversationId: 'c2', senderJid: 'unknown', lane: 'service' }),
    });
  });
});

describe('sendNow', () => {
  const SEND: StoredSend = { messageDbId: 'm1', profileId: 'p1', conversationId: 'c1', jid: JOB.to, type: 'text', content: { text: 'Hi' }, isCold: false };
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('sends through the gate in its lane, marks the row sent and emits message.sent with the conversation', async () => {
    const d = deps();

    await expect(sendNow(d, SEND)).resolves.toEqual({ sent: true, waMessageId: 'wa-1' });

    expect(d.sendGate.executeWithGate).toHaveBeenCalledWith('p1', expect.any(Function), JOB.to, false, 'Hi', undefined);
    expect(prisma.message.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { messageId: 'wa-1', status: 'sent' } });
    expect(d.events.emit).toHaveBeenCalledWith(AppEvents.MESSAGE.SENT, {
      profileId: 'p1', messageId: 'm1', waMessageId: 'wa-1', to: JOB.to, type: 'text', conversationId: 'c1',
    });
  });

  it('bounds the wait at the gate of a send its caller waits for', async () => {
    const d = deps();
    await sendNow(d, { ...SEND, maxWaitMs: 60_000 });
    expect(d.sendGate.executeWithGate).toHaveBeenCalledWith('p1', expect.any(Function), JOB.to, false, 'Hi', 60_000);
  });

  it('marks it sent when a chat sync stored a copy under its WhatsApp id meanwhile, and keeps any other error', async () => {
    const d = deps();
    const copy = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    vi.mocked(prisma.message.update).mockRejectedValueOnce(copy()).mockResolvedValueOnce({} as any);
    vi.mocked(prisma.message.deleteMany).mockResolvedValue({ count: 1 });
    await expect(sendNow(d, SEND)).resolves.toEqual({ sent: true, waMessageId: 'wa-1' });
    expect(prisma.message.deleteMany).toHaveBeenCalledWith({ where: { profileId: 'p1', messageId: 'wa-1', NOT: { id: 'm1' } } });

    vi.mocked(prisma.message.deleteMany).mockClear();
    vi.mocked(prisma.message.update).mockRejectedValueOnce(new Error('Connection terminated'));
    await expect(sendNow(deps(), SEND)).rejects.toThrow('Connection terminated');
    vi.mocked(prisma.message.update).mockRejectedValueOnce(copy());
    await expect(sendNow(deps({ sendText: vi.fn().mockResolvedValue({ success: true }) }), SEND)).rejects.toThrow('Unique constraint failed');
    expect(prisma.message.deleteMany).not.toHaveBeenCalled();
  });

  it('marks a send sent when the engine names no message id, as the queued send does', async () => {
    const d = deps({ sendText: vi.fn().mockResolvedValue({ success: true }) });

    await expect(sendNow(d, SEND)).resolves.toEqual({ sent: true, waMessageId: undefined });

    expect(prisma.message.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { status: 'sent' } });
  });

  it('fails a send through a disconnected profile before the gate, logging ids only', async () => {
    const d = deps(null);

    await expect(sendNow(d, SEND)).resolves.toEqual({ sent: false, code: 'PROFILE_DISCONNECTED', error: 'Profile not connected' });

    expect(d.sendGate.executeWithGate).not.toHaveBeenCalled();
    expect(failureWritten()).toMatchObject({ code: 'PROFILE_DISCONNECTED' });
    expect(failedEvent(d)).toEqual({
      profileId: 'p1', messageId: 'm1', to: JOB.to, type: 'text', conversationId: 'c1', error: 'Profile not connected', code: 'PROFILE_DISCONNECTED',
    });
    expect(warn).toHaveBeenCalledWith('Profile p1 is not connected; message m1 marked failed');
  });

  it('fails a send the engine refuses, and logs why', async () => {
    const d = deps({ sendText: vi.fn().mockResolvedValue({ success: false, error: 'Client not ready' }) });

    await expect(sendNow(d, SEND)).resolves.toEqual({ sent: false, code: 'ENGINE_ERROR', error: 'Client not ready' });

    expect(failureWritten()).toMatchObject({ code: 'ENGINE_ERROR', reason: 'Client not ready' });
    expect(d.events.emit).not.toHaveBeenCalledWith(AppEvents.MESSAGE.SENT, expect.anything());
    expect(warn).toHaveBeenCalledWith('Engine reported send failure for m1: Client not ready');
  });

  // Once, the API rethrew a send-gate rejection before its log line, and the one failure operators most need to see
  // left no trace. The caller rethrows the rejection sendNow hands back, after sendNow has logged it.
  it('logs a send-gate rejection with its whole body, fails the row, and hands the rejection back', async () => {
    const d = deps();
    const rejection = new HttpException({ error: 'DAILY_LIMIT_REACHED', limit: 100, count: 100 }, HttpStatus.TOO_MANY_REQUESTS);
    d.sendGate.executeWithGate.mockRejectedValue(rejection);

    const outcome = await sendNow(d, SEND);

    expect(outcome).toMatchObject({ sent: false, code: 'DAILY_LIMIT_REACHED' });
    expect(outcome).toHaveProperty('thrown', rejection);
    expect(failureWritten()).toMatchObject({ code: 'DAILY_LIMIT_REACHED' });
    expect(failedEvent(d)).toMatchObject({ conversationId: 'c1', code: 'DAILY_LIMIT_REACHED' });
    expect(warn).toHaveBeenCalledWith('Send gate rejected message m1: {"error":"DAILY_LIMIT_REACHED","limit":100,"count":100}');
  });

  it('logs an error the engine throws, and fails the row', async () => {
    const d = deps();
    d.sendGate.executeWithGate.mockRejectedValue(new Error('Protocol error (Runtime.callFunctionOn): Target closed.'));

    await expect(sendNow(d, SEND)).resolves.toMatchObject({ sent: false, code: 'ENGINE_ERROR', error: 'Protocol error (Runtime.callFunctionOn): Target closed.' });

    expect(failureWritten()).toMatchObject({ code: 'ENGINE_ERROR' });
    expect(error).toHaveBeenCalledWith('Failed to send message m1: Protocol error (Runtime.callFunctionOn): Target closed.');
  });
});

// A send that settled reaches the profile's open chats as message:outgoing, whatever sent it: the dashboard showed what
// went out only after a reload, and a queued send's Sent mark never moved on.
describe('a settled send, live in the open chats', () => {
  const SEND: StoredSend = { messageDbId: 'm1', profileId: 'p1', conversationId: 'c1', jid: JOB.to, type: 'text', content: { text: 'Hi' }, isCold: false };
  const SENT_ROW = { id: 'm1', profileId: 'p1', conversationId: 'c1', messageId: 'wa-1', direction: 'outgoing', status: 'sent', content: { text: 'Hi' } };
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.mocked(prisma.message.update).mockResolvedValue(SENT_ROW as any);
  });
  afterEach(() => vi.restoreAllMocks());

  it('a sent message goes out as its stored row, with the WhatsApp id that later acks name', async () => {
    const now = deps();
    await sendNow(now, SEND);
    expect(now.realtime.emitOutgoingMessage).toHaveBeenCalledExactlyOnceWith('p1', SENT_ROW);

    const queued = deps();
    await deliverQueuedSend(queued, JOB, false);
    expect(queued.realtime.emitOutgoingMessage).toHaveBeenCalledExactlyOnceWith('p1', SENT_ROW);
  });

  it('a failed one goes out as its row read again, which says why', async () => {
    const failed = { ...SENT_ROW, messageId: 'pending_1', status: 'failed', metadata: { failure: { code: 'ENGINE_ERROR', reason: 'client not ready' } } };
    vi.mocked(prisma.message.findUnique).mockResolvedValue(failed as any);
    const refused = () => deps({ sendText: vi.fn().mockResolvedValue({ success: false, error: 'client not ready' }) });

    const now = refused();
    await sendNow(now, SEND);
    expect(prisma.message.findUnique).toHaveBeenCalledWith({ where: { id: 'm1' } });
    expect(now.realtime.emitOutgoingMessage).toHaveBeenCalledExactlyOnceWith('p1', failed);

    const queued = refused();
    await deliverQueuedSend(queued, JOB, false);
    expect(queued.realtime.emitOutgoingMessage).toHaveBeenCalledExactlyOnceWith('p1', failed);
  });

  it('a queued send that will be tried again has not settled: it goes out once, when the last attempt fails it', async () => {
    const d = deps({ sendText: vi.fn().mockRejectedValue(new Error('socket hang up')) });
    await expect(deliverQueuedSend(d, JOB, false)).rejects.toThrow('socket hang up');
    expect(d.realtime.emitOutgoingMessage).not.toHaveBeenCalled();

    await deliverQueuedSend(d, JOB, true);
    expect(d.realtime.emitOutgoingMessage).toHaveBeenCalledTimes(1);
  });

  it('never fails the send: a queued message is not sent again when the live update or its read fails', async () => {
    const d = deps();
    d.realtime.emitOutgoingMessage.mockImplementation(() => {
      throw new Error('socket.io down');
    });
    await expect(deliverQueuedSend(d, JOB, false)).resolves.toBeUndefined(); // no throw: BullMQ does not try it again
    await expect(sendNow(d, SEND)).resolves.toEqual({ sent: true, waMessageId: 'wa-1' });
    expect(warn).toHaveBeenCalledWith('Message m1 not shown live: socket.io down');

    vi.mocked(prisma.message.findUnique).mockRejectedValue(new Error('db gone'));
    const refused = deps({ sendText: vi.fn().mockResolvedValue({ success: false, error: 'client not ready' }) });
    await expect(sendNow(refused, SEND)).resolves.toMatchObject({ sent: false, code: 'ENGINE_ERROR' });
    expect(warn).toHaveBeenCalledWith('Message m1 not shown live: db gone');
  });
});

// A send is stored pending, then sent. A server that stops in the middle of it left the message pending for good: the
// process that hosts the engines fails it as SEND_INTERRUPTED, at start and each minute, without sending it again.
describe('failInterruptedSends', () => {
  const NOW = new Date('2026-12-14T08:00:00Z');
  const STUCK = { id: 'm9', profileId: 'p1', conversationId: 'c1', type: 'text', conversation: { jid: JOB.to } };

  beforeEach(() => {
    vi.mocked(prisma.profile.findMany).mockReset().mockResolvedValue([{ id: 'p1' }, { id: 'p2' }] as any);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    setHostingEngines(true); // the engine manager sets it once it holds the engine host lock
  });
  afterEach(() => {
    setHostingEngines(false);
    vi.restoreAllMocks();
  });

  it('fails nothing in a process that waits for the engine host lock: the sends live in the other one are not its', async () => {
    setHostingEngines(false);
    vi.mocked(prisma.message.findMany).mockClear();
    vi.mocked(prisma.$executeRaw).mockClear();
    await expect(failInterruptedSends(deps(), NOW)).resolves.toBe(0);
    expect(prisma.profile.findMany).not.toHaveBeenCalled();
    expect(prisma.message.findMany).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("fails each outgoing send its server left pending, as failSend does, and leaves queued and acked rows", async () => {
    vi.mocked(prisma.message.findMany).mockResolvedValue([STUCK] as any);
    vi.mocked(prisma.$executeRaw).mockResolvedValueOnce(0 as any).mockResolvedValueOnce(0 as any); // none older than the window
    const d = deps();

    await expect(failInterruptedSends(d, NOW)).resolves.toBe(1);

    expect(prisma.message.findMany).toHaveBeenCalledWith({
      where: {
        profileId: { in: ['p1', 'p2'] },
        status: 'pending',
        direction: 'outgoing',
        messageId: { startsWith: 'pending_' },
        createdAt: { lt: new Date(NOW.getTime() - INTERRUPTED_SEND_MS), gte: new Date(NOW.getTime() - INTERRUPTED_SEND_EVENT_WINDOW_MS) },
        id: { notIn: [] },
      },
      select: { id: true, profileId: true, conversationId: true, type: true, conversation: { select: { jid: true } } },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    expect(failureWritten()).toMatchObject({ code: 'SEND_INTERRUPTED' });
    expect(statementWritten()).toContain("WHERE id = ? AND status = 'pending'");
    expect(failedEvent(d)).toEqual({ profileId: 'p1', messageId: 'm9', to: JOB.to, type: 'text', conversationId: 'c1', error: 'SEND_INTERRUPTED', code: 'SEND_INTERRUPTED' });
    expect(prisma.message.findUnique).toHaveBeenCalledWith({ where: { id: 'm9' } });
    expect(d.realtime.emitOutgoingMessage).toHaveBeenCalledTimes(1);
  });

  // Rows a server left pending long before this release counted them: a webhook about a send from days ago would only
  // mislead, and the first sweep must not announce each.
  it('fails the sends left pending for over an hour at once, profile by profile, announcing none', async () => {
    vi.mocked(prisma.message.findMany).mockResolvedValue([]);
    vi.mocked(prisma.$executeRaw).mockResolvedValueOnce(3 as any).mockResolvedValueOnce(0 as any);
    const d = deps();

    await expect(failInterruptedSends(d, NOW)).resolves.toBe(3);

    const calls = vi.mocked(prisma.$executeRaw).mock.calls;
    expect(calls).toHaveLength(2);
    for (const [i, profileId] of ['p1', 'p2'].entries()) {
      const [sql, patch, ...params] = calls[i] as [TemplateStringsArray, string, ...unknown[]];
      expect(sql.join('?')).toContain(
        `WHERE "profileId" = ? AND status = 'pending' AND direction = 'outgoing' AND starts_with("messageId", 'pending_') AND "createdAt" < ? AND id <> ALL(?::text[])`,
      );
      expect(JSON.parse(patch).failure).toMatchObject({ code: 'SEND_INTERRUPTED' });
      expect(params).toEqual([profileId, new Date(NOW.getTime() - INTERRUPTED_SEND_EVENT_WINDOW_MS), []]);
    }
    expect(d.events.emit).not.toHaveBeenCalled();
    expect(d.realtime.emitOutgoingMessage).not.toHaveBeenCalled();
  });

  it('announces nothing for a row settled since it was read', async () => {
    vi.mocked(prisma.message.findMany).mockResolvedValue([STUCK] as any);
    vi.mocked(prisma.$executeRaw).mockResolvedValue(0 as any);
    const d = deps();
    await expect(failInterruptedSends(d, NOW)).resolves.toBe(0);
    expect(d.events.emit).not.toHaveBeenCalled();
    expect(d.realtime.emitOutgoingMessage).not.toHaveBeenCalled();
  });

  // An automation reply waits at the gate behind every earlier send of its profile, and a queued send can be claimed
  // long after it was stored: however old, a send this process is still on is left alone.
  it('leaves the sends this process is still on, now or queued, and takes them in again once they settled', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const d = deps();
    d.sendGate.executeWithGate.mockImplementation(async (_p: string, send: () => Promise<unknown>) => {
      await held;
      return send();
    });
    const SEND: StoredSend = { messageDbId: 'm-now', profileId: 'p1', conversationId: 'c1', jid: JOB.to, type: 'text', content: { text: 'Hi' }, isCold: false };
    const sending = Promise.all([sendNow(d, SEND), deliverQueuedSend(d, { ...JOB, messageDbId: 'm-queued' }, false)]);
    await new Promise((resolve) => setImmediate(resolve));

    await failInterruptedSends(deps(), NOW);
    expect(vi.mocked(prisma.message.findMany).mock.lastCall?.[0]?.where?.id).toEqual({ notIn: ['m-now', 'm-queued'] });
    // The sweep of sends over an hour old leaves them too: behind sends that each time out, one can wait that long.
    const stale = vi.mocked(prisma.$executeRaw).mock.lastCall ?? [];
    expect(stale[stale.length - 1]).toEqual(['m-now', 'm-queued']);

    release();
    await sending;
    await failInterruptedSends(deps(), NOW);
    expect(vi.mocked(prisma.message.findMany).mock.lastCall?.[0]?.where?.id).toEqual({ notIn: [] });
  });
});
