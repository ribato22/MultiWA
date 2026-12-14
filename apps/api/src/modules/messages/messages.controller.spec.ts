// MessagesController: each route hands its request to MessagesService, and the bodies it refuses. An OTP's send is
// audited here, with the channel that delivered the code: the audit interceptor cannot know it, and does not log the
// 502 of a code no channel delivered.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, HttpException, ValidationPipe } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { Readable } from 'stream';
import { SEND_WAIT_MAX_MS } from '@multiwa/engine-runtime';
import { MessagesController } from './messages.controller';
import { API_KEY_SCOPE } from '../auth/decorators/require-scope.decorator';
import { TENANT_CHECK } from '../../common/tenant/require-tenant.decorator';
import { ScheduleMessageDto, SendContactDto, SendTypingDto } from './dto';

describe('MessagesController.sendOtp', () => {
  const otp = { sendOtp: vi.fn() };
  const audit = { log: vi.fn() };
  const req = { user: { id: 'u1', organizationId: 'org-1' }, ip: '203.0.113.9', headers: { 'user-agent': 'UA' } };
  const dto = { profileId: 'p1', to: '628123456789', text: 'Your code is 123456', code: '123456' };
  let controller: MessagesController;

  beforeEach(() => {
    vi.clearAllMocks();
    audit.log.mockResolvedValue(undefined);
    controller = new MessagesController({} as never, otp as never, audit as never);
  });

  it("answers with the channel that delivered the code, written once to the organization's audit log", async () => {
    otp.sendOtp.mockResolvedValueOnce({ success: true, channel: 'whatsapp', messageId: 'm1' });
    await expect(controller.sendOtp(dto, req)).resolves.toEqual({ success: true, channel: 'whatsapp', messageId: 'm1' });
    expect(otp.sendOtp).toHaveBeenCalledWith('p1', '628123456789', 'Your code is 123456', '123456');
    expect(audit.log.mock.calls).toEqual([
      [
        {
          action: 'message.send',
          userId: 'u1',
          organizationId: 'org-1',
          resourceType: 'message',
          metadata: { type: 'otp', profileId: 'p1', to: '628123456789', channel: 'whatsapp', success: true },
          ip: '203.0.113.9',
          userAgent: 'UA',
        },
      ],
    ]);
  });

  it('answers 502 when no channel delivered the code, and writes that to the audit log too', async () => {
    otp.sendOtp.mockResolvedValueOnce({ success: false, channel: 'fallback', reason: 'ack-timeout', error: 'fallback-not-configured' });
    const failure = await controller.sendOtp(dto, req).then(
      () => 'no failure',
      (e: HttpException) => [e.getStatus(), e.getResponse()],
    );
    expect(failure).toEqual([502, { error: 'OTP_DELIVERY_FAILED', channel: 'fallback', reason: 'ack-timeout' }]);
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log.mock.calls[0][0]).toMatchObject({ organizationId: 'org-1', metadata: { channel: 'fallback', success: false } });
  });

  it('answers when the audit log cannot be written', async () => {
    otp.sendOtp.mockResolvedValueOnce({ success: true, channel: 'whatsapp' });
    audit.log.mockRejectedValueOnce(new Error('database down'));
    await expect(controller.sendOtp(dto, req)).resolves.toEqual({ success: true, channel: 'whatsapp' });
  });
});

describe('MessagesController: the routes', () => {
  const service = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (calls, name: string) => (calls[name] ??= vi.fn().mockResolvedValue({ from: name })),
  });
  const controller = new MessagesController(service as never, {} as never, {} as never);
  beforeEach(() => vi.clearAllMocks());

  it.each(['sendText', 'sendImage', 'sendVideo', 'sendAudio', 'sendDocument', 'sendLocation', 'sendContact', 'sendReaction', 'sendReply', 'sendPoll'])(
    '%s sends the body as it came, waiting at most SEND_WAIT_MAX_MS for its turn',
    async (route) => {
      const dto = { profileId: 'p', to: '628111000111' };
      expect(await (controller as unknown as Record<string, (body: object) => Promise<unknown>>)[route](dto)).toEqual({ from: route });
      expect(service[route]).toHaveBeenCalledWith(dto, { maxWaitMs: SEND_WAIT_MAX_MS });
    },
  );

  it('the other routes hand on what they read', async () => {
    await controller.sendTyping({ profileId: 'p', to: '628', duration: 5 });
    await controller.sendTyping({ profileId: 'p', to: '628', state: 'recording' });
    await controller.markAsRead({ profileId: 'p', chatId: '628', messageIds: ['w1'] });
    await controller.deleteForEveryone({ profileId: 'p', chatId: '628', messageId: 'w1' });
    await controller.scheduleMessage({ profileId: 'p', to: '628', type: 'text', content: 'hi', scheduledAt: '2027-01-01T00:00:00Z' });
    await controller.getScheduledMessages('p', 'pending');
    await controller.cancelScheduledMessage('s1');
    await controller.findByProfile('p', 10, 20, 'image', 'incoming');
    await controller.findByConversation('c', 10, 'm9');
    await controller.loadOlder('c', 300);
    await controller.loadOlder('c');
    await controller.findOne('m1');
    await controller.delete('m1');
    expect(service.sendTyping.mock.calls).toEqual([
      ['p', '628', 'composing', 5],
      ['p', '628', 'recording', undefined],
    ]);
    expect(service.markAsRead).toHaveBeenCalledWith('p', '628', ['w1']);
    expect(service.deleteForEveryone).toHaveBeenCalledWith('p', '628', 'w1');
    expect(service.scheduleMessage).toHaveBeenCalledWith('p', '628', 'text', 'hi', '2027-01-01T00:00:00Z');
    expect(service.getScheduledMessages).toHaveBeenCalledWith('p', 'pending');
    expect(service.cancelScheduledMessage).toHaveBeenCalledWith('s1');
    expect(service.findByProfile).toHaveBeenCalledWith('p', { limit: 10, offset: 20, type: 'image', direction: 'incoming' });
    expect(service.findByConversation).toHaveBeenCalledWith('c', { limit: 10, before: 'm9' });
    expect(service.loadOlderMessages.mock.calls).toEqual([
      ['c', 300],
      ['c', 100],
    ]);
    expect(service.findOne).toHaveBeenCalledWith('m1');
    expect(service.delete).toHaveBeenCalledWith('m1');
  });
});

