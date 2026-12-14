// BroadcastService Unit Tests
// Covers durable execution: boot crash-recovery, at-most-once cursor advance,
// resume-from-cursor, and pause/stop handling. Pacing delays are stubbed so the
// loop runs instantly and deterministically.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException, HttpStatus } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: {
    broadcast: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    },
    contact: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    broadcastRecipient: { findMany: vi.fn() },
    message: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
  },
}));

import { prisma } from '@multiwa/database';
import { BroadcastService } from './broadcast.service';

const messagesMock = () => ({
  sendText: vi.fn().mockResolvedValue({}),
  sendImage: vi.fn().mockResolvedValue({}),
  sendVideo: vi.fn().mockResolvedValue({}),
  sendAudio: vi.fn().mockResolvedValue({}),
  sendDocument: vi.fn().mockResolvedValue({}),
});

describe('BroadcastService (durable execution)', () => {
  let service: BroadcastService;
  let msg: ReturnType<typeof messagesMock>;

  beforeEach(() => {
    vi.resetAllMocks();
    msg = messagesMock();
    service = new BroadcastService(msg as any);
    // Neutralize anti-ban pacing delays so the loop runs instantly in tests.
    vi.spyOn(service as any, 'delay').mockResolvedValue(undefined);
    vi.mocked(prisma.broadcast.update).mockResolvedValue({} as any);
    // Default: the atomic status claim succeeds (single winner).
    vi.mocked(prisma.broadcast.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as any); // no receipts
  });

  const updateData = () =>
    vi.mocked(prisma.broadcast.update).mock.calls.map((c: any) => c[0].data);
  // The write that completes a broadcast. It moves only a broadcast still running: a pause or a cancel made while the
  // last recipient was sent stands.
  const completion = () =>
    vi.mocked(prisma.broadcast.updateMany).mock.calls.map((c: any) => c[0]).find((a: any) => a.data.status === 'completed');

  describe('onModuleInit (crash recovery)', () => {
    it('re-launches every broadcast left running after a restart', async () => {
      vi.mocked(prisma.broadcast.findMany).mockResolvedValueOnce([
        { id: 'b1', profileId: 'p1', cursor: 3 },
        { id: 'b2', profileId: 'p1', cursor: 0 },
      ] as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await service.onModuleInit();

      expect(vi.mocked(prisma.broadcast.findMany)).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: 'running' } }),
      );
      expect(launch).toHaveBeenCalledTimes(2);
      expect(launch).toHaveBeenCalledWith('b1');
      expect(launch).toHaveBeenCalledWith('b2');
    });

    it('does nothing when there are no orphaned broadcasts', async () => {
      vi.mocked(prisma.broadcast.findMany).mockResolvedValueOnce([] as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await service.onModuleInit();

      expect(launch).not.toHaveBeenCalled();
    });

    it('never throws when the recovery query fails (must not crash boot)', async () => {
      vi.mocked(prisma.broadcast.findMany).mockRejectedValueOnce(new Error('db down'));
      await expect(service.onModuleInit()).resolves.toBeUndefined();
    });
  });

  describe('start', () => {
    it('snapshots resolved recipients and resets the cursor before launching', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'draft',
        recipients: { type: 'contacts', value: ['628111', '628222'] },
        message: { type: 'text', text: 'hi' },
        settings: {},
        stats: {},
        startedAt: null,
      } as any);
      // No contact matches the ids → resolveRecipients treats values as raw phones.
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      const res = await service.start('b1');

      // Transition to running is an atomic compare-and-set claim (status='draft').
      expect(vi.mocked(prisma.broadcast.updateMany)).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'b1', status: 'draft' }),
          data: { status: 'running', pauseReason: null, resumeAt: null },
        }),
      );
      // The snapshot write carries the recipient list + cursor (status set by the claim).
      const data = updateData()[0];
      expect(data.cursor).toBe(0);
      expect(data.resolvedRecipients).toEqual(['628111', '628222']);
      expect(data.stats.total).toBe(2);
      expect(launch).toHaveBeenCalledWith('b1');
      expect(res.recipientCount).toBe(2);
    });

    it('resolves a mix of contact ids and numbers each on its own: an id stands for its contact phone', async () => {
      // The dashboard sends a picked contact by number, or by id when it has none on file, next to typed numbers.
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'draft',
        recipients: { type: 'contacts', value: ['ct-1', '628222@s.whatsapp.net', 'ct-2', '120363000@g.us'] },
        message: { type: 'text', text: 'hi' },
        settings: {},
        stats: {},
        startedAt: null,
      } as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([
        { id: 'ct-1', phone: '628111' },
        { id: 'ct-2', phone: null },
      ] as any);
      vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      const res = await service.start('b1');

      expect(updateData()[0].resolvedRecipients).toEqual(['628111', '628222@s.whatsapp.net', '120363000@g.us']);
      expect(res.recipientCount).toBe(3);
    });

    it('rejects and does not launch when the claim is lost to a concurrent starter', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'scheduled',
        recipients: { type: 'contacts', value: ['x'] },
        message: {},
        settings: {},
        stats: {},
      } as any);
      vi.mocked(prisma.broadcast.updateMany).mockResolvedValueOnce({ count: 0 } as any); // lost race
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await expect(service.start('b1')).rejects.toThrow(/state changed/);
      expect(launch).not.toHaveBeenCalled();
      expect(prisma.contact.findMany).not.toHaveBeenCalled(); // never resolved recipients
    });

    it('continues (never restarts) a paused, partially-sent broadcast', async () => {
      // start() on a paused broadcast must behave like resume — it must NOT reset the
      // cursor/stats to 0, which would re-send everyone already contacted.
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValue({
        id: 'b1',
        profileId: 'p1',
        status: 'paused',
        resolvedRecipients: ['a', 'b', 'c'],
        cursor: 2,
        stats: { sent: 2, total: 3 },
      } as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await service.start('b1');

      expect(vi.mocked(prisma.broadcast.updateMany)).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'b1', status: 'paused' },
          data: { status: 'running', pauseReason: null, resumeAt: null },
        }),
      );
      expect(updateData().some((d: any) => d.cursor === 0)).toBe(false); // no reset
      expect(prisma.contact.findMany).not.toHaveBeenCalled(); // no re-resolve
      expect(launch).toHaveBeenCalledWith('b1');
    });

    it('rejects and reverts the claim when no recipients resolve', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'draft',
        recipients: { type: 'all', value: [] },
        message: {},
        settings: {},
        stats: {},
      } as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any);

      await expect(service.start('b1')).rejects.toThrow(/No recipients/);
      // Claim is undone → status reverted to the prior value.
      expect(updateData().some((d: any) => d.status === 'draft')).toBe(true);
    });

    it('reverts the claim to the prior status if launch throws after claiming (no stranded running)', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'scheduled',
        recipients: { type: 'all', value: [] },
        message: {},
        settings: {},
        stats: {},
      } as any);
      // Claim succeeds, then prepareAndLaunch's recipient query fails transiently.
      vi.mocked(prisma.contact.findMany).mockRejectedValueOnce(new Error('db blip'));

      await expect(service.start('b1')).rejects.toThrow(/db blip/);
      // Rolled back to 'scheduled' rather than left stranded in 'running'.
      expect(updateData().some((d: any) => d.status === 'scheduled')).toBe(true);
    });
  });

  describe('update', () => {
    it('ignores execution-state fields in the body (mass-assignment guard)', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({ id: 'b1', status: 'draft' } as any);

      await service.update('b1', {
        name: 'new name',
        // Hostile extras that map to real columns — must be dropped:
        status: 'running',
        cursor: 0,
        resolvedRecipients: null,
        stats: { sent: 0 },
      } as any);

      const data = updateData()[0];
      expect(data).toEqual({ name: 'new name' }); // only the whitelisted field is written
      expect('status' in data).toBe(false);
      expect('cursor' in data).toBe(false);
      expect('resolvedRecipients' in data).toBe(false);
    });

    it('refuses to edit a non-draft broadcast', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({ id: 'b1', status: 'completed' } as any);

      await expect(service.update('b1', { name: 'x' } as any)).rejects.toThrow(/draft/);
    });
  });

  describe('startScheduled (scheduler cron entry point)', () => {
    it('atomically claims a due broadcast and launches it', async () => {
      vi.mocked(prisma.broadcast.updateMany).mockResolvedValueOnce({ count: 1 } as any); // won the claim
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'running',
        recipients: { type: 'contacts', value: ['628111'] },
        message: { type: 'text', text: 'hi' },
        settings: {},
        stats: {},
        startedAt: null,
      } as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await service.startScheduled('b1');

      const claim = vi.mocked(prisma.broadcast.updateMany).mock.calls[0][0] as any;
      expect(claim.where).toMatchObject({ id: 'b1', status: 'scheduled' });
      expect(claim.where.scheduledAt.lte).toBeInstanceOf(Date); // due-check is part of the claim
      expect(claim.data).toEqual({ status: 'running' });
      expect(updateData()[0].resolvedRecipients).toEqual(['628111']);
      expect(launch).toHaveBeenCalledWith('b1');
    });

    it('does nothing when the atomic claim is lost (another tick / not due)', async () => {
      vi.mocked(prisma.broadcast.updateMany).mockResolvedValueOnce({ count: 0 } as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await service.startScheduled('b1');

      expect(prisma.broadcast.findUnique).not.toHaveBeenCalled(); // never proceeded past the claim
      expect(launch).not.toHaveBeenCalled();
    });

    it('marks a claimed-but-empty scheduled broadcast as failed (no infinite re-pick)', async () => {
      vi.mocked(prisma.broadcast.updateMany).mockResolvedValueOnce({ count: 1 } as any);
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'running',
        recipients: { type: 'all', value: [] },
        message: {},
        settings: {},
        stats: {},
      } as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await service.startScheduled('b1');

      expect(launch).not.toHaveBeenCalled();
      expect(updateData().some((d: any) => d.status === 'failed')).toBe(true);
    });
  });

  describe('schedule', () => {
    it('rejects scheduling a non-draft (paused) broadcast — prevents cron double-send', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        status: 'paused',
        resolvedRecipients: ['a', 'b'],
        cursor: 1,
      } as any);

      await expect(
        service.schedule('b1', {
          scheduledAt: new Date(Date.now() + 60_000).toISOString(),
        } as any),
      ).rejects.toThrow(/Only draft broadcasts/);
    });
  });

  describe('runExecution', () => {
    const runningBroadcast = (over: any = {}) => ({
      id: 'b1',
      profileId: 'p1',
      status: 'running',
      message: { type: 'text', text: 'hi' },
      settings: { delayMin: 0, delayMax: 0, batchSize: 1000, retryFailed: false },
      resolvedRecipients: ['628111', '628222'],
      cursor: 0,
      stats: { total: 2, sent: 0, failed: 0 },
      ...over,
    });

    it('advances the cursor BEFORE sending each recipient (at-most-once)', async () => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(runningBroadcast() as any) // initial load
        .mockResolvedValue({ status: 'running' } as any); // status polls

      await (service as any).runExecution('b1');

      // The first DB write (cursor := 1) must happen before the first send.
      expect(vi.mocked(prisma.broadcast.updateMany).mock.invocationCallOrder[0]).toBeLessThan(
        msg.sendText.mock.invocationCallOrder[0],
      );

      expect(msg.sendText).toHaveBeenCalledTimes(2);
      expect(msg.sendText.mock.calls[0][0].to).toBe('628111');
      expect(msg.sendText.mock.calls[1][0].to).toBe('628222');

      // Each move is from the index it claims, while the broadcast runs.
      const moves = vi.mocked(prisma.broadcast.updateMany).mock.calls.map((c: any) => c[0]).filter((a: any) => 'cursor' in a.data);
      expect(moves).toEqual([
        { where: { id: 'b1', status: 'running', cursor: 0 }, data: { cursor: 1 } },
        { where: { id: 'b1', status: 'running', cursor: 1 }, data: { cursor: 2 } },
      ]);
      expect(completion()).toMatchObject({ where: { id: 'b1', status: 'running' }, data: { stats: { sent: 2 } } });
    });

    it('resumes from the persisted cursor without re-sending earlier recipients', async () => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(
          runningBroadcast({
            resolvedRecipients: ['a', 'b', 'c'],
            cursor: 1,
            stats: { total: 3, sent: 1, failed: 0 },
          }) as any,
        )
        .mockResolvedValue({ status: 'running' } as any);

      await (service as any).runExecution('b1');

      expect(msg.sendText).toHaveBeenCalledTimes(2);
      expect(msg.sendText.mock.calls.map((c: any) => c[0].to)).toEqual(['b', 'c']);
      expect(completion().data.stats.sent).toBe(3); // seeded 1 + 2 newly sent
    });

    it('stops, sending nothing more, when another loop has claimed the recipient (two API servers)', async () => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(runningBroadcast({ resolvedRecipients: ['a', 'b', 'c'] }) as any)
        .mockResolvedValue({ status: 'running' } as any);
      // This loop claims 'a'; the other server's loop moved the cursor past 'b' first.
      vi.mocked(prisma.broadcast.updateMany).mockResolvedValueOnce({ count: 1 } as any).mockResolvedValueOnce({ count: 0 } as any);

      await (service as any).runExecution('b1');

      expect(msg.sendText.mock.calls.map((c: any) => c[0].to)).toEqual(['a']);
      expect(completion()).toBeUndefined(); // the other loop completes it
    });

    it('stops immediately when the broadcast is no longer running (paused/cancelled)', async () => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(runningBroadcast({ resolvedRecipients: ['a', 'b', 'c'] }) as any)
        .mockResolvedValueOnce({ status: 'paused' } as any); // first poll → paused

      await (service as any).runExecution('b1');

      expect(msg.sendText).not.toHaveBeenCalled();
      expect(completion()).toBeUndefined();
    });

    it('does not execute a broadcast whose status is not running', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        status: 'completed',
      } as any);

      await (service as any).runExecution('b1');

      expect(msg.sendText).not.toHaveBeenCalled();
      expect(prisma.broadcast.update).not.toHaveBeenCalled();
    });

    it('counts a permanently failing recipient as failed and moves on (no retry)', async () => {
      msg.sendText.mockRejectedValue(new Error('engine down'));
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(runningBroadcast({ resolvedRecipients: ['a'] }) as any)
        .mockResolvedValue({ status: 'running' } as any);

      await (service as any).runExecution('b1');

      const last = completion().data;
      expect(last.stats.sent).toBe(0);
      expect(last.stats.failed).toBe(1);
    });

    // MessagesService answers an engine failure (client not ready, a rejected recipient)
    // with a RETURNED { success: false, status: 'failed' }; it does not throw.
    const notSent = { success: false, status: 'failed', error: 'Client not ready' };

    it('counts a recipient whose send comes back { success: false } as failed, not sent', async () => {
      msg.sendText.mockResolvedValue(notSent);
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(runningBroadcast({ resolvedRecipients: ['a'] }) as any)
        .mockResolvedValue({ status: 'running' } as any);

      await (service as any).runExecution('b1');

      const last = completion().data;
      expect(last.stats.sent).toBe(0);
      expect(last.stats.failed).toBe(1);
    });

    it('retries a { success: false } send like a thrown error, then counts it as failed', async () => {
      msg.sendText.mockResolvedValue(notSent);
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(
          runningBroadcast({
            resolvedRecipients: ['a'],
            settings: { delayMin: 0, delayMax: 0, batchSize: 1000, retryFailed: true, retryAttempts: 2 },
          }) as any,
        )
        .mockResolvedValue({ status: 'running' } as any);

      await (service as any).runExecution('b1');

      expect(msg.sendText).toHaveBeenCalledTimes(2);
      const last = updateData().pop();
      expect(last.stats.sent).toBe(0);
      expect(last.stats.failed).toBe(1);
    });

    it('does not retry a send that timed out, as it may still be delivered', async () => {
      msg.sendText.mockRejectedValue(new HttpException({ error: 'SEND_TIMEOUT' }, HttpStatus.GATEWAY_TIMEOUT));
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(
          runningBroadcast({
            resolvedRecipients: ['a'],
            settings: { delayMin: 0, delayMax: 0, batchSize: 1000, retryFailed: true, retryAttempts: 3 },
          }) as any,
        )
        .mockResolvedValue({ status: 'running' } as any);

      await (service as any).runExecution('b1');

      expect(msg.sendText).toHaveBeenCalledTimes(1); // another attempt could send it twice
      const last = updateData().pop();
      expect(last.stats.sent).toBe(0);
      expect(last.stats.failed).toBe(1);
    });

    // Recovery of a 'running' row with no recipient snapshot: crash between the atomic
    // claim and the snapshot write, or a legacy pre-durable broadcast.
    it('recovers a snapshotless running broadcast that has sent nothing by resolving fresh', async () => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(
          runningBroadcast({
            recipients: { type: 'contacts', value: ['628999'] },
            resolvedRecipients: null,
            cursor: 0,
            stats: { sent: 0, failed: 0 },
          }) as any,
        )
        .mockResolvedValue({ status: 'running' } as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any); // value treated as raw phones

      await (service as any).runExecution('b1');

      // The snapshot is written during recovery, then the recipient is sent exactly once.
      expect(
        updateData().some(
          (d: any) => Array.isArray(d.resolvedRecipients) && d.resolvedRecipients[0] === '628999',
        ),
      ).toBe(true);
      expect(msg.sendText).toHaveBeenCalledTimes(1);
      expect(msg.sendText.mock.calls[0][0].to).toBe('628999');
    });

    it('records what became of each recipient with the counters, in the same write', async () => {
      msg.sendText
        .mockResolvedValueOnce({ success: true, messageId: 'm1', status: 'sent' })
        .mockRejectedValueOnce(new HttpException({ error: 'REPEAT_SUPPRESSED' }, HttpStatus.TOO_MANY_REQUESTS));
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(runningBroadcast() as any)
        .mockResolvedValue({ status: 'running' } as any);

      await (service as any).runExecution('b1');

      const written = updateData().filter((d: any) => d.recipientResults);
      expect(written.map((d: any) => d.recipientResults.create)).toEqual([
        { index: 0, phone: '628111', status: 'sent', messageId: 'm1', failure: undefined },
        { index: 1, phone: '628222', status: 'failed', messageId: undefined, failure: { code: 'REPEAT_SUPPRESSED', reason: 'The same text went to this chat moments ago' } },
      ]);
      expect(written[1].stats).toMatchObject({ sent: 1, failed: 1, delivered: 0, read: 0 });
      expect(updateData().pop().stats.delivered).toBe(0); // the receipts say, not the loop
      // Each of these writes reads back the id only, not the row with its whole recipient list.
      const perRecipient = vi.mocked(prisma.broadcast.update).mock.calls.filter((c: any) => c[0].data.recipientResults);
      expect(perRecipient.map((c: any) => c[0].select)).toEqual([{ id: true }, { id: true }]);
    });

    it("keeps the failed message's id when the send comes back { success: false }", async () => {
      msg.sendText.mockResolvedValue({ success: false, status: 'failed', messageId: 'm9', error: 'Client not ready' });
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(runningBroadcast({ resolvedRecipients: ['a'] }) as any)
        .mockResolvedValue({ status: 'running' } as any);

      await (service as any).runExecution('b1');

      const row = updateData().find((d: any) => d.recipientResults).recipientResults.create;
      expect(row).toEqual({ index: 0, phone: 'a', status: 'failed', messageId: 'm9', failure: { code: 'ENGINE_ERROR', reason: 'Client not ready' } });
    });

    describe('held back by the send gate', () => {
      const refusal = (error: string, extra: object = {}) => new HttpException({ error, ...extra }, HttpStatus.TOO_MANY_REQUESTS);
      const pauses = () => vi.mocked(prisma.broadcast.updateMany).mock.calls.map((c: any) => c[0]).filter((a: any) => a.data.status === 'paused');
      const run = async (over: any = {}) => {
        vi.mocked(prisma.broadcast.findUnique)
          .mockResolvedValueOnce(runningBroadcast({ resolvedRecipients: ['a', 'b', 'c'], ...over }) as any)
          .mockResolvedValue({ status: 'running' } as any);
        (service as any).activeRun.set('b1', 7);
        await (service as any).runExecution('b1', 7);
      };

      it('pauses at a daily limit with the recipient still to send, until the limit resets, and sends no more', async () => {
        const resetAt = new Date(Date.now() + 3_600_000);
        msg.sendText.mockResolvedValueOnce({ success: true, messageId: 'm1', status: 'sent' }).mockRejectedValueOnce(refusal('DAILY_LIMIT_REACHED', { limit: 1, resetAt }));

        await run();

        expect(msg.sendText.mock.calls.map((c: any) => c[0].to)).toEqual(['a', 'b']);
        // From this loop's place only (cursor 2, past 'b'), back to 'b': neither sent nor failed.
        expect(pauses()).toEqual([
          { where: { id: 'b1', status: 'running', cursor: 2 }, data: { status: 'paused', cursor: 1, pauseReason: 'DAILY_LIMIT_REACHED', resumeAt: resetAt } },
        ]);
        const results = updateData().filter((d: any) => d.recipientResults);
        expect(results.map((d: any) => d.recipientResults.create.phone)).toEqual(['a']);
        expect(completion()).toBeUndefined();
        expect((service as any).activeRun.has('b1')).toBe(false);
      });

      it.each([['COLD_DAILY_LIMIT_REACHED', 'resetAt'], ['COLD_CIRCUIT_OPEN', 'retryAt']])(
        'pauses at %s until its %s, and does not try again first even when told to retry',
        async (code, field) => {
          const at = new Date(Date.now() + 1_800_000);
          msg.sendText.mockRejectedValue(refusal(code, { [field]: at }));

          await run({ settings: { delayMin: 0, delayMax: 0, batchSize: 1000, retryFailed: true, retryAttempts: 3 } });

          expect(msg.sendText).toHaveBeenCalledTimes(1);
          expect(pauses()).toEqual([{ where: { id: 'b1', status: 'running', cursor: 1 }, data: { status: 'paused', cursor: 0, pauseReason: code, resumeAt: at } }]);
          expect(updateData().some((d: any) => d.recipientResults)).toBe(false);
        },
      );

      it("goes on at the organization's next midnight when the refusal gives no time, and never sooner than a minute from now", async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(new Date('2026-12-13T10:00:00.000Z')); // 17:00 in Jakarta, 05:00 in New York
          msg.sendText.mockRejectedValueOnce(refusal('DAILY_LIMIT_REACHED'));
          await run();
          expect(pauses()[0].data.resumeAt).toEqual(new Date('2026-12-13T17:00:00.000Z')); // 00:00 on the 14th in Asia/Jakarta, the default

          vi.mocked(prisma.broadcast.updateMany).mockClear();
          msg.sendText.mockRejectedValueOnce(refusal('DAILY_LIMIT_REACHED'));
          await run({ profile: { workspace: { organization: { timezone: 'America/New_York' } } } });
          expect(pauses()[0].data.resumeAt).toEqual(new Date('2026-12-14T05:00:00.000Z')); // 00:00 on the 14th in New York
          expect(prisma.broadcast.findUnique).toHaveBeenCalledWith({
            where: { id: 'b1' },
            include: { profile: { select: { workspace: { select: { organization: { select: { timezone: true } } } } } } },
          });

          vi.mocked(prisma.broadcast.updateMany).mockClear();
          msg.sendText.mockRejectedValueOnce(refusal('COLD_CIRCUIT_OPEN', { retryAt: new Date('2026-12-13T09:59:00.000Z') }));
          await run();
          expect(pauses()[0].data.resumeAt).toEqual(new Date('2026-12-13T10:01:00.000Z'));
        } finally {
          vi.useRealTimers();
        }
      });

      it('counts the refusal as a failed send when a pause or a cancel came meanwhile, which stands', async () => {
        msg.sendText.mockRejectedValueOnce(refusal('DAILY_LIMIT_REACHED', { resetAt: new Date(Date.now() + 60_000_000) }));
        vi.mocked(prisma.broadcast.updateMany)
          .mockResolvedValueOnce({ count: 1 } as any) // the cursor moves past 'a'
          .mockResolvedValueOnce({ count: 0 } as any); // the hold finds the broadcast no longer running
        vi.mocked(prisma.broadcast.findUnique)
          .mockResolvedValueOnce(runningBroadcast({ resolvedRecipients: ['a', 'b'] }) as any)
          .mockResolvedValueOnce({ status: 'running' } as any)
          .mockResolvedValue({ status: 'paused' } as any);

        await (service as any).runExecution('b1');

        const row = updateData().find((d: any) => d.recipientResults);
        expect(row.recipientResults.create).toMatchObject({ index: 0, phone: 'a', status: 'failed', failure: { code: 'DAILY_LIMIT_REACHED' } });
        expect(row.stats).toMatchObject({ sent: 0, failed: 1 });
        expect(msg.sendText).toHaveBeenCalledTimes(1);
        expect(completion()).toBeUndefined();
      });

      it('a repeat the gate suppressed fails that recipient only: the broadcast goes on', async () => {
        msg.sendText.mockRejectedValueOnce(refusal('REPEAT_SUPPRESSED'));

        await run();

        expect(msg.sendText).toHaveBeenCalledTimes(3);
        expect(pauses()).toEqual([]);
        expect(completion().data.stats).toMatchObject({ sent: 2, failed: 1 });
      });
    });

    it('a superseded run exits immediately without sending (run-token guard)', async () => {
      // The current active run for b1 is 99; this stale loop carries token 1
      // (models a pause→resume that spawned a newer loop while this one was in delay()).
      (service as any).activeRun.set('b1', 99);
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(runningBroadcast() as any)
        .mockResolvedValue({ status: 'running' } as any);

      await (service as any).runExecution('b1', 1);

      expect(msg.sendText).not.toHaveBeenCalled();
      expect(prisma.broadcast.update).not.toHaveBeenCalled(); // no cursor advance, no completion
    });

    it('fails a snapshotless running broadcast that already sent some (never re-sends them)', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(
        runningBroadcast({
          recipients: { type: 'all', value: [] },
          resolvedRecipients: null,
          cursor: 3,
          stats: { sent: 3, failed: 0 },
        }) as any,
      );

      await (service as any).runExecution('b1');

      expect(msg.sendText).not.toHaveBeenCalled();
      expect(updateData().some((d: any) => d.status === 'failed')).toBe(true);
    });
  });

  describe('resume', () => {
    it('atomically claims paused → running and relaunches from its cursor', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'paused',
        resolvedRecipients: ['a', 'b'],
        cursor: 1,
        stats: { sent: 1 },
      } as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      const res = await service.resume('b1');

      // Single-winner compare-and-set, not a plain read-then-write.
      expect(vi.mocked(prisma.broadcast.updateMany)).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'b1', status: 'paused' },
          data: { status: 'running', pauseReason: null, resumeAt: null },
        }),
      );
      expect(prisma.contact.findMany).not.toHaveBeenCalled(); // no fragile re-resolve
      expect(launch).toHaveBeenCalledWith('b1');
      expect(res.success).toBe(true);
    });

    it('rejects a concurrent resume that loses the atomic claim (no double launch)', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'paused',
        resolvedRecipients: ['a', 'b'],
        cursor: 1,
        stats: { sent: 1 },
      } as any);
      vi.mocked(prisma.broadcast.updateMany).mockResolvedValueOnce({ count: 0 } as any); // lost the race
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await expect(service.resume('b1')).rejects.toThrow(/state changed/);
      expect(launch).not.toHaveBeenCalled();
    });

    it('starts a legacy paused broadcast (no snapshot) that never sent anything', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'paused',
        resolvedRecipients: null,
        recipients: { type: 'contacts', value: ['x'] },
        message: {},
        settings: {},
        stats: { sent: 0 },
        startedAt: null,
      } as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any);
      vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await service.resume('b1');

      const data = updateData()[0];
      expect(data.resolvedRecipients).toEqual(['x']);
      expect(data.cursor).toBe(0);
    });

    it('refuses to resume a legacy paused broadcast that already sent some (anti double-send)', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        profileId: 'p1',
        status: 'paused',
        resolvedRecipients: null,
        stats: { sent: 12 },
      } as any);
      const launch = vi.spyOn(service as any, 'launchExecution').mockImplementation(() => {});

      await expect(service.resume('b1')).rejects.toThrow(/cannot be safely resumed/);
      expect(launch).not.toHaveBeenCalled();
      expect(prisma.broadcast.updateMany).not.toHaveBeenCalled(); // never even claimed
    });

    it('rejects resuming a non-paused broadcast', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        id: 'b1',
        status: 'running',
      } as any);

      await expect(service.resume('b1')).rejects.toThrow(/Can only resume paused/);
    });
  });

  describe('a bulk batch, a broadcast of its own (read through /bulk)', () => {
    it('is not listed', async () => {
      vi.mocked(prisma.broadcast.findMany).mockResolvedValueOnce([] as any);
      await service.findAll('p1', { status: 'running' });
      expect(vi.mocked(prisma.broadcast.findMany).mock.calls[0][0]).toMatchObject({ where: { profileId: 'p1', bulkBatch: null, status: 'running' } });
    });

    it('is not found by id, so no broadcast route edits or reads it', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValue({ id: 'b1', status: 'running', bulkBatch: 'daily', stats: {} } as any);
      await expect(service.findOne('b1')).rejects.toThrow('Broadcast not found');
      await expect(service.getRecipients('b1', {})).rejects.toThrow('Broadcast not found');
    });
  });

  describe('the list', () => {
    const asked = () => vi.mocked(prisma.broadcast.findMany).mock.calls[0][0] as any;

    it('reads no recipient snapshot or cursor, and every broadcast without a limit', async () => {
      vi.mocked(prisma.broadcast.findMany).mockResolvedValueOnce([] as any);
      await service.findAll('p1', {});
      expect(asked()).toEqual({
        where: { profileId: 'p1', bulkBatch: null },
        omit: { resolvedRecipients: true, cursor: true },
        orderBy: { createdAt: 'desc' },
      });
    });

    it('pages with limit (1 to 100) and offset, from the query strings', async () => {
      const page = async (limit?: string, offset?: string) => {
        vi.mocked(prisma.broadcast.findMany).mockReset().mockResolvedValueOnce([] as any);
        await service.findAll('p1', { limit, offset });
        const { take, skip } = asked();
        return [take, skip];
      };
      expect(await page('20', '40')).toEqual([20, 40]);
      expect(await page('500')).toEqual([100, undefined]);
      expect(await page('-5', '-3')).toEqual([1, undefined]);
      expect(await page('abc', 'x')).toEqual([100, undefined]);
      expect(await page(undefined, '10')).toEqual([undefined, 10]);
    });
  });

  describe('receipts', () => {
    it("overlays delivered and read from the receipts, and moves a queued send that failed later to failed", async () => {
      vi.mocked(prisma.broadcast.findMany).mockResolvedValueOnce([
        { id: 'b1', stats: { total: 5, pending: 0, sent: 4, delivered: 0, read: 0, failed: 1 } },
        { id: 'b2', stats: { total: 2, pending: 0, sent: 2, delivered: 2, read: 0, failed: 0 } }, // ran before recipients were recorded
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ id: 'b1', delivered: 2, read: 1, failed: 1 }] as any);

      const [b1, b2] = await service.findAll('p1', {});

      expect(b1.stats).toEqual({ total: 5, pending: 0, sent: 3, delivered: 2, read: 1, failed: 2 });
      expect(b2.stats).toEqual({ total: 2, pending: 0, sent: 2, delivered: 2, read: 0, failed: 0 });
    });

    it('asks nothing for an empty list', async () => {
      vi.mocked(prisma.broadcast.findMany).mockResolvedValueOnce([] as any);
      expect(await service.findAll('p1', {})).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('getRecipients', () => {
    const at = new Date('2026-12-12T10:00:00Z');
    const broadcast = (over: any = {}) => ({
      id: 'b1',
      profileId: 'p1',
      status: 'running',
      recipients: { type: 'contacts', value: [] },
      resolvedRecipients: ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6'],
      cursor: 6,
      ...over,
    });
    const rows = [
      { index: 0, phone: 'r0', status: 'sent', messageId: 'm0', failure: null, createdAt: at }, // read
      { index: 1, phone: 'r1', status: 'sent', messageId: 'm1', failure: null, createdAt: at }, // delivered
      { index: 2, phone: 'r2', status: 'sent', messageId: 'm2', failure: null, createdAt: at }, // queued, then failed
      { index: 3, phone: 'r3', status: 'failed', messageId: null, failure: { code: 'DAILY_LIMIT_REACHED', reason: 'cap' }, createdAt: at },
      // r4: a restart cut its send (behind the cursor, no outcome); r5: being sent now; r6: still to come
    ];
    const messages = [
      { id: 'm0', status: 'played', metadata: null },
      { id: 'm1', status: 'delivered', metadata: null },
      { id: 'm2', status: 'failed', metadata: { failure: { code: 'PROFILE_DISCONNECTED', reason: 'off', at: 'x' } } },
    ];

    beforeEach(() => {
      vi.mocked(prisma.broadcastRecipient.findMany).mockResolvedValue(rows as any);
      vi.mocked(prisma.message.findMany).mockResolvedValue(messages as any);
    });

    it("gives each recipient its message's status, and why a failed one failed", async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(broadcast() as any);

      const out = await service.getRecipients('b1', {});

      expect(out.recipients.map((r: any) => [r.phone, r.status])).toEqual([
        ['r0', 'read'], ['r1', 'delivered'], ['r2', 'failed'], ['r3', 'failed'], ['r4', 'unknown'], ['r5', 'pending'], ['r6', 'pending'],
      ]);
      expect(out.recipients[2].failure).toEqual({ code: 'PROFILE_DISCONNECTED', reason: 'off', at: 'x' });
      expect(out.recipients[3]).toEqual({ index: 3, phone: 'r3', status: 'failed', messageId: null, failure: { code: 'DAILY_LIMIT_REACHED', reason: 'cap' }, attemptedAt: at });
      expect(out.recipients[0].failure).toBeNull();
      expect(out).toMatchObject({ total: 7, limit: 50, offset: 0 });
      expect(prisma.message.findMany).toHaveBeenCalledWith({ where: { id: { in: ['m0', 'm1', 'm2'] } }, select: { id: true, status: true, metadata: true } });
    });

    it('filters by status and pages through the matches', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(broadcast() as any);

      const out = await service.getRecipients('b1', { status: 'failed', limit: '1' as any, offset: '1' as any });

      expect(out.recipients.map((r: any) => r.phone)).toEqual(['r3']);
      expect(out).toMatchObject({ total: 2, limit: 1, offset: 1 });
    });

    it('says unknown for every recipient without an outcome once the broadcast has ended', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(broadcast({ status: 'failed' }) as any); // cancelled

      const out = await service.getRecipients('b1', { status: 'unknown' });

      expect(out.recipients.map((r: any) => r.phone)).toEqual(['r4', 'r5', 'r6']);
    });

    it('lists the recipients a broadcast not started would send to, all pending', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(
        broadcast({ status: 'draft', resolvedRecipients: null, cursor: 0, recipients: { type: 'contacts', value: ['628111', '628222'] } }) as any,
      );
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any);
      vi.mocked(prisma.broadcastRecipient.findMany).mockResolvedValueOnce([] as any);

      const out = await service.getRecipients('b1', {});

      expect(out.recipients.map((r: any) => [r.phone, r.status])).toEqual([['628111', 'pending'], ['628222', 'pending']]);
      expect(prisma.message.findMany).not.toHaveBeenCalled();
    });

    it('answers 404 for a broadcast that does not exist', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(null);
      await expect(service.getRecipients('nope', {})).rejects.toThrow('Broadcast not found');
    });
  });

  describe('the message each recipient gets', () => {
    const running = (message: unknown, resolvedRecipients: string[]) => ({
      id: 'b1',
      profileId: 'p1',
      status: 'running',
      message,
      settings: { delayMin: 0, delayMax: 0, batchSize: 1000, retryFailed: false },
      resolvedRecipients,
      cursor: 0,
      stats: { total: resolvedRecipients.length, sent: 0, failed: 0 },
    });
    const execute = async (message: unknown, recipients: string[]) => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(running(message, recipients) as any)
        .mockResolvedValue({ status: 'running' } as any);
      await (service as any).runExecution('b1');
    };

    // The API's description and the docs' example promised {{name}}, and it went out as it was written.
    it("fills {{name}} and {{phone}}: the contact's name, else its WhatsApp name, else the number", async () => {
      const contacts: Record<string, { name: string | null; whatsappName: string | null }> = {
        '628111': { name: 'Ana', whatsappName: 'ana wa' },
        '628222': { name: null, whatsappName: 'Budi' },
        '628444': { name: '628444', whatsappName: 'Dewi' },
      };
      vi.mocked(prisma.contact.findFirst).mockImplementation((async ({ where }: any) => contacts[where.phone] ?? null) as any);
      await execute({ type: 'text', text: 'Hi {{name}} ({{phone}}), see {{link}}' }, ['628111', '628222@s.whatsapp.net', '628333', '628444']);
      expect(msg.sendText.mock.calls.map(([dto]: any) => [dto.to, dto.text])).toEqual([
        ['628111', 'Hi Ana (628111), see {{link}}'],
        ['628222@s.whatsapp.net', 'Hi Budi (628222), see {{link}}'],
        ['628333', 'Hi 628333 (628333), see {{link}}'],
        ['628444', 'Hi Dewi (628444), see {{link}}'],
      ]);
      expect(prisma.contact.findFirst).toHaveBeenCalledWith({ where: { profileId: 'p1', phone: '628111' }, select: { name: true, whatsappName: true } });
    });

    it('a text with no variable is sent as it is, and looks up no contact', async () => {
      await execute('Plain words', ['628111']);
      expect(msg.sendText).toHaveBeenCalledWith({ profileId: 'p1', to: '628111', text: 'Plain words' });
      expect(prisma.contact.findFirst).not.toHaveBeenCalled();
    });

    // The message itself, as JSON, was the caption of every image the dashboard sent without one.
    it('media goes with its text as the caption, and with none when there is no text', async () => {
      vi.mocked(prisma.contact.findFirst).mockResolvedValue({ name: 'Ana', whatsappName: null } as any);
      const url = 'https://example.com/file';
      await execute({ type: 'image', text: '', url, mimetype: 'image/jpeg', filename: 'a.jpg' }, ['628111']);
      await execute({ type: 'video', text: 'For {{name}}', url, mimetype: 'video/mp4' }, ['628111']);
      await execute({ type: 'audio', url, mimetype: 'audio/ogg' }, ['628111']);
      await execute({ type: 'document', url, filename: 'list.pdf', mimetype: 'application/pdf' }, ['628111']);
      const to = { profileId: 'p1', to: '628111', url };
      expect(msg.sendImage).toHaveBeenCalledWith({ ...to, caption: undefined, mimetype: 'image/jpeg' });
      expect(msg.sendVideo).toHaveBeenCalledWith({ ...to, caption: 'For Ana', mimetype: 'video/mp4' });
      expect(msg.sendAudio).toHaveBeenCalledWith({ ...to, mimetype: 'audio/ogg' });
      expect(msg.sendDocument).toHaveBeenCalledWith({ ...to, filename: 'list.pdf', caption: undefined, mimetype: 'application/pdf' });
      expect(msg.sendText).not.toHaveBeenCalled();
    });

    it('waits between messages, and 30 s after each batch', async () => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce({ ...running('hi', ['628111', '628222', '628333']), settings: { delayMin: 1000, delayMax: 1000, batchSize: 2 } } as any)
        .mockResolvedValue({ status: 'running' } as any);
      await (service as any).runExecution('b1');
      expect(vi.mocked((service as any).delay).mock.calls).toEqual([[1000], [1000], [30000]]);
    });

    it('fails a snapshotless running broadcast whose recipients are gone', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({
        ...running('hi', []),
        resolvedRecipients: null,
        recipients: { type: 'tags', value: ['vip'] },
        stats: { sent: 0 },
      } as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any);
      await (service as any).runExecution('b1');
      expect(updateData()).toEqual([{ status: 'failed', completedAt: expect.any(Date) }]);
      expect(msg.sendText).not.toHaveBeenCalled();
    });
  });

  describe('the run', () => {
    it('launches the loop with a new run token each time, and logs a loop that fails', async () => {
      const run = vi.spyOn(service as any, 'runExecution').mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(undefined);
      const error = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      (service as any).launchExecution('b1');
      (service as any).launchExecution('b1');
      expect(run.mock.calls).toEqual([
        ['b1', 1],
        ['b1', 2],
      ]);
      expect((service as any).activeRun.get('b1')).toBe(2);
      await vi.waitFor(() => expect(error).toHaveBeenCalledWith('Broadcast b1 execution error: db down'));
    });

    it('waits as long as it is told', async () => {
      vi.useFakeTimers();
      try {
        let done = false;
        const waiting = BroadcastService.prototype['delay'].call(service, 1000).then(() => (done = true));
        await vi.advanceTimersByTimeAsync(999);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await waiting;
        expect(done).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('create, delete, pause, cancel and stats', () => {
    const draft = (over: any = {}) => ({ id: 'b1', profileId: 'p1', status: 'draft', stats: {}, recipients: { type: 'all', value: [] }, ...over });
    const failure = (call: Promise<unknown>) =>
      call.then(
        () => 'no failure',
        (e: any) => [e.getStatus(), e.message],
      );

    it('creates a draft with the default pacing and no counts, or with the pacing given', async () => {
      vi.mocked(prisma.broadcast.create).mockImplementation((async ({ data }: any) => ({ id: 'b1', ...data })) as any);
      const dto = { profileId: 'p1', name: 'News', message: { type: 'text', text: 'hi' }, recipients: { type: 'all', value: [] } } as any;
      expect(await service.create(dto)).toMatchObject({
        status: 'draft',
        settings: { delayMin: 3000, delayMax: 10000, batchSize: 50, retryFailed: true, retryAttempts: 3 },
        stats: { total: 0, pending: 0, sent: 0, delivered: 0, read: 0, failed: 0 },
      });
      expect(await service.create({ ...dto, settings: { delayMin: 5000 } })).toMatchObject({ settings: { delayMin: 5000 } });
    });

    it('deletes a broadcast that is not running, and refuses one that is', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(draft({ status: 'running' }) as any).mockResolvedValueOnce(draft() as any);
      expect(await failure(service.delete('b1'))).toEqual([400, 'Cannot delete running broadcast. Pause or cancel first.']);
      expect(await service.delete('b1')).toEqual({ success: true });
      expect(prisma.broadcast.delete).toHaveBeenCalledTimes(1);
      expect(prisma.broadcast.delete).toHaveBeenCalledWith({ where: { id: 'b1' } });
    });

    it('a broadcast that does not exist is a 404', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValue(null);
      for (const call of [service.findOne('gone'), service.delete('gone'), service.pause('gone'), service.cancel('gone'), service.getStats('gone')]) {
        expect(await failure(call)).toEqual([404, 'Broadcast not found']);
      }
    });

    it('pauses a running broadcast only', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(draft() as any).mockResolvedValueOnce(draft({ status: 'running' }) as any);
      expect(await failure(service.pause('b1'))).toEqual([400, 'Can only pause running broadcasts']);
      await service.pause('b1');
      expect(updateData()).toEqual([{ status: 'paused' }]);
    });

    it('cancels a broadcast that has not ended, as failed', async () => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(draft({ status: 'completed' }) as any)
        .mockResolvedValueOnce(draft({ status: 'failed' }) as any)
        .mockResolvedValueOnce(draft({ status: 'paused' }) as any);
      expect(await failure(service.cancel('b1'))).toEqual([400, 'Broadcast already completed or failed']);
      expect(await failure(service.cancel('b1'))).toEqual([400, 'Broadcast already completed or failed']);
      await service.cancel('b1');
      expect(updateData()).toEqual([{ status: 'failed', completedAt: expect.any(Date) }]);
    });

    it('reports how far a broadcast got, how much of it was delivered, and how long it took', async () => {
      vi.mocked(prisma.broadcast.findUnique)
        .mockResolvedValueOnce(
          draft({
            status: 'completed',
            name: 'News',
            stats: { total: 4, sent: 3, failed: 1, delivered: 2 },
            startedAt: new Date('2026-12-01T09:00:00Z'),
            completedAt: new Date('2026-12-01T09:01:30Z'),
          }) as any,
        )
        .mockResolvedValueOnce(draft({ stats: { total: 0, sent: 0, failed: 0, delivered: 0 } }) as any);
      expect(await service.getStats('b1')).toMatchObject({ name: 'News', stats: { successRate: 50, progress: 100 }, duration: 90 });
      expect(await service.getStats('b1')).toMatchObject({ stats: { successRate: 0, progress: 0 }, duration: null });
    });
  });

  describe('schedule and start, checked', () => {
    const failure = (call: Promise<unknown>) =>
      call.then(
        () => 'no failure',
        (e: any) => [e.getStatus(), e.message],
      );
    const draftWith = (recipients: unknown) => ({ id: 'b1', profileId: 'p1', status: 'draft', stats: { sent: 0 }, recipients });
    const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();

    // new Date('next week') is never in the past, so it was written, and Prisma failed the update: a 500.
    it('a scheduledAt that is not a date, or not in the future, is a 400, and nothing changes', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValue(draftWith({ type: 'all', value: [] }) as any);
      expect(await failure(service.schedule('b1', { scheduledAt: 'next week' }))).toEqual([
        400,
        'scheduledAt must be a date, such as 2026-12-01 or 2026-12-01T09:00:00Z',
      ]);
      expect(await failure(service.schedule('b1', { scheduledAt: '2020-01-01T00:00:00Z' }))).toEqual([400, 'Scheduled time must be in the future']);
      expect(prisma.broadcast.update).not.toHaveBeenCalled();
    });

    it('schedules a draft for its time, counting the recipients it has now', async () => {
      const at = inAnHour();
      vi.mocked(prisma.contact.count).mockResolvedValueOnce(7 as any).mockResolvedValueOnce(12 as any);
      for (const recipients of [{ type: 'tags', value: ['vip'] }, { type: 'all', value: [] }, { type: 'contacts', value: ['628111', '628222'] }, { type: 'csv', value: [] }]) {
        vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce(draftWith(recipients) as any);
        await service.schedule('b1', { scheduledAt: at });
      }
      expect(updateData().map((d: any) => [d.status, d.scheduledAt, d.stats.total, d.stats.pending])).toEqual([
        ['scheduled', new Date(at), 7, 7],
        ['scheduled', new Date(at), 12, 12],
        ['scheduled', new Date(at), 2, 2],
        ['scheduled', new Date(at), 0, 0],
      ]);
      expect(vi.mocked(prisma.contact.count).mock.calls).toEqual([
        [{ where: { profileId: 'p1', tags: { hasSome: ['vip'] } } }],
        [{ where: { profileId: 'p1' } }],
      ]);
    });

    it('starts only a draft, a scheduled or a paused broadcast', async () => {
      for (const status of ['running', 'completed', 'failed']) {
        vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({ ...draftWith({ type: 'all', value: [] }), status } as any);
        expect(await failure(service.start('b1'))).toEqual([400, 'Cannot start broadcast in current status']);
      }
      expect(prisma.broadcast.updateMany).not.toHaveBeenCalled();
    });

    it('resolves the recipients of a tag, of every contact, or none for a type it does not know', async () => {
      vi.mocked(prisma.broadcastRecipient.findMany).mockResolvedValue([] as any);
      vi.mocked(prisma.contact.findMany)
        .mockResolvedValueOnce([{ phone: '628111' }, { phone: '' }] as any)
        .mockResolvedValueOnce([{ phone: '628222' }] as any);
      const listed = [];
      for (const recipients of [{ type: 'tags', value: ['vip'] }, { type: 'all', value: [] }, { type: 'csv', value: ['628333'] }]) {
        vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({ ...draftWith(recipients), cursor: 0, resolvedRecipients: null } as any);
        listed.push((await service.getRecipients('b1', {})).recipients.map((r: any) => r.phone));
      }
      expect(listed).toEqual([['628111'], ['628222'], []]);
      expect(vi.mocked(prisma.contact.findMany).mock.calls.map(([args]: any) => args.where)).toEqual([
        { profileId: 'p1', tags: { hasSome: ['vip'] } },
        { profileId: 'p1' },
      ]);
    });

    it('fails a legacy paused broadcast that never sent and has no recipient left, and says so', async () => {
      vi.mocked(prisma.broadcast.findUnique).mockResolvedValueOnce({ ...draftWith({ type: 'all', value: [] }), status: 'paused', resolvedRecipients: null } as any);
      vi.mocked(prisma.contact.findMany).mockResolvedValueOnce([] as any);
      expect(await failure(service.resume('b1'))).toEqual([400, 'No recipients found for this broadcast']);
      expect(updateData()).toEqual([{ status: 'failed', completedAt: expect.any(Date) }]);
    });
  });
});
