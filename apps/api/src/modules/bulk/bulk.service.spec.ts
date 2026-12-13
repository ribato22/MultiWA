// Bulk batches: what each message becomes, and whose a batch is. A batch id is the caller's to choose, so each profile
// keeps its own; a cancel made while a message is sent keeps the counts true. A batch is a broadcast of its own, sent by
// the broadcast's loop: these run that loop, on a small database in memory, so a batch is seen to outlive the process
// that started it.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException, HttpStatus, type HttpException as HttpError } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

const db = vi.hoisted(() => {
  type Row = Record<string, any>;
  const broadcasts = new Map<string, Row>();
  const recipients: Row[] = [];
  const waIds = new Map<string, string>(); // a message's id → its WhatsApp id
  let ids = 0;
  const unique = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

  // The filters the services use: a value, null, { not }, { lt }, { gte }, { in }, OR, and the profile's batch id.
  const test = (value: any, cond: any): boolean => {
    if (cond === null) return value == null;
    if (typeof cond !== 'object' || cond instanceof Date) return value === cond;
    if ('not' in cond) return !test(value, cond.not);
    if ('lt' in cond) return value != null && value < cond.lt;
    if ('gte' in cond) return value != null && value >= cond.gte;
    if ('in' in cond) return cond.in.includes(value);
    throw new Error(`no such filter: ${JSON.stringify(cond)}`);
  };
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, cond]) =>
      key === 'OR' ? cond.some((w: Row) => matches(row, w)) : key === 'profileId_bulkBatch' ? matches(row, cond) : test(row[key], cond),
    );
  const pick = (row: Row, select?: Row) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row });
  const apply = (row: Row, data: Row) => {
    for (const [key, value] of Object.entries(data)) {
      if (key !== 'recipientResults') row[key] = value;
      else if (recipients.some((r) => r.broadcastId === row.id && r.index === value.create.index)) throw unique();
      else recipients.push({ broadcastId: row.id, messageId: null, failure: null, createdAt: new Date(), ...value.create });
    }
  };
  const all = (where: Row) => [...broadcasts.values()].filter((b) => matches(b, where));

  const prisma = {
    profile: { findUnique: vi.fn() },
    contact: { findFirst: vi.fn() },
    message: {
      findMany: vi.fn(async ({ where }: Row) => where.id.in.filter((id: string) => waIds.has(id)).map((id: string) => ({ id, messageId: waIds.get(id) }))),
    },
    broadcast: {
      create: vi.fn(async ({ data, select }: Row) => {
        if (all({ profileId: data.profileId, bulkBatch: data.bulkBatch ?? '\0' }).length) throw unique();
        const row = { id: `b${++ids}`, cursor: 0, startedAt: null, completedAt: null, bulkBatch: null, createdAt: new Date(), ...data };
        broadcasts.set(row.id, row);
        return pick(row, select);
      }),
      findUnique: vi.fn(async ({ where, select, include }: Row) => {
        const [row] = all(where);
        if (!row) return null;
        return { ...pick(row, select), ...(include?.recipientResults ? { recipientResults: recipients.filter((r) => r.broadcastId === row.id) } : {}) };
      }),
      findMany: vi.fn(async ({ where, select }: Row) =>
        all(where)
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((b) => pick(b, select)),
      ),
      update: vi.fn(async ({ where, data, select }: Row) => {
        const row = broadcasts.get(where.id);
        if (!row) throw Object.assign(new Error('No record'), { code: 'P2025' });
        apply(row, data);
        return pick(row, select);
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const rows = all(where);
        rows.forEach((row) => apply(row, data));
        return { count: rows.length };
      }),
      deleteMany: vi.fn(async ({ where }: Row) => {
        const rows = all(where);
        for (const row of rows) {
          broadcasts.delete(row.id);
          // Its recipients go with it (onDelete: Cascade).
          for (let i = recipients.length - 1; i >= 0; i--) if (recipients[i].broadcastId === row.id) recipients.splice(i, 1);
        }
        return { count: rows.length };
      }),
    },
  };
  return { prisma, broadcasts, recipients, waIds };
});
vi.mock('@multiwa/database', () => ({ prisma: db.prisma }));
vi.mock('../messages/messages.service', () => ({ MessagesService: class {} }));

import { BroadcastService } from '../broadcast/broadcast.service';
import { BulkService, FINISHED_BATCH_TTL_MS } from './bulk.service';
import { BulkMessageType, SendBulkDto } from './dto';

