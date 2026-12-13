// Bulk batches: what each message becomes, and whose a batch is. A batch id is the caller's to choose, so each profile
// keeps its own; a running loop answers to its own batch; a cancel made while a message is sent keeps the counts true.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException, HttpStatus, type HttpException as HttpError } from '@nestjs/common';

const db = vi.hoisted(() => ({ profile: { findUnique: vi.fn() } }));
vi.mock('@multiwa/database', () => ({ prisma: db }));
vi.mock('../messages/messages.service', () => ({ MessagesService: class {} }));

import { BulkService, FINISHED_BATCH_TTL_MS } from './bulk.service';
import { BulkMessageType, type SendBulkDto } from './dto';

const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpError) => [e.getStatus(), e.message]);
const text = (chatId: string, body = 'hi') => ({ chatId, type: BulkMessageType.TEXT, content: { text: body } });

function setup() {
  const messages = {
    sendText: vi.fn().mockResolvedValue({ success: true, messageId: 'm1', waMessageId: 'wa1' }),
    sendImage: vi.fn().mockResolvedValue({ success: true, messageId: 'm2' }),
    sendVideo: vi.fn().mockResolvedValue({ success: true, messageId: 'm3' }),
    sendAudio: vi.fn().mockResolvedValue({ success: true, messageId: 'm4' }),
    sendDocument: vi.fn().mockResolvedValue({ success: true, messageId: 'm5' }),
  };
  const bulk = new BulkService(messages as never);
  vi.spyOn(bulk as unknown as { sleep: () => Promise<void> }, 'sleep').mockResolvedValue(undefined);
  const send = (dto: Partial<SendBulkDto>) => bulk.sendBulk({ profileId: 'p1', messages: [text('628111')], ...dto } as SendBulkDto);
  const settled = (batchId: string, profileId = 'p1') =>
    vi.waitFor(async () => {
      const batch = await bulk.getBatchStatus(batchId, profileId);
      expect(['completed', 'failed', 'cancelled']).toContain(batch.status);
      return batch;
    });
  return { bulk, messages, send, settled };
}

beforeEach(() => {
  db.profile.findUnique.mockReset().mockResolvedValue({ status: 'connected' });
});

