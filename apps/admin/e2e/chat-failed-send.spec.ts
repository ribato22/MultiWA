// A failed message says why: the reason the API keeps with it (metadata.failure), and the one a refused send answers with.
import { test, expect, get, on, requestEnded, toasts, PROFILE } from './support/fixtures';

const CONV = { id: 'conv-1', profileId: PROFILE.id, jid: '628111000111@s.whatsapp.net', contactId: 'ct-1', name: 'Pak Joko', type: 'user', unreadCount: 0 };
const outgoing = (over: Record<string, unknown>) => ({
  conversationId: 'conv-1', type: 'text', direction: 'outgoing', timestamp: '2026-11-01T03:00:00.000Z', metadata: null, ...over,
});
const LIMIT = "The profile's daily message limit was reached";

test('a failed message shows why it was not sent; a sent one shows nothing more', async ({ page, backend }) => {
  backend.route(get('/conversations', { conversations: [CONV], total: 1 }));
  backend.route(
    get('/messages/conversation/conv-1', {
      messages: [
        outgoing({ id: 'm-1', status: 'failed', content: { text: 'Your bill is ready' }, metadata: { failure: { code: 'DAILY_LIMIT_REACHED', reason: LIMIT, at: '2026-11-01T03:00:01.000Z' } } }),
        // An old failed row has no reason: it shows the failed mark only, as before.
        outgoing({ id: 'm-2', status: 'failed', content: { text: 'Meter check tomorrow' } }),
        outgoing({ id: 'm-3', status: 'sent', content: { text: 'Thank you' }, metadata: { failure: { code: 'ENGINE_ERROR', reason: 'stale' } } }),
      ],
      hasMore: false,
    }),
  );
  const loaded = requestEnded(page, '/messages/conversation/conv-1');
  await page.goto('/dashboard/chat?profile=p-1&conv=conv-1');
  await loaded;

  const chat = page.getByRole('main');
  await expect(chat.getByText('Your bill is ready', { exact: true })).toBeVisible();
  await expect(chat.getByText(LIMIT, { exact: true })).toBeVisible();
  await expect(chat.getByLabel('Failed')).toHaveCount(2);
  // A message that went out after all (a later ack) shows no reason.
  await expect(chat.getByText('stale', { exact: true })).toHaveCount(0);
});

test('a send the engine refuses shows as failed, with its reason, not as sent', async ({ page, backend }) => {
  backend.route(get('/conversations', { conversations: [CONV], total: 1 }));
  backend.route(get('/messages/conversation/conv-1', { messages: [], hasMore: false }));
  // The API answers a refused send with 201 and { success: false }, not an HTTP error.
  backend.route(on('POST', '/messages/text', { status: 201, json: { success: false, messageId: 'm-9', conversationId: 'conv-1', status: 'failed', error: 'Client not ready' } }));
  const loaded = requestEnded(page, '/messages/conversation/conv-1');
  await page.goto('/dashboard/chat?profile=p-1&conv=conv-1');
  await loaded;

  await page.getByPlaceholder('Type a message').fill('Hello');
  await page.getByRole('button', { name: 'Send message' }).click();

  const chat = page.getByRole('main');
  await expect(chat.getByText('Client not ready', { exact: true })).toBeVisible();
  await expect(chat.getByLabel('Failed')).toBeVisible();
  await expect(chat.getByLabel('Sent')).toHaveCount(0);
  await expect(toasts(page).getByText('Client not ready')).toBeVisible();
});

test('a photo the engine refuses shows as failed, with its reason', async ({ page, backend }) => {
  backend.route(get('/conversations', { conversations: [CONV], total: 1 }));
  backend.route(get('/messages/conversation/conv-1', { messages: [], hasMore: false }));
  backend.route(on('POST', '/uploads/media', { status: 201, json: { success: true, data: { url: 'https://cdn.example.com/m/photo.png', key: 'm/photo.png', size: 68, filename: 'photo.png', mimeType: 'image/png', type: 'image' } } }));
  backend.route(on('POST', '/messages/image', { status: 201, json: { success: false, messageId: 'm-9', conversationId: 'conv-1', status: 'failed', error: 'Evaluation failed: t' } }));
  const loaded = requestEnded(page, '/messages/conversation/conv-1');
  await page.goto('/dashboard/chat?profile=p-1&conv=conv-1');
  await loaded;

  await page.locator('input[type="file"]').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') });

  const chat = page.getByRole('main');
  await expect(chat.getByLabel('Failed')).toBeVisible();
  await expect(chat.getByText('Evaluation failed: t', { exact: true })).toBeVisible();
  await expect(toasts(page).getByText('Evaluation failed: t')).toBeVisible();
});