describe('MessagesController: the bodies refused', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true } });
  const run = (metatype: new () => object, value: object) => pipe.transform(value, { type: 'body', metatype, data: '' });
  const refused = (metatype: new () => object, value: object) =>
    run(metatype, value).then(
      () => 'accepted',
      (e: BadRequestException) => (e.getResponse() as { message: string[] }).message,
    );
  const SEND = { profileId: 'p', to: '628111000111' };

  // The cron sends five types; a scheduled message of another type was stored, then failed when its time came.
  it('a scheduled message of a type the cron does not send, or with nothing to send', async () => {
    const at = '2027-01-01T00:00:00Z';
    expect(await refused(ScheduleMessageDto, { ...SEND, type: 'poll', content: {}, scheduledAt: at })).toEqual([
      'type must be one of the following values: text, image, video, audio, document',
    ]);
    expect(await refused(ScheduleMessageDto, { ...SEND, type: 'text', scheduledAt: at })).toEqual(['content should not be empty']);
    expect(await run(ScheduleMessageDto, { ...SEND, type: 'image', content: { url: 'https://example.com/a.jpg' }, scheduledAt: at })).toMatchObject({
      content: { url: 'https://example.com/a.jpg' },
    });
  });

  // An empty list was queued, and failed in the engine: "Contact name and phone are required".
  it('a contact card with no contact', async () => {
    expect(await refused(SendContactDto, { ...SEND, contacts: [] })).toEqual(['contacts must contain at least 1 elements']);
    expect(await run(SendContactDto, { ...SEND, contacts: [{ name: 'Ana', phone: '62811' }] })).toMatchObject({ contacts: [{ name: 'Ana' }] });
  });

  // Any other state cleared the indicator, and the answer said it was set.
  it('a typing state that is not one', async () => {
    expect(await refused(SendTypingDto, { ...SEND, state: 'typing' })).toEqual(['state must be one of the following values: composing, recording, available']);
    expect(await run(SendTypingDto, { ...SEND, state: 'available' })).toMatchObject({ state: 'available' });
  });
});

describe('MessagesController.media', () => {
  it('sends the media a customer sent as a download that runs nothing, from the profile the route names', async () => {
    const stream = Readable.from(['x']);
    const service = { inboundMedia: vi.fn().mockResolvedValue({ stream, size: 7, type: 'image/jpeg' }) };
    const reply = { header: vi.fn().mockReturnThis(), send: vi.fn() };

    await new MessagesController(service as never, {} as never, {} as never).media('p1', 'f.jpg', reply as never);

    expect(service.inboundMedia).toHaveBeenCalledWith('p1', 'f.jpg');
    expect(Object.fromEntries(reply.header.mock.calls)).toEqual({
      'Content-Type': 'image/jpeg',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Content-Disposition': 'attachment; filename="f.jpg"',
      'Cache-Control': 'private, max-age=3600',
      'Content-Length': '7',
    });
    expect(reply.send).toHaveBeenCalledWith(stream);
  });

  it("is read with messages:read, by a member of the profile's organization, 1200 times a minute", () => {
    const handler = MessagesController.prototype.media;
    expect(Reflect.getMetadata(API_KEY_SCOPE, handler)).toEqual(['messages:read']);
    expect(Reflect.getMetadata(TENANT_CHECK, handler)).toEqual([{ from: 'param', key: 'profileId', resource: 'profile' }]);
    expect(Reflect.getMetadataKeys(handler).filter((k: string) => /THROTTLER:LIMIT/.test(k)).map((k: string) => Reflect.getMetadata(k, handler))).toEqual([1200]);
  });
});
