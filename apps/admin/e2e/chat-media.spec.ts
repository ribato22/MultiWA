// A media a customer sent is kept on the server and read with the login (GET /messages/media/...): the chat fetches
// its bytes with the Bearer header and shows them, and says so when they cannot be loaded. An older one, inline in the
// message as a data URL, shows as before.
import { test, expect, get, on, requestEnded, PROFILE } from './support/fixtures';

const CONV = { id: 'conv-1', profileId: PROFILE.id, jid: '628111000111@s.whatsapp.net', contactId: 'ct-1', name: 'Pak Joko', type: 'user', unreadCount: 0 };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const MEDIA = '/messages/media/1eb28399-5fe1-40ed-bd0a-39a4b8ad4858';
const incoming = (id: string, type: string, content: Record<string, unknown>) => ({
  id, conversationId: 'conv-1', type, direction: 'incoming', status: 'delivered', timestamp: '2026-12-13T03:00:00.000Z', metadata: null, content,
});

test('a photo a customer sent is fetched with the login and shown; one that cannot be loaded says so', async ({ page, backend }) => {
  backend.route(get('/conversations', { conversations: [CONV], total: 1 }));
  backend.route(
    get('/messages/conversation/conv-1', {
      messages: [
        // The API's own base URL, often one only the server reaches: the dashboard asks its own /api/v1.
        incoming('m-1', 'image', { url: `http://api:3333/api/v1${MEDIA}/0f8fad5b-d9cb-469f-a165-70867728950e.png`, mimetype: 'image/png', caption: 'Meter photo' }),
        incoming('m-2', 'ptt', { url: `http://api:3333/api/v1${MEDIA}/7c9e6679-7425-40de-944b-e07fc1f90ae7.ogg`, mimetype: 'audio/ogg' }),
        incoming('m-3', 'image', { url: `data:image/png;base64,${PNG}`, mimetype: 'image/png', caption: 'Older photo' }),
      ],
      hasMore: false,
    }),
  );
  backend.route(on('GET', `${MEDIA}/0f8fad5b-d9cb-469f-a165-70867728950e.png`, { body: Buffer.from(PNG, 'base64'), headers: { 'content-type': 'image/png' } }));
  backend.route(on('GET', `${MEDIA}/7c9e6679-7425-40de-944b-e07fc1f90ae7.ogg`, { status: 404, json: { message: 'Media not found' } }));
  const loaded = requestEnded(page, '/messages/conversation/conv-1');
  await page.goto('/dashboard/chat?profile=p-1&conv=conv-1');
  await loaded;

  const chat = page.getByRole('main');
  const photos = chat.getByRole('button', { name: 'View photo' }).locator('img');
  await expect(photos).toHaveCount(2);
  await expect(photos.first()).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => photos.first().evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await expect(photos.last()).toHaveAttribute('src', /^data:image\/png/);
  await expect(chat.getByText('Voice message')).toBeVisible();
  await expect(chat.getByText('Not available')).toBeVisible();

  // Each with the login (`next dev` runs an effect twice: a request each time).
  const asked = backend.requests.filter((r) => r.path.startsWith(MEDIA));
  expect(new Set(asked.map((r) => r.path)).size).toBe(2);
  expect(asked.every((r) => /^Bearer \S/.test(r.headers.authorization ?? ''))).toBe(true);
});