describe('BulkService.sendBulk', () => {
  it('answers with the status URL of GET /api/v1/bulk/batch/:batchId', async () => {
    const { send, settled, messages } = setup();
    const { batchId, statusUrl } = await send({});
    expect(statusUrl).toBe(`/api/v1/bulk/batch/${batchId}`);
    expect((await settled(batchId)).status).toBe('completed');
    expect(messages.sendText).toHaveBeenCalledWith({ profileId: 'p1', to: '628111', text: 'hi' });
  });

  it('asks the database whether the profile is connected, not an engine of its own (none with ENGINE_HOST=worker)', async () => {
    const { send } = setup();
    expect(db.profile.findUnique).not.toHaveBeenCalled();
    await send({});
    expect(db.profile.findUnique).toHaveBeenCalledWith({ where: { id: 'p1' }, select: { status: true } });
    for (const row of [{ status: 'disconnected' }, null]) {
      db.profile.findUnique.mockResolvedValueOnce(row);
      expect(await failure(send({}))).toEqual([404, 'Profile p1 not found or not connected']);
    }
  });

  it('sends each type through MessagesService, with its variables in the text and the caption', async () => {
    const { send, settled, messages } = setup();
    const { batchId } = await send({
      messages: [
        { chatId: 'a', type: BulkMessageType.TEXT, content: { text: 'Hi {name}, {name}! $& stays' }, variables: { name: 'Ada' } },
        { chatId: 'b', type: BulkMessageType.IMAGE, content: { url: 'https://cdn.example.com/a.png', caption: 'For {name}' }, variables: { name: '$1' } },
        { chatId: 'c', type: BulkMessageType.VIDEO, content: { url: 'https://cdn.example.com/a.mp4' } },
        { chatId: 'd', type: BulkMessageType.AUDIO, content: { url: 'https://cdn.example.com/a.mp3' } },
        { chatId: 'e', type: BulkMessageType.DOCUMENT, content: { url: 'https://cdn.example.com/a.pdf' } },
      ],
    });
    const batch = await settled(batchId);
    expect(batch.progress).toEqual({ total: 5, sent: 5, failed: 0, pending: 0, cancelled: 0 });
    expect(batch.results?.[0]).toEqual({ chatId: 'a', status: 'sent', messageId: 'wa1' });
    expect(messages.sendText).toHaveBeenCalledWith({ profileId: 'p1', to: 'a', text: 'Hi Ada, Ada! $& stays' });
    expect(messages.sendImage).toHaveBeenCalledWith({ profileId: 'p1', to: 'b', url: 'https://cdn.example.com/a.png', caption: 'For $1' });
    expect(messages.sendVideo).toHaveBeenCalledWith({ profileId: 'p1', to: 'c', url: 'https://cdn.example.com/a.mp4', caption: undefined });
    expect(messages.sendAudio).toHaveBeenCalledWith({ profileId: 'p1', to: 'd', url: 'https://cdn.example.com/a.mp3' });
    expect(messages.sendDocument).toHaveBeenCalledWith({ profileId: 'p1', to: 'e', url: 'https://cdn.example.com/a.pdf', filename: 'document' });
  });

  it('two profiles may use the same batch id: each reads and cancels its own', async () => {
    const { send, bulk, settled, messages } = setup();
    let release!: () => void;
    messages.sendText.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ success: true, messageId: 'm1' }))));
    await send({ batchId: 'daily', messages: [text('628111'), text('628112')] });
    await send({ profileId: 'p2', batchId: 'daily' });
    expect((await settled('daily', 'p2')).status).toBe('completed');

    await bulk.cancelBatch('daily', 'p1');
    expect((await bulk.getBatchStatus('daily', 'p2')).status).toBe('completed');
    expect(await failure(bulk.getBatchStatus('daily', 'p3'))).toEqual([404, 'Batch daily not found for this profile']);
    release();
    expect((await settled('daily')).status).toBe('cancelled');
    expect((await bulk.listBatches('p2')).map((b) => b.batchId)).toEqual(['daily']);
  });

  it('a batch id still running is refused; a finished one is used again', async () => {
    const { send, settled, messages } = setup();
    let release!: () => void;
    messages.sendText.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ success: true, messageId: 'm1' }))));
    await send({ batchId: 'b1' });
    expect(await failure(send({ batchId: 'b1' }))).toEqual([409, 'Batch b1 is still running']);
    release();
    await settled('b1');
    await expect(send({ batchId: 'b1' })).resolves.toMatchObject({ batchId: 'b1' });
  });

  it('keeps a finished batch for 24 hours', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { send, settled, bulk } = setup();
      await settled((await send({ batchId: 'old' })).batchId);
      vi.setSystemTime(Date.now() + FINISHED_BATCH_TTL_MS - 1000);
      await send({ batchId: 'recent' });
      expect((await bulk.listBatches('p1')).map((b) => b.batchId)).toEqual(['old', 'recent']);
      vi.setSystemTime(Date.now() + 2000);
      await send({ batchId: 'new' });
      expect((await bulk.listBatches('p1')).map((b) => b.batchId)).toEqual(['recent', 'new']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a batch as it runs', () => {
  it('a cancel made while a message is sent: that message counts as sent, the rest as cancelled, and the batch stays cancelled', async () => {
    const { send, bulk, settled, messages } = setup();
    let release!: () => void;
    messages.sendText.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ success: true, messageId: 'm1' }))));
    await send({ batchId: 'b1', messages: [text('628111'), text('628112'), text('628113')] });
    const cancelled = await bulk.cancelBatch('b1', 'p1');
    expect(cancelled.progress).toEqual({ total: 3, sent: 0, failed: 0, pending: 0, cancelled: 3 });
    release();
    const batch = await settled('b1');
    expect(batch.status).toBe('cancelled');
    expect(batch.progress).toEqual({ total: 3, sent: 1, failed: 0, pending: 0, cancelled: 2 });
    expect(batch.results?.map((r) => r.status)).toEqual(['sent', 'cancelled', 'cancelled']);
    expect(messages.sendText).toHaveBeenCalledTimes(1);
  });

  it('a cancel made while the last message is sent: the batch stays cancelled, with that message sent', async () => {
    const { send, bulk, settled, messages } = setup();
    let release!: () => void;
    messages.sendText.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ success: true, messageId: 'm1' }))));
    await send({ batchId: 'b1' });
    await bulk.cancelBatch('b1', 'p1');
    release();
    await vi.waitFor(async () => expect((await bulk.getBatchStatus('b1', 'p1')).progress.sent).toBe(1));
    const batch = await settled('b1');
    expect([batch.status, batch.progress]).toEqual(['cancelled', { total: 1, sent: 1, failed: 0, pending: 0, cancelled: 0 }]);
  });

  it('a cancel made while a send fails that stops the batch: each message counted once, and the batch cancelled', async () => {
    const { send, bulk, settled, messages } = setup();
    let fail!: () => void;
    messages.sendText.mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error('engine gone')))));
    await send({ batchId: 'b1', messages: [text('628111'), text('628112')], options: { stopOnError: true } });
    await bulk.cancelBatch('b1', 'p1');
    fail();
    await vi.waitFor(async () => expect((await bulk.getBatchStatus('b1', 'p1')).progress.failed).toBe(1));
    const batch = await settled('b1');
    expect([batch.status, batch.progress]).toEqual(['cancelled', { total: 2, sent: 0, failed: 1, pending: 0, cancelled: 1 }]);
  });

  it('a failure stops the batch only with stopOnError: the rest cancelled, the batch failed', async () => {
    const { send, settled, messages } = setup();
    messages.sendText.mockResolvedValueOnce({ success: false, error: 'not on WhatsApp' });
    const going = await send({ messages: [text('628111'), text('628112')] });
    expect((await settled(going.batchId)).progress).toMatchObject({ sent: 1, failed: 1 });

    messages.sendText.mockRejectedValueOnce(new Error('engine gone'));
    const stopped = await settled((await send({ messages: [text('628111'), text('628112')], options: { stopOnError: true } })).batchId);
    expect(stopped.status).toBe('failed');
    expect(stopped.progress).toEqual({ total: 2, sent: 0, failed: 1, pending: 0, cancelled: 1 });
    expect(stopped.results?.[0].error).toEqual({ code: 'SEND_FAILED', message: 'engine gone' });
  });

  it('a message of a type MessagesService has no send for fails, and the batch goes on', async () => {
    const { send, settled } = setup();
    const batch = await settled((await send({ messages: [{ chatId: 'a', type: 'sticker' as BulkMessageType, content: {} }, text('628111')] })).batchId);
    expect(batch.results?.[0].error).toEqual({ code: 'SEND_FAILED', message: 'Unknown message type: sticker' });
    expect(batch.progress).toMatchObject({ sent: 1, failed: 1 });
  });

  it("a 429 from the send gate stops the batch, under the gate's own code", async () => {
    const { send, settled, messages } = setup();
    messages.sendText.mockRejectedValueOnce(new HttpException({ error: 'COLD_DAILY_LIMIT_REACHED', lane: 'cold' }, HttpStatus.TOO_MANY_REQUESTS));
    const batch = await settled((await send({ messages: [text('628111'), text('628112')] })).batchId);
    expect(batch.status).toBe('failed');
    expect(batch.results?.[0].error?.code).toBe('COLD_DAILY_LIMIT_REACHED');
    expect(batch.progress).toMatchObject({ failed: 1, cancelled: 1, pending: 0 });

    messages.sendText.mockRejectedValueOnce(new HttpException('Too many', HttpStatus.TOO_MANY_REQUESTS));
    const plain = await settled((await send({})).batchId);
    expect(plain.results?.[0].error?.code).toBe('DAILY_LIMIT_REACHED');
  });

  it('a batch that stops on an error of its own is failed, and the process goes on', async () => {
    const { bulk, send } = setup();
    vi.spyOn(bulk as unknown as { processBatch: () => Promise<void> }, 'processBatch').mockRejectedValue(new Error('boom'));
    const { batchId } = await send({});
    await vi.waitFor(async () => expect((await bulk.getBatchStatus(batchId, 'p1')).status).toBe('failed'));
  });

  it('a finished batch is not cancelled: 400', async () => {
    const { send, bulk, settled, messages } = setup();
    for (const [batchId, setupSend] of [
      ['done', () => undefined],
      ['broken', () => messages.sendText.mockRejectedValueOnce(new Error('x'))],
    ] as const) {
      setupSend();
      await settled((await send({ batchId, options: { stopOnError: true } })).batchId);
    }
    expect(await failure(bulk.cancelBatch('done', 'p1'))).toEqual([400, 'Batch done is already completed']);
    expect(await failure(bulk.cancelBatch('broken', 'p1'))).toEqual([400, 'Batch broken is already failed']);
    expect(await failure(bulk.cancelBatch('done', 'p2'))).toEqual([404, 'Batch done not found for this profile']);
  });

  it("lists a profile's batches without their results", async () => {
    const { send, settled, bulk } = setup();
    await settled((await send({ batchId: 'b1' })).batchId);
    const [summary] = await bulk.listBatches('p1');
    expect(summary).toMatchObject({ batchId: 'b1', status: 'completed' });
    expect(summary).not.toHaveProperty('results');
    expect(await bulk.listBatches('p9')).toEqual([]);
  });
});