const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpError) => [e.getStatus(), e.message]);
const text = (chatId: string, body = 'hi') => ({ chatId, type: BulkMessageType.TEXT, content: { text: body } });
/** A send that waits for its release, as a send to WhatsApp does. */
const held = () => {
  let release!: (value?: unknown) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise((resolve, reject) => {
    release = (value = { success: true, messageId: 'm1' }) => resolve(value);
    fail = reject;
  });
  return { promise, release, fail };
};

/** An API process: its own services, the database the same. */
function process_(messages = sends()) {
  const broadcasts = new BroadcastService(messages as never);
  vi.spyOn(broadcasts as unknown as { delay: () => Promise<void> }, 'delay').mockResolvedValue(undefined);
  return { bulk: new BulkService(broadcasts), broadcasts, messages };
}
function sends() {
  return {
    sendText: vi.fn().mockResolvedValue({ success: true, messageId: 'm1' }),
    sendImage: vi.fn().mockResolvedValue({ success: true, messageId: 'm2' }),
    sendVideo: vi.fn().mockResolvedValue({ success: true, messageId: 'm3' }),
    sendAudio: vi.fn().mockResolvedValue({ success: true, messageId: 'm4' }),
    sendDocument: vi.fn().mockResolvedValue({ success: true, messageId: 'm5' }),
  };
}

function setup() {
  const { bulk, messages, broadcasts } = process_();
  const send = (dto: Partial<SendBulkDto>) => bulk.sendBulk({ profileId: 'p1', messages: [text('628111')], ...dto } as SendBulkDto);
  const settled = (batchId: string, profileId = 'p1') =>
    vi.waitFor(async () => {
      const batch = await bulk.getBatchStatus(batchId, profileId);
      expect(['completed', 'failed', 'cancelled']).toContain(batch.status);
      return batch;
    });
  /** Waits until the batch has counted this much. */
  const counted = (batchId: string, progress: Record<string, number>) =>
    vi.waitFor(async () => expect((await bulk.getBatchStatus(batchId, 'p1')).progress).toMatchObject(progress));
  return { bulk, broadcasts, messages, send, settled, counted };
}

