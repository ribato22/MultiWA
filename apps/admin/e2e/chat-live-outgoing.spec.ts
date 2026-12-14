// What goes out to the open chat shows up without a reload, whatever sent it (an automation, the API, another agent),
// and a send's mark follows it: queued, sent, delivered, read; or failed, with why (message:outgoing, message:ack).
import { test, expect, gate, get, on, requestEnded, PROFILE, type FakeBackend } from './support/fixtures';
import type { Page } from '@playwright/test';

const CONV = { id: 'conv-1', profileId: PROFILE.id, jid: '628111000111@s.whatsapp.net', contactId: 'ct-1', name: 'Pak Joko', type: 'user', unreadCount: 0 };
/** A stored outgoing message, as message:outgoing carries it once its send settled. */
const settled = (over: Record<string, unknown>) => ({
  message: {
    profileId: PROFILE.id, conversationId: 'conv-1', type: 'text', direction: 'outgoing', timestamp: '2026-11-01T03:00:00.000Z', metadata: null, ...over,
  },
});
const LIMIT = "The profile's daily message limit was reached";

async function openChat(page: Page, backend: FakeBackend) {
  backend.route(get('/conversations', { conversations: [CONV], total: 1 }));
  backend.route(get('/messages/conversation/conv-1', { messages: [], hasMore: false }));
  const loaded = requestEnded(page, '/messages/conversation/conv-1');
  await page.goto('/dashboard/chat?profile=p-1&conv=conv-1');
  await loaded;
  await expect.poll(() => backend.joined).toContain(PROFILE.id);
}

async function send(page: Page, text: string) {
  await page.getByPlaceholder('Type a message').fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
}

test("an automation's reply shows up in the open chat, and its mark follows the acks; another chat's stays out", async ({ page, backend }) => {
  await openChat(page, backend);
  const chat = page.getByRole('main');

  backend.emitToProfile(PROFILE.id, 'message:outgoing', settled({ id: 'm-2', conversationId: 'conv-2', messageId: 'wa-2', status: 'sent', content: { text: 'For another chat' } }));
  backend.emitToProfile(PROFILE.id, 'message:outgoing', settled({ id: 'm-1', messageId: 'wa-1', status: 'sent', content: { text: 'We will call you back' } }));
  await expect(chat.getByText('We will call you back', { exact: true })).toBeVisible();
  await expect(chat.getByLabel('Sent')).toBeVisible();
  await expect(chat.getByText('For another chat', { exact: true })).toHaveCount(0); // it came first: had it joined, it would show

  backend.emitToProfile(PROFILE.id, 'message:ack', { profileId: PROFILE.id, messageId: 'wa-1', status: 'read' });
  await expect(chat.getByLabel('Read')).toBeVisible();
});

test("a message typed on the phone shows up, and a send's own row of the same WhatsApp message takes its place", async ({ page, backend }) => {
  await openChat(page, backend);
  const chat = page.getByRole('main');

  backend.emitToProfile(PROFILE.id, 'message:outgoing', settled({ id: 'own-1', messageId: 'wa-7', status: 'sent', content: { text: 'Typed on the phone' } }));
  await expect(chat.getByText('Typed on the phone', { exact: true })).toBeVisible();

  // A send slower than the wait for its echo: the echo was stored as the phone's copy, and the send's row replaces it.
  backend.emitToProfile(PROFILE.id, 'message:outgoing', settled({ id: 'm-7', messageId: 'wa-7', status: 'sent', content: { text: 'Typed on the phone' } }));
  backend.emitToProfile(PROFILE.id, 'message:outgoing', settled({ id: 'm-8', messageId: 'wa-8', status: 'sent', content: { text: 'Next one' } }));
  await expect(chat.getByText('Next one', { exact: true })).toBeVisible(); // events come in order: m-7 is in by now
  await expect(chat.getByText('Typed on the phone', { exact: true })).toHaveCount(1);
});

test('a send whose live update beats its answer shows once', async ({ page, backend }) => {
  await openChat(page, backend);
  const answer = gate();
  backend.route(on('POST', '/messages/text', async () => {
    backend.emitToProfile(PROFILE.id, 'message:outgoing', settled({ id: 'm-9', messageId: 'wa-9', status: 'sent', content: { text: 'Hello' } }));
    await answer.passed;
    return { status: 201, json: { success: true, messageId: 'm-9', conversationId: 'conv-1', waMessageId: 'wa-9', status: 'sent' } };
  }));
  const chat = page.getByRole('main');

  await send(page, 'Hello');
  await expect(chat.getByLabel('Sent')).toBeVisible(); // the live update, before the answer
  await expect(chat.getByText('Hello', { exact: true })).toHaveCount(1);
  await expect(chat.getByLabel('Pending')).toHaveCount(0);

  const answered = requestEnded(page, '/messages/text');
  answer.open();
  await answered;
  await expect(chat.getByText('Hello', { exact: true })).toHaveCount(1);
  backend.emitToProfile(PROFILE.id, 'message:ack', { profileId: PROFILE.id, messageId: 'wa-9', status: 'delivered' });
  await expect(chat.getByLabel('Delivered')).toBeVisible();
});

test('a queued send shows as queued, then as sent once it goes out, and then follows the acks', async ({ page, backend }) => {
  await openChat(page, backend);
  backend.route(on('POST', '/messages/text', { status: 201, json: { success: true, messageId: 'm-5', conversationId: 'conv-1', status: 'queued' } }));
  const chat = page.getByRole('main');

  await send(page, 'Your meter is fixed');
  await expect(chat.getByLabel('Queued')).toBeVisible();
  await expect(chat.getByLabel('Sent')).toHaveCount(0);

  backend.emitToProfile(PROFILE.id, 'message:outgoing', settled({ id: 'm-5', messageId: 'wa-5', status: 'sent', content: { text: 'Your meter is fixed' } }));
  await expect(chat.getByLabel('Sent')).toBeVisible();
  await expect(chat.getByLabel('Queued')).toHaveCount(0);
  // The WhatsApp id came with it: the acks find the message.
  backend.emitToProfile(PROFILE.id, 'message:ack', { profileId: PROFILE.id, messageId: 'wa-5', status: 'delivered' });
  await expect(chat.getByLabel('Delivered')).toBeVisible();
  await expect(chat.getByText('Your meter is fixed', { exact: true })).toHaveCount(1);
});

test('a queued send that fails later shows as failed, with why', async ({ page, backend }) => {
  await openChat(page, backend);
  backend.route(on('POST', '/messages/text', { status: 201, json: { success: true, messageId: 'm-6', conversationId: 'conv-1', status: 'queued' } }));
  const chat = page.getByRole('main');

  await send(page, 'Your bill is ready');
  await expect(chat.getByLabel('Queued')).toBeVisible();

  backend.emitToProfile(PROFILE.id, 'message:outgoing', settled({
    id: 'm-6', messageId: 'pending_1', status: 'failed', content: { text: 'Your bill is ready' },
    metadata: { failure: { code: 'DAILY_LIMIT_REACHED', reason: LIMIT, at: '2026-11-01T03:00:01.000Z' } },
  }));
  await expect(chat.getByLabel('Failed')).toBeVisible();
  await expect(chat.getByText(LIMIT, { exact: true })).toBeVisible();
  await expect(chat.getByLabel('Queued')).toHaveCount(0);
});
