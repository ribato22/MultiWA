// MessagesController. An OTP's send is audited here, with the channel that delivered the code: the audit interceptor
// cannot know it, and does not log the 502 of a code no channel delivered.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { MessagesController } from './messages.controller';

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
