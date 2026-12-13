// OtpService: the code goes over the WhatsApp number, and over the fallback template channel when that number cannot
// deliver it: its cold circuit is open, the send is refused or does not go out, or no receipt comes in time.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: { profile: { findUnique: vi.fn() }, message: { findUnique: vi.fn() } } }));
vi.mock('./messages.service', () => ({ MessagesService: class {} }));

import { prisma } from '@multiwa/database';
import { OtpService } from './otp.service';

const FALLBACK = {
  OTP_FALLBACK_URL: 'https://example.com/otp',
  OTP_FALLBACK_COMPANY_UUID: 'company-1',
  OTP_FALLBACK_TEMPLATE_UUID: 'template-1',
  OTP_FALLBACK_CHATBOT_UUID: 'bot-1',
};

describe('OtpService', () => {
  const messages = { sendText: vi.fn(), deleteForEveryone: vi.fn() };
  const fetchMock = vi.fn();
  let env: Record<string, string | undefined>;

  // The clock runs past the receipt wait; the outcome is caught before it does, so a refusal is never left unhandled.
  const sendOtp = async (to = '6281234567890') => {
    const outcome = new OtpService(messages as any, { get: (key: string) => env[key] } as any)
      .sendOtp('p1', to, 'Your code is 123456', '123456')
      .then((value) => ({ value }), (error: unknown) => ({ error }));
    await vi.advanceTimersByTimeAsync(10_000);
    const settled = await outcome;
    if ('error' in settled) throw settled.error;
    return settled.value;
  };
  const fallbackRequest = () => {
    const [url, init] = fetchMock.mock.calls[0];
    return { url, headers: init.headers, body: JSON.parse(init.body) };
  };
  const statuses = (...list: string[]) => {
    for (const status of list) vi.mocked(prisma.message.findUnique).mockResolvedValueOnce({ status } as any);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    env = { ...FALLBACK };
    vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue({ coldCircuitState: 'closed' } as any);
    vi.mocked(prisma.message.findUnique).mockReset().mockResolvedValue({ status: 'sent' } as any);
    messages.sendText.mockReset().mockResolvedValue({ success: true, status: 'sent', messageId: 'm1', waMessageId: 'wa1' });
    messages.deleteForEveryone.mockReset().mockResolvedValue({ success: true });
    fetchMock.mockReset().mockImplementation(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a profile that is not there is a 404, and nothing is sent', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValueOnce(null);
    await expect(sendOtp()).rejects.toThrow(NotFoundException);
    expect(messages.sendText).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('delivered over WhatsApp in time: no fallback', async () => {
    statuses('sent', 'delivered');
    expect(await sendOtp()).toEqual({ success: true, channel: 'whatsapp', messageId: 'm1', waMessageId: 'wa1' });
    expect(messages.sendText).toHaveBeenCalledWith({ profileId: 'p1', to: '6281234567890', text: 'Your code is 123456' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a number whose cold circuit is open goes straight to the fallback, with the code in the template', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValueOnce({ coldCircuitState: 'open' } as any);
    expect(await sendOtp('+62 812-3456-7890')).toEqual({ success: true, channel: 'fallback', reason: 'cold-circuit-open', fallbackStatus: 200 });
    expect(messages.sendText).not.toHaveBeenCalled();
    expect(fallbackRequest()).toEqual({
      url: 'https://example.com/otp',
      headers: { 'Content-Type': 'application/json' },
      body: {
        company_uuid: 'company-1',
        template_uuid: 'template-1',
        chat_bot_uuid: 'bot-1',
        contacts: [{ number: '6281234567890', variabel: { '{{1}}': '123456' } }],
      },
    });
  });

  it('a WhatsApp send that is refused, or does not go out, goes to the fallback at once', async () => {
    messages.sendText.mockRejectedValueOnce(new Error('Profile is not connected'));
    expect(await sendOtp()).toMatchObject({ success: true, channel: 'fallback', reason: 'whatsapp-rejected' });
    for (const answer of [{ success: false, messageId: 'm2', error: 'rejected' }, { status: 'failed', messageId: 'm3' }, { success: true }]) {
      messages.sendText.mockResolvedValueOnce(answer);
      expect(await sendOtp()).toMatchObject({ channel: 'fallback', reason: 'whatsapp-not-sent' });
    }
    expect(prisma.message.findUnique).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('no receipt in time: the WhatsApp copy is recalled, and the fallback sends', async () => {
    expect(await sendOtp('6281234567890@s.whatsapp.net')).toEqual({
      success: true,
      channel: 'fallback',
      reason: 'whatsapp-not-delivered',
      fallbackStatus: 200,
    });
    expect(messages.deleteForEveryone).toHaveBeenCalledWith('p1', '6281234567890@s.whatsapp.net', 'wa1');
    expect(fallbackRequest().body.contacts).toEqual([{ number: '6281234567890', variabel: { '{{1}}': '123456' } }]);
  });

  it('a receipt seen at the last look is not sent again', async () => {
    env.OTP_ACK_TIMEOUT_MS = '800';
    for (const receipt of ['delivered', 'read', 'played']) {
      vi.mocked(prisma.message.findUnique).mockClear();
      statuses('sent', receipt);
      expect(await sendOtp()).toEqual({ success: true, channel: 'whatsapp', messageId: 'm1', waMessageId: 'wa1' });
      expect(prisma.message.findUnique).toHaveBeenCalledTimes(2);
    }
    expect(messages.deleteForEveryone).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits OTP_ACK_TIMEOUT_MS for a receipt, 8 seconds when it is not set', async () => {
    statuses(...Array(9).fill('sent'), 'delivered'); // a look every 0.8 s: the tenth is at 8 s
    expect(await sendOtp()).toMatchObject({ channel: 'whatsapp' });
    env.OTP_ACK_TIMEOUT_MS = '1600';
    statuses('sent', 'sent', 'sent', 'delivered'); // two looks and the last one, then the receipt
    expect(await sendOtp()).toMatchObject({ channel: 'fallback', reason: 'whatsapp-not-delivered' });
  });

  it('a recall that fails does not stop the fallback', async () => {
    messages.deleteForEveryone.mockRejectedValueOnce(new Error('message too old'));
    expect(await sendOtp()).toMatchObject({ success: true, channel: 'fallback', reason: 'whatsapp-not-delivered' });
  });

  it('the fallback needs its URL, and a number to send to', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ coldCircuitState: 'open' } as any);
    for (const to of ['123456789@lid', '120363@g.us', '62812@s.whatsapp.net', '0812']) {
      expect(await sendOtp(to)).toEqual({ success: false, channel: 'fallback', reason: 'cold-circuit-open', error: 'no-phone-number' });
    }
    expect(await sendOtp('6281234567890:12@s.whatsapp.net')).toMatchObject({ success: true });
    expect(fallbackRequest().body.contacts[0].number).toBe('6281234567890');
    env.OTP_FALLBACK_URL = undefined;
    expect(await sendOtp()).toEqual({ success: false, channel: 'fallback', reason: 'cold-circuit-open', error: 'fallback-not-configured' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the configured auth header and variable name, and reports a refusal or a request that failed', async () => {
    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ coldCircuitState: 'open' } as any);
    Object.assign(env, { OTP_FALLBACK_AUTH_HEADER: 'Authorization', OTP_FALLBACK_TOKEN: 'Bearer secret', OTP_FALLBACK_VAR_KEY: 'code' });
    fetchMock.mockImplementationOnce(async () => new Response('Unauthorized', { status: 401 }));
    expect(await sendOtp()).toEqual({ success: false, channel: 'fallback', reason: 'cold-circuit-open', fallbackStatus: 401 });
    expect(fallbackRequest()).toMatchObject({
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' },
      body: { contacts: [{ number: '6281234567890', variabel: { code: '123456' } }] },
    });
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    expect(await sendOtp()).toEqual({ success: false, channel: 'fallback', reason: 'cold-circuit-open', error: 'ECONNRESET' });
  });
});