beforeEach(() => {
  db.broadcasts.clear();
  db.recipients.length = 0;
  db.waIds.clear();
  db.waIds.set('m1', 'wa1');
  db.prisma.profile.findUnique.mockReset().mockResolvedValue({ status: 'connected' });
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
    expect(db.prisma.profile.findUnique).not.toHaveBeenCalled();
    await send({});
    expect(db.prisma.profile.findUnique).toHaveBeenCalledWith({ where: { id: 'p1' }, select: { status: true } });
    for (const row of [{ status: 'disconnected' }, null]) {
      db.prisma.profile.findUnique.mockResolvedValueOnce(row);
      expect(await failure(send({}))).toEqual([404, 'Profile p1 not found or not connected']);
    }
  });

  it('sends each type through MessagesService, with its variables in the text and the caption', async () => {
    const { send, settled, messages } = setup();
    db.waIds.set('m3', 'pending_1765600000000_abc'); // a queued send: no WhatsApp id yet
    const { batchId } = await send({
      messages: [
        { chatId: 'a', type: BulkMessageType.TEXT, content: { text: 'Hi {name}, {name}! $& stays {{phone}}' }, variables: { name: 'Ada' } },
        { chatId: 'b', type: BulkMessageType.IMAGE, content: { url: 'https://cdn.example.com/a.png', caption: 'For {name}' }, variables: { name: '$1' } },
        { chatId: 'c', type: BulkMessageType.VIDEO, content: { url: 'https://cdn.example.com/a.mp4' } },
        { chatId: 'd', type: BulkMessageType.AUDIO, content: { url: 'https://cdn.example.com/a.mp3', caption: 'no caption on audio' } },
        { chatId: 'e', type: BulkMessageType.DOCUMENT, content: { url: 'https://cdn.example.com/a.pdf' } },
      ],
    });
    const batch = await settled(batchId);
    expect(batch.progress).toEqual({ total: 5, sent: 5, failed: 0, pending: 0, cancelled: 0 });
    // The WhatsApp id of a message that has one, else its own.
    expect(batch.results?.slice(0, 3)).toEqual([
      { chatId: 'a', status: 'sent', messageId: 'wa1' },
      { chatId: 'b', status: 'sent', messageId: 'm2' },
      { chatId: 'c', status: 'sent', messageId: 'm3' },
    ]);
    // A bulk text is sent as it came, its {variables} filled in: not a broadcast's {{phone}}.
    expect(messages.sendText).toHaveBeenCalledWith({ profileId: 'p1', to: 'a', text: 'Hi Ada, Ada! $& stays {{phone}}' });
    expect(messages.sendImage).toHaveBeenCalledWith({ profileId: 'p1', to: 'b', url: 'https://cdn.example.com/a.png', caption: 'For $1' });
    expect(messages.sendVideo).toHaveBeenCalledWith({ profileId: 'p1', to: 'c', url: 'https://cdn.example.com/a.mp4', caption: undefined });
    expect(messages.sendAudio).toHaveBeenCalledWith({ profileId: 'p1', to: 'd', url: 'https://cdn.example.com/a.mp3' });
    expect(messages.sendDocument).toHaveBeenCalledWith({ profileId: 'p1', to: 'e', url: 'https://cdn.example.com/a.pdf', filename: 'document' });
    expect(db.prisma.contact.findFirst).not.toHaveBeenCalled();
  });

  it('waits the delay between messages, plus up to 2 s when randomized, tries each once, and never pauses for a batch', async () => {
    const { broadcasts, send, settled, messages } = setup();
    const delay = vi.mocked((broadcasts as unknown as { delay: (ms: number) => Promise<void> }).delay);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      messages.sendText.mockResolvedValueOnce({ success: false, error: 'not on WhatsApp' });
      const many = Array.from({ length: 60 }, (_, i) => text(`62811${i}`));
      await settled((await send({ messages: many, options: { delayBetweenMessages: 5000 } })).batchId);
      expect(messages.sendText).toHaveBeenCalledTimes(60);
      expect(new Set(delay.mock.calls.map(([ms]) => ms))).toEqual(new Set([6000]));
      expect(delay).toHaveBeenCalledTimes(59);

      delay.mockClear();
      await settled((await send({ messages: [text('a'), text('b')], options: { delayBetweenMessages: 2000, randomizeDelay: false } })).batchId);
      expect(delay.mock.calls).toEqual([[2000]]);
    } finally {
      vi.mocked(Math.random).mockRestore();
    }
  });

  it('two profiles may use the same batch id: each reads and cancels its own', async () => {
    const { send, bulk, settled, counted, messages } = setup();
    const first = held();
    messages.sendText.mockImplementationOnce(() => first.promise);
    await send({ batchId: 'daily', messages: [text('628111'), text('628112')] });
    await send({ profileId: 'p2', batchId: 'daily' });
    expect((await settled('daily', 'p2')).status).toBe('completed');

    await bulk.cancelBatch('daily', 'p1');
    expect((await bulk.getBatchStatus('daily', 'p2')).status).toBe('completed');
    expect(await failure(bulk.getBatchStatus('daily', 'p3'))).toEqual([404, 'Batch daily not found for this profile']);
    first.release();
    await counted('daily', { sent: 1 });
    expect((await settled('daily')).status).toBe('cancelled');
    expect((await bulk.listBatches('p2')).map((b) => b.batchId)).toEqual(['daily']);
  });

  it('a batch id still running is refused; a finished one is used again', async () => {
    const { send, settled, messages } = setup();
    const first = held();
    messages.sendText.mockImplementationOnce(() => first.promise);
    await send({ batchId: 'b1' });
    expect(await failure(send({ batchId: 'b1' }))).toEqual([409, 'Batch b1 is still running']);
    first.release();
    await settled('b1');
    await expect(send({ batchId: 'b1' })).resolves.toMatchObject({ batchId: 'b1' });
    // The finished one made way, its results with it.
    expect(db.broadcasts.size).toBe(1);
    await settled('b1');
    expect(db.recipients).toHaveLength(1);
  });

  it('a batch the database does not take is not started, and its error is not a 409', async () => {
    const { send, messages } = setup();
    db.prisma.broadcast.create.mockRejectedValueOnce(new Error('connection lost'));
    await expect(send({ batchId: 'b1' })).rejects.toThrow('connection lost');
    expect(messages.sendText).not.toHaveBeenCalled();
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
      expect(await failure(bulk.getBatchStatus('old', 'p1'))).toEqual([404, 'Batch old not found for this profile']);
      await send({ batchId: 'new' });
      expect((await bulk.listBatches('p1')).map((b) => b.batchId)).toEqual(['recent', 'new']);
      // The next send removed it.
      expect([...db.broadcasts.values()].map((b) => b.bulkBatch)).toEqual(['recent', 'new']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a batch id of at most 100 characters (it keys the batch in the database)', async () => {
    const errors = (batchId: string) =>
      validate(plainToInstance(SendBulkDto, { profileId: 'p1', batchId, messages: [text('628111')] })).then((e) => e.map((x) => x.property));
    expect(await errors('b'.repeat(100))).toEqual([]);
    expect(await errors('b'.repeat(101))).toEqual(['batchId']);
  });
});

