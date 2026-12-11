// The server sends a broadcast: the page creates it and starts it there, and sends none of its messages itself. So a
// closed page no longer stops a broadcast half-way, the server's pacing applies, and its counts are kept.
import { test, expect, get, on, toasts, type FakeBackend } from './support/fixtures';
import { sentBody } from './support/customers';

const row = (id: string, name: string, status: string, stats: Record<string, number> = {}) => ({
  id, profileId: 'p-1', name, status, stats,
  recipients: { type: 'contacts', value: ['628111000111@s.whatsapp.net'] },
  message: { type: 'text', text: 'Hi' },
  createdAt: '2026-10-01T03:00:00.000Z',
});
const posted = (backend: FakeBackend, path: string) => backend.requests.some((r) => r.method === 'POST' && r.path === path);
const sentByPage = (backend: FakeBackend) => backend.requests.filter((r) => r.path.startsWith('/messages')).map((r) => r.path);
const started = (count: number) => ({ json: { success: true, message: 'Broadcast started', recipientCount: count } });

test('a new broadcast is started on the server, and the page sends none of it', async ({ page, backend }) => {
  backend.route(get('/broadcast', []));
  backend.route(get('/profiles/p-1', { id: 'p-1', status: 'connected' }));
  backend.route(on('POST', '/broadcast', { status: 201, json: { id: 'b-new' } }));
  backend.route(on('POST', '/broadcast/b-new/start', started(2)));
  await page.goto('/dashboard/broadcast');
  await page.getByRole('button', { name: 'New Broadcast' }).click();
  await page.getByLabel('Campaign Name *').fill('December promo');
  await page.getByLabel('Message *').fill('Hello');
  await page.getByLabel('Phone numbers, one per line').fill('628111000111\n0822 2000-222');
  await page.getByRole('button', { name: 'Send to 2 recipients' }).click();

  await expect(toasts(page).getByText('Sending to 2 recipients')).toBeVisible();
  expect(sentBody(backend, 'POST', '/broadcast')).toMatchObject({
    profileId: 'p-1',
    name: 'December promo',
    message: { type: 'text', text: 'Hello' },
    // Numbers as typed, spaces and dashes taken out: the server reads a local 0 as its default country code.
    recipients: { type: 'contacts', value: ['628111000111', '08222000222'] },
  });
  expect(posted(backend, '/broadcast/b-new/start')).toBe(true);
  expect(sentByPage(backend)).toEqual([]);
});

test('Send starts a draft on the server', async ({ page, backend }) => {
  backend.route(get('/broadcast', [row('b-1', 'October promo', 'draft')]));
  backend.route(get('/profiles/p-1', { id: 'p-1', status: 'connected' }));
  backend.route(on('POST', '/broadcast/b-1/start', started(1)));
  await page.goto('/dashboard/broadcast');
  await page.getByRole('button', { name: 'Send this broadcast now' }).click();

  await expect(toasts(page).getByText('Sending to 1 recipient', { exact: true })).toBeVisible();
  expect(posted(backend, '/broadcast/b-1/start')).toBe(true);
  expect(sentByPage(backend)).toEqual([]);
});

test('Resend sends a copy of a finished broadcast, as a new one', async ({ page, backend }) => {
  backend.route(get('/broadcast', [row('b-2', 'September promo', 'completed', { total: 1, sent: 1 })]));
  backend.route(get('/profiles/p-1', { id: 'p-1', status: 'connected' }));
  backend.route(on('POST', '/broadcast', { status: 201, json: { id: 'b-copy' } }));
  backend.route(on('POST', '/broadcast/b-copy/start', started(1)));
  await page.goto('/dashboard/broadcast');
  await page.getByRole('button', { name: 'Resend this broadcast' }).click();

  await expect(toasts(page).getByText('Sending to 1 recipient', { exact: true })).toBeVisible();
  expect(sentBody(backend, 'POST', '/broadcast')).toMatchObject({
    profileId: 'p-1',
    name: 'September promo',
    recipients: { type: 'contacts', value: ['628111000111@s.whatsapp.net'] },
  });
  expect(posted(backend, '/broadcast/b-2/start')).toBe(false);
  expect(sentByPage(backend)).toEqual([]);
});

test('a sending broadcast shows its counts as the server moves them, and can be paused or cancelled', async ({ page, backend }) => {
  // The first read finds 1 sent, every later one 2: only a page that reads the list again shows 2.
  let reads = 0;
  backend.route(on('GET', '/broadcast', () => ({ json: [row('b-3', 'Flash sale', 'running', { total: 3, sent: ++reads === 1 ? 1 : 2, failed: 0 })] })));
  backend.route(on('POST', '/broadcast/b-3/pause', { json: { success: true } }));
  backend.route(on('POST', '/broadcast/b-3/cancel', { json: { success: true } }));
  await page.goto('/dashboard/broadcast');
  await expect(page.getByText('2 sent')).toBeVisible({ timeout: 8000 });

  await page.getByRole('button', { name: 'Pause broadcast Flash sale' }).click();
  await expect.poll(() => posted(backend, '/broadcast/b-3/pause')).toBe(true);
  await page.getByRole('button', { name: 'Cancel broadcast Flash sale' }).click();
  await expect.poll(() => posted(backend, '/broadcast/b-3/cancel')).toBe(true);
});
