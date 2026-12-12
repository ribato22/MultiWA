// Why a send failed is kept on the message (metadata.failure). These pin the code each kind of error maps to, and the
// statement that writes it. Prisma is mocked; the statement itself was run against PostgreSQL by hand (see the PR).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ConflictException, HttpException, HttpStatus } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: { $executeRaw: vi.fn(), message: { findFirst: vi.fn(), updateMany: vi.fn() } },
}));

import { prisma } from '@multiwa/database';
import { applyAckStatusUpdate, failureOf, markSendFailed, sendFailure } from '@multiwa/engine-runtime';

describe('sendFailure', () => {
  it("uses the code's own words when none are given", () => {
    expect(sendFailure('DAILY_LIMIT_REACHED')).toEqual({ code: 'DAILY_LIMIT_REACHED', reason: "The profile's daily message limit was reached" });
    expect(sendFailure('ENGINE_ERROR', '  ')).toEqual({ code: 'ENGINE_ERROR', reason: 'The WhatsApp engine did not send it' });
    expect(sendFailure('SOMETHING_NEW')).toEqual({ code: 'SOMETHING_NEW', reason: 'SOMETHING_NEW' });
  });

  it('keeps the words given, trimmed, at most 500 characters', () => {
    expect(sendFailure('ENGINE_ERROR', ' Client not ready ').reason).toBe('Client not ready');
    expect(sendFailure('ENGINE_ERROR', 'x'.repeat(600)).reason).toHaveLength(500);
  });
});

describe('failureOf', () => {
  it('maps a send-gate rejection to its code, in our words', () => {
    const limit = new HttpException({ error: 'COLD_DAILY_LIMIT_REACHED', limit: 5, count: 5 }, HttpStatus.TOO_MANY_REQUESTS);
    expect(failureOf(limit)).toEqual(sendFailure('COLD_DAILY_LIMIT_REACHED'));
    expect(failureOf(new HttpException({ error: 'SEND_TIMEOUT' }, HttpStatus.GATEWAY_TIMEOUT)).code).toBe('SEND_TIMEOUT');
  });

  it('keeps the message of a coded error it has no words for', () => {
    const refused = new HttpException({ error: 'MEDIA_URL_REFUSED', message: 'The media URL points to a private address' }, HttpStatus.BAD_REQUEST);
    expect(failureOf(refused)).toEqual({ code: 'MEDIA_URL_REFUSED', reason: 'The media URL points to a private address' });
  });

  it('maps any other 400 to INVALID_REQUEST, joining validation messages', () => {
    expect(failureOf(new BadRequestException('Unsupported message type'))).toEqual({ code: 'INVALID_REQUEST', reason: 'Unsupported message type' });
    expect(failureOf(new BadRequestException(['to must be a string', 'text is empty'])).reason).toBe('to must be a string; text is empty');
  });

  it('maps everything else to ENGINE_ERROR', () => {
    expect(failureOf(new Error('Evaluation failed: t'))).toEqual({ code: 'ENGINE_ERROR', reason: 'Evaluation failed: t' });
    // Nest's own error names ("Conflict") are not codes.
    expect(failureOf(new ConflictException('busy')).code).toBe('ENGINE_ERROR');
    expect(failureOf(undefined)).toEqual(sendFailure('ENGINE_ERROR'));
  });
});

describe('markSendFailed / an ack error', () => {
  beforeEach(() => {
    vi.mocked(prisma.$executeRaw).mockReset().mockResolvedValue(1 as any);
    vi.mocked(prisma.message.findFirst).mockReset();
    vi.mocked(prisma.message.updateMany).mockReset();
  });

  it('fails the row and merges { failure } into its metadata, in one statement', async () => {
    const at = new Date('2026-12-12T08:00:00.000Z');
    await markSendFailed('m1', sendFailure('REPEAT_SUPPRESSED'), at);

    const [sql, patch, id] = vi.mocked(prisma.$executeRaw).mock.calls[0] as unknown as [TemplateStringsArray, string, string];
    expect(sql.join('?')).toBe(
      "UPDATE messages SET status = 'failed', metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ?::jsonb WHERE id = ?",
    );
    expect(JSON.parse(patch)).toEqual({ failure: { code: 'REPEAT_SUPPRESSED', reason: 'The same text went to this chat moments ago', at: at.toISOString() } });
    expect(id).toBe('m1');
  });

  it('an ack error (-1) keeps ACK_ERROR on the message the ack names', async () => {
    vi.mocked(prisma.message.findFirst).mockResolvedValueOnce({ status: 'sent', lane: 'service' } as any);

    const result = await applyAckStatusUpdate('WA_MSG_9', 'failed');

    expect(result).toEqual({ prior: { status: 'sent', lane: 'service' }, count: 1 });
    expect(prisma.message.updateMany).not.toHaveBeenCalled();
    const [sql, patch, waId] = vi.mocked(prisma.$executeRaw).mock.calls[0] as unknown as [TemplateStringsArray, string, string];
    expect(sql.join('?')).toMatch(/WHERE "messageId" = \?$/);
    expect(JSON.parse(patch).failure.code).toBe('ACK_ERROR');
    expect(waId).toBe('WA_MSG_9');
  });

  it('other acks still update the status only', async () => {
    vi.mocked(prisma.message.updateMany).mockResolvedValueOnce({ count: 1 } as any);
    await applyAckStatusUpdate('WA_MSG_9', 'read');
    expect(prisma.message.updateMany).toHaveBeenCalledWith({ where: { messageId: 'WA_MSG_9' }, data: { status: 'read' } });
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});
