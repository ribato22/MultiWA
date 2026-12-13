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

test('a broadcast the send gate paused says why, and when it goes on by itself', async ({ page, backend }) => {
  backend.route(get('/broadcast', [
    { ...row('b-4', 'Year-end promo', 'paused', { total: 3, sent: 1 }), pauseReason: 'DAILY_LIMIT_REACHED', resumeAt: '2026-12-13T17:00:00.000Z' },
    row('b-5', 'Paused by hand', 'paused', { total: 2, sent: 1 }),
  ]));
  await page.goto('/dashboard/broadcast');

  await expect(page.getByText('daily limit reached, goes on Dec 14, 2026')).toBeVisible(); // 00:00 WIB
  await expect(page.getByText(/goes on \w{3} \d/)).toHaveCount(1); // one a person paused waits for a person
});

// Tags and "all" are read by the server when the broadcast starts: the page sends who, not a list. A tagged count is
// the server's too, since a contact can carry more than one of the tags.
const contacts = (total: number, tagged: (tags: string[]) => number) =>
  on('GET', '/contacts', (req) => {
    const tags = req.query.getAll('tags');
    if (tags.length) return { json: { contacts: [], total: tagged(tags) } };
    return { json: { contacts: [{ id: 'c-1', name: 'Ana', phone: '628111000111', tags: [] }], total } };
  });

test('a broadcast to every contact with a chosen tag sends the tags, and counts them as the server does', async ({ page, backend }) => {
  backend.route(get('/broadcast', []));
  backend.route(get('/profiles/p-1', { id: 'p-1', status: 'connected' }));
  backend.route(get('/contacts/tags', [{ tag: 'vip', count: 7 }, { tag: 'new', count: 3 }]));
  backend.route(contacts(1, (tags) => (tags.length === 2 ? 9 : 7)));
  backend.route(on('POST', '/broadcast', { status: 201, json: { id: 'b-new' } }));
  backend.route(on('POST', '/broadcast/b-new/start', started(9)));
  await page.goto('/dashboard/broadcast');
  await page.getByRole('button', { name: 'New Broadcast' }).click();
  await page.getByLabel('Campaign Name *').fill('VIP promo');
  await page.getByLabel('Message *').fill('Hello');
  await page.getByRole('tab', { name: 'Tags' }).click();
  await page.getByRole('checkbox', { name: /^vip/ }).check();
  await expect(page.getByRole('button', { name: 'Send to 7 recipients' })).toBeVisible();
  await page.getByRole('checkbox', { name: /^new/ }).check();
  await page.getByRole('button', { name: 'Send to 9 recipients' }).click();

  await expect(toasts(page).getByText('Sending to 9 recipients')).toBeVisible();
  expect(sentBody(backend, 'POST', '/broadcast')).toMatchObject({ recipients: { type: 'tags', value: ['vip', 'new'] } });
  expect(posted(backend, '/broadcast/b-new/start')).toBe(true);
});

test('the contact picker says how many it holds, and All contacts reaches every one', async ({ page, backend }) => {
  backend.route(get('/broadcast', []));
  backend.route(get('/profiles/p-1', { id: 'p-1', status: 'connected' }));
  backend.route(contacts(1500, () => 0));
  backend.route(on('POST', '/broadcast', { status: 201, json: { id: 'b-new' } }));
  backend.route(on('POST', '/broadcast/b-new/start', started(1500)));
  await page.goto('/dashboard/broadcast');
  await page.getByRole('button', { name: 'New Broadcast' }).click();
  await page.getByLabel('Campaign Name *').fill('Everyone');
  await page.getByLabel('Message *').fill('Hello');
  await page.getByRole('tab', { name: 'Contacts (1,500)' }).click();
  await expect(page.getByText('This list holds the 1 most recently updated of 1,500 contacts.')).toBeVisible();

  await page.getByRole('tab', { name: 'All contacts' }).click();
  await expect(page.getByText('Every contact of this number, as they are when it starts: 1,500 now.')).toBeVisible();
  await page.getByRole('button', { name: 'Send to 1,500 recipients' }).click();

  await expect(toasts(page).getByText('Sending to 1,500 recipients')).toBeVisible();
  expect(sentBody(backend, 'POST', '/broadcast')).toMatchObject({ recipients: { type: 'all', value: [] } });
});

test('a scheduled broadcast is scheduled on the server, at the time in the browser\'s time zone, and not started', async ({ page, backend }) => {
  // No /profiles/p-1 route: a broadcast for later does not need the number connected now.
  backend.route(get('/broadcast', []));
  backend.route(on('POST', '/broadcast', { status: 201, json: { id: 'b-new' } }));
  backend.route(on('POST', '/broadcast/b-new/schedule', { json: { id: 'b-new', status: 'scheduled' } }));
  await page.goto('/dashboard/broadcast');
  await page.getByRole('button', { name: 'New Broadcast' }).click();
  await page.getByLabel('Campaign Name *').fill('New year');
  await page.getByLabel('Message *').fill('Hello');
  await page.getByLabel('Phone numbers, one per line').fill('628111000111');
  await page.getByRole('radio', { name: 'Schedule' }).click();

  // A time gone by is refused before anything is created.
  await page.getByLabel('Send at').fill('2020-01-01T09:00');
  await page.getByRole('button', { name: 'Schedule for 1 recipient' }).click();
  // The dialog stays open, and hides the rest of the page (the toasts' region too) from the accessibility tree. Exact:
  // the screen reader's announcement holds the same words.
  await expect(page.getByText('Please choose a time in the future', { exact: true })).toBeVisible();
  expect(posted(backend, '/broadcast')).toBe(false);

  await page.getByLabel('Send at').fill('2099-12-24T09:30');
  await page.getByRole('button', { name: 'Schedule for 1 recipient' }).click();
  await expect(toasts(page).getByText('Broadcast scheduled')).toBeVisible();
  // 09:30 in Jakarta, the browser's zone here
  expect(sentBody(backend, 'POST', '/broadcast/b-new/schedule')).toEqual({ scheduledAt: '2099-12-24T02:30:00.000Z' });
  expect(posted(backend, '/broadcast/b-new/start')).toBe(false);
});

test('a scheduled broadcast says who it goes to and when it starts, and can be cancelled', async ({ page, backend }) => {
  backend.route(get('/broadcast', [{
    ...row('b-4', 'Year end', 'scheduled', { total: 7 }),
    recipients: { type: 'tags', value: ['vip', 'new'] },
    scheduledAt: '2099-12-24T02:30:00.000Z',
  }]));
  backend.route(on('POST', '/broadcast/b-4/cancel', { json: { success: true } }));
  await page.goto('/dashboard/broadcast');
  await expect(page.getByText('Tagged vip, new · 7 recipients · starts Dec 24, 2099, 09:30')).toBeVisible();

  await page.getByRole('button', { name: 'Cancel broadcast Year end' }).click();
  await expect.poll(() => posted(backend, '/broadcast/b-4/cancel')).toBe(true);
});