describe('a batch as it runs', () => {
  it('a cancel made while a message is sent: that message counts as sent, the rest as cancelled, and the batch stays cancelled', async () => {
    const { send, bulk, settled, counted, messages } = setup();
    const first = held();
    messages.sendText.mockImplementationOnce(() => first.promise);
    await send({ batchId: 'b1', messages: [text('628111'), text('628112'), text('628113')] });
    await vi.waitFor(() => expect(messages.sendText).toHaveBeenCalledTimes(1));
    const cancelled = await bulk.cancelBatch('b1', 'p1');
    expect(cancelled.progress).toEqual({ total: 3, sent: 0, failed: 0, pending: 0, cancelled: 3 });
    first.release();
    await counted('b1', { sent: 1 });
    const batch = await settled('b1');
    expect(batch.status).toBe('cancelled');
    expect(batch.progress).toEqual({ total: 3, sent: 1, failed: 0, pending: 0, cancelled: 2 });
    expect(batch.results?.map((r) => r.status)).toEqual(['sent', 'cancelled', 'cancelled']);
    expect(messages.sendText).toHaveBeenCalledTimes(1);
  });

  it('a cancel made while the last message is sent: the batch stays cancelled, with that message sent', async () => {
    const { send, bulk, settled, counted, messages } = setup();
    const first = held();
    messages.sendText.mockImplementationOnce(() => first.promise);
    await send({ batchId: 'b1' });
    await bulk.cancelBatch('b1', 'p1');
    first.release();
    await counted('b1', { sent: 1 });
    const batch = await settled('b1');
    expect([batch.status, batch.progress]).toEqual(['cancelled', { total: 1, sent: 1, failed: 0, pending: 0, cancelled: 0 }]);
  });

  it('a cancel made while a send fails that stops the batch: each message counted once, and the batch cancelled', async () => {
    const { send, bulk, settled, counted, messages } = setup();
    const first = held();
    messages.sendText.mockImplementationOnce(() => first.promise);
    await send({ batchId: 'b1', messages: [text('628111'), text('628112')], options: { stopOnError: true } });
    await bulk.cancelBatch('b1', 'p1');
    first.fail(new Error('engine gone'));
    await counted('b1', { failed: 1 });
    const batch = await settled('b1');
    expect([batch.status, batch.progress]).toEqual(['cancelled', { total: 2, sent: 0, failed: 1, pending: 0, cancelled: 1 }]);
  });

  it('a failure stops the batch only with stopOnError: the rest cancelled, the batch failed', async () => {
    const { send, settled, messages } = setup();
    messages.sendText.mockResolvedValueOnce({ success: false, error: 'not on WhatsApp' });
    const going = await send({ messages: [text('628111'), text('628112')] });
    const went = await settled(going.batchId);
    expect([went.status, went.progress]).toEqual(['completed', { total: 2, sent: 1, failed: 1, pending: 0, cancelled: 0 }]);
    expect(went.results?.[0].error).toEqual({ code: 'ENGINE_ERROR', message: 'not on WhatsApp' });

    messages.sendText.mockRejectedValueOnce(new Error('engine gone'));
    const stopped = await settled((await send({ messages: [text('628111'), text('628112')], options: { stopOnError: true } })).batchId);
    expect(stopped.status).toBe('failed');
    expect(stopped.progress).toEqual({ total: 2, sent: 0, failed: 1, pending: 0, cancelled: 1 });
    expect(stopped.results?.[0].error).toEqual({ code: 'ENGINE_ERROR', message: 'engine gone' });
  });

  it("a daily limit or the cold circuit of the send gate stops the batch, under the gate's own code", async () => {
    const { send, settled, messages } = setup();
    for (const code of ['DAILY_LIMIT_REACHED', 'COLD_DAILY_LIMIT_REACHED', 'COLD_CIRCUIT_OPEN']) {
      messages.sendText.mockRejectedValueOnce(new HttpException({ error: code, lane: 'cold' }, HttpStatus.TOO_MANY_REQUESTS));
      const batch = await settled((await send({ messages: [text('628111'), text('628112')] })).batchId);
      expect(batch.status).toBe('failed');
      expect(batch.results?.[0].error?.code).toBe(code);
      expect(batch.progress).toMatchObject({ failed: 1, cancelled: 1, pending: 0 });
    }
  });

  it('a repeat the send gate suppressed fails that message only: the batch goes on', async () => {
    const { send, settled, messages } = setup();
    messages.sendText.mockRejectedValueOnce(new HttpException({ error: 'REPEAT_SUPPRESSED', retryInMs: 1000 }, HttpStatus.TOO_MANY_REQUESTS));
    const batch = await settled((await send({ messages: [text('628111'), text('628112')] })).batchId);
    expect(batch.status).toBe('completed');
    expect(batch.results?.map((r) => r.error?.code ?? r.status)).toEqual(['REPEAT_SUPPRESSED', 'sent']);
  });

  it('a batch whose loop stops on an error of its own is failed, and the process goes on', async () => {
    const { send, bulk } = setup();
    db.prisma.broadcast.update.mockRejectedValueOnce(new Error('connection lost'));
    const { batchId } = await send({ messages: [text('628111'), text('628112')] });
    await vi.waitFor(async () => expect((await bulk.getBatchStatus(batchId, 'p1')).status).toBe('failed'));
    expect((await bulk.getBatchStatus(batchId, 'p1')).progress).toMatchObject({ cancelled: 2 });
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

  it('a batch that ends on its own as it is cancelled is not cancelled: 400, with how it ended', async () => {
    const { send, bulk, messages } = setup();
    const first = held();
    messages.sendText.mockImplementationOnce(() => first.promise);
    await send({ batchId: 'b1' });
    await vi.waitFor(() => expect(messages.sendText).toHaveBeenCalledTimes(1));
    // It completes between the cancel's read and its write.
    db.prisma.broadcast.updateMany.mockImplementationOnce(async () => {
      for (const row of db.broadcasts.values()) row.status = 'completed';
      return { count: 0 };
    });
    expect(await failure(bulk.cancelBatch('b1', 'p1'))).toEqual([400, 'Batch b1 is already completed']);
    first.release();
  });

  it("lists a profile's batches without their results", async () => {
    const { send, settled, bulk } = setup();
    await settled((await send({ batchId: 'b1', messages: [text('628111'), text('628112')] })).batchId);
    const [summary] = await bulk.listBatches('p1');
    expect(summary).toMatchObject({ batchId: 'b1', status: 'completed', progress: { total: 2, sent: 2, failed: 0, pending: 0, cancelled: 0 } });
    expect(summary).not.toHaveProperty('results');
    expect(summary.estimatedCompletionTime).toBeInstanceOf(Date);
    expect(await bulk.listBatches('p9')).toEqual([]);
  });

  it('is not one of the broadcasts: neither listed nor found by id there', async () => {
    const { send, settled, broadcasts } = setup();
    await settled((await send({ batchId: 'b1' })).batchId);
    expect(await broadcasts.findAll('p1', {})).toEqual([]);
    await expect(broadcasts.findOne([...db.broadcasts.keys()][0])).rejects.toThrow('Broadcast not found');
  });
});

describe('a restart', () => {
  it('does not lose a batch: it goes on from the message after the one it was sending, and sends none twice', async () => {
    const before = setup();
    const cut = held(); // the process stops while this send is on its way
    before.messages.sendText.mockResolvedValueOnce({ success: true, messageId: 'm1' }).mockImplementationOnce(() => cut.promise);
    await before.send({ batchId: 'b1', messages: [text('a'), text('b'), text('c')] });
    await vi.waitFor(() => expect(before.messages.sendText).toHaveBeenCalledTimes(2));

    // A new process: nothing in memory, the batch in the database.
    const after = process_();
    expect((await after.bulk.getBatchStatus('b1', 'p1')).progress).toEqual({ total: 3, sent: 1, failed: 0, pending: 2, cancelled: 0 });
    await after.broadcasts.onModuleInit();
    await vi.waitFor(async () => expect((await after.bulk.getBatchStatus('b1', 'p1')).status).toBe('completed'));

    expect(after.messages.sendText.mock.calls.map(([dto]) => dto.to)).toEqual(['c']);
    const batch = await after.bulk.getBatchStatus('b1', 'p1');
    // The message the restart cut off may have gone out: it is not sent again, and the batch did not send it.
    expect(batch.results?.map((r) => r.status)).toEqual(['sent', 'cancelled', 'sent']);
  });
});
