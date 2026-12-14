// Quick replies: in the chat, `/` at the start of the message or the button beside it offers the chat's number's saved
// answers, and a pick goes into the message box to edit, never out by itself. On the Templates page's Quick replies tab
// an owner or admin adds, changes and deletes them; the other roles only see them.
import { test, expect, get, on, requestEnded, toasts, ME, PROFILE, type FakeBackend } from './support/fixtures';
import type { Page } from '@playwright/test';

const LINE_2 = { ...PROFILE, id: 'p-2', name: 'Line 2', displayName: 'Line 2', phoneNumber: '628120000002' };
const JID = '628111000111@s.whatsapp.net';
const chat = (id: string, profileId: string, text: string, minute: number) => ({
  id, profileId, jid: JID, name: 'Pak Joko', type: 'user', unreadCount: 0, status: 'open', assignedUserId: null, assignedUser: null,
  lastMessageAt: new Date(Date.UTC(2026, 10, 1, 3, minute)).toISOString(),
  lastMessage: { content: { text }, type: 'text', direction: 'incoming', status: 'received', timestamp: new Date(Date.UTC(2026, 10, 1, 3, minute)).toISOString() },
});
// As the API lists them, by shortcut. One is saved without the leading `/`: the composer finds it the same way.
const reply = (id: string, shortcut: string, title: string, message: string) => ({ id, profileId: PROFILE.id, shortcut, title, message });
const REPLIES = [
  reply('q-1', '/greeting', 'Greeting', 'Hello! How can I help you today?'),
  reply('q-2', '/thanks', 'Thank you', 'Thank you for contacting us!'),
  reply('q-3', 'hours', 'Opening hours', 'We are open 8 to 9, Monday to Saturday.'),
];

/** The fake API's quick replies, by profile, which the Templates tab changes. */
function quickReplies(backend: FakeBackend, rows = REPLIES) {
  const state = { rows: [...rows] };
  backend.route(on('GET', '/autoreply/quick-replies', (req) => ({ json: state.rows.filter((r) => r.profileId === req.query.get('profileId')) })));
  return state;
}
const askedFor = (backend: FakeBackend) =>
  backend.requests.filter((r) => r.method === 'GET' && r.path === '/autoreply/quick-replies').map((r) => r.query.get('profileId'));
const textSends = (backend: FakeBackend) =>
  backend.requests.filter((r) => r.method === 'POST' && r.path === '/messages/text').map((r) => JSON.parse(r.body!.toString()));

async function openChat(page: Page, backend: FakeBackend) {
  backend.route(get('/conversations', { conversations: [chat('c-1', PROFILE.id, 'Hello', 1)], total: 1 }));
  backend.route(get('/messages/conversation/c-1', { messages: [], hasMore: false }));
  const loaded = requestEnded(page, '/messages/conversation/c-1');
  await page.goto('/dashboard/chat?profile=p-1&conv=c-1');
  await loaded;
  return page.getByPlaceholder('Type a message');
}
const list = (page: Page) => page.getByRole('listbox', { name: 'Quick replies' });

test.describe('a member', () => {
  test.use({ user: { ...ME, role: 'member' } });

  test('types / to pick a quick reply by shortcut or title, with the keyboard; nothing is sent until they send', async ({ page, backend }) => {
    quickReplies(backend);
    backend.route(on('POST', '/messages/text', { status: 201, json: { success: true, messageId: 'm-9', conversationId: 'c-1', status: 'sent' } }));
    const box = await openChat(page, backend);

    await box.fill('/');
    await expect(list(page).getByRole('option')).toHaveCount(3);
    expect(askedFor(backend)).toEqual([PROFILE.id]);
    // By shortcut, saved with the `/` or without; then by title.
    await box.pressSequentially('ho');
    await expect(list(page).getByRole('option')).toHaveText([/^\/hours\s*Opening hours/]);
    await box.fill('/thank');
    await expect(list(page).getByRole('option')).toHaveText([/^\/thanks\s*Thank you/]);
    await box.fill('/open');
    await expect(list(page).getByRole('option')).toHaveText([/Opening hours/]);

    // ↓ and ↑ move through the list; the box keeps the focus and names the option shown as chosen.
    await box.fill('/');
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp']) await box.press(key);
    const thanks = list(page).getByRole('option', { name: /Thank you/ });
    await expect(thanks).toHaveAttribute('aria-selected', 'true');
    await expect(box).toHaveAttribute('aria-activedescendant', (await thanks.getAttribute('id'))!);
    await box.press('Enter');
    await expect(box).toHaveValue('Thank you for contacting us!');
    await expect(list(page)).toHaveCount(0);

    // A `/…` that matches nothing: Enter sends nothing, Esc closes the list, and then Enter sends it as written.
    await box.fill('/zz');
    await expect(page.getByRole('status').filter({ hasText: 'No quick reply matches /zz.' })).toBeVisible();
    await box.press('Enter');
    await expect(box).toHaveValue('/zz'); // a send would have emptied it
    await box.press('Escape');
    await expect(page.getByText('No quick reply matches /zz.')).toHaveCount(0);
    expect(textSends(backend)).toEqual([]);
    const sent = requestEnded(page, '/messages/text');
    await box.press('Enter');
    await sent;
    expect(textSends(backend)).toEqual([{ profileId: PROFILE.id, to: JID, text: '/zz' }]);
  });

  test('is told when the number has none, with no link to add one', async ({ page, backend }) => {
    quickReplies(backend, []);
    const box = await openChat(page, backend);
    await box.fill('/');
    await expect(page.getByRole('status').filter({ hasText: 'This number has no quick replies yet.' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Add quick replies' })).toHaveCount(0);
  });
});

test('the button opens the list on what is written, and a click adds the reply after it', async ({ page, backend }) => {
  quickReplies(backend);
  const box = await openChat(page, backend);
  await box.fill('Hi Pak Joko,');
  await page.getByRole('button', { name: 'Quick replies' }).click();
  await expect(list(page).getByRole('option')).toHaveCount(3);
  await list(page).getByRole('option', { name: /Opening hours/ }).click();
  await expect(box).toHaveValue('Hi Pak Joko, We are open 8 to 9, Monday to Saturday.');
  await expect(box).toBeFocused();
  await expect(list(page)).toHaveCount(0);

  // The button closes it too, and typing closes a list the button opened.
  await page.getByRole('button', { name: 'Quick replies' }).click();
  await expect(list(page)).toBeVisible();
  await page.getByRole('button', { name: 'Quick replies' }).click();
  await expect(list(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Quick replies' }).click();
  await box.press('!');
  await expect(list(page)).toHaveCount(0);
});

test('"All numbers": each chat offers its own number\'s quick replies, and an admin is linked to add the first', async ({ page, backend }) => {
  quickReplies(backend); // Line 2 has none
  backend.route(get('/profiles', [PROFILE, LINE_2]));
  backend.route(get('/templates', [])); // the Templates page the link opens reads them too
  backend.route(on('GET', '/conversations', (req) => {
    const rows = [chat('c-1', PROFILE.id, 'Hello from line one', 1), chat('c-2', LINE_2.id, 'Hi from line two', 2)];
    const profileId = req.query.get('profileId');
    return { json: { conversations: rows.filter((c) => !profileId || c.profileId === profileId), total: 2 } };
  }));
  for (const id of ['c-1', 'c-2']) backend.route(get(`/messages/conversation/${id}`, { messages: [], hasMore: false }));
  await page.goto('/dashboard/chat?profile=all');
  const box = page.getByPlaceholder('Type a message');

  await page.getByText('Hello from line one', { exact: true }).click();
  await box.fill('/');
  await expect(list(page).getByRole('option')).toHaveCount(3);

  await page.getByText('Hi from line two', { exact: true }).click();
  await expect(page.getByText(/· via Line 2$/)).toBeVisible();
  await box.fill('');
  await box.fill('/');
  await expect(page.getByRole('status').filter({ hasText: 'This number has no quick replies yet.' })).toBeVisible();
  expect([...new Set(askedFor(backend))]).toEqual([PROFILE.id, LINE_2.id]);

  await page.getByRole('link', { name: 'Add quick replies' }).click();
  await expect(page).toHaveURL(/\/dashboard\/templates\?tab=quick-replies&profile=p-2$/);
  await expect(page.getByRole('tab', { name: 'Quick replies', selected: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Number' })).toHaveText('Line 2');
  await expect(page.getByRole('heading', { name: 'No quick replies yet' })).toBeVisible();
  expect(askedFor(backend).at(-1)).toBe(LINE_2.id);
});

test('an admin adds, edits and deletes quick replies on the Templates page, and is told a shortcut is taken', async ({ page, backend }) => {
  const state = quickReplies(backend);
  const bodies: Array<{ method: string; path: string; body: unknown }> = [];
  const keep = (method: string, path: string, body: unknown) => bodies.push({ method, path, body });
  backend.route(on('POST', '/autoreply/quick-replies', (req) => {
    const body = JSON.parse(String(req.body));
    keep('POST', req.path, body);
    if (state.rows.some((r) => r.profileId === body.profileId && r.shortcut === body.shortcut)) {
      return { status: 409, json: { statusCode: 409, message: 'The profile already has a quick reply with this shortcut', error: 'Conflict' } };
    }
    const row = { id: 'q-new', ...body };
    state.rows.push(row);
    return { status: 201, json: row };
  }));
  backend.route(on('PUT', /^\/autoreply\/quick-replies\/[^/]+$/, (req) => {
    const body = JSON.parse(String(req.body));
    keep('PUT', req.path, body);
    const i = state.rows.findIndex((r) => req.path.endsWith(`/${r.id}`));
    state.rows[i] = { ...state.rows[i], ...body };
    return { json: state.rows[i] };
  }));
  backend.route(on('DELETE', /^\/autoreply\/quick-replies\/[^/]+$/, (req) => {
    keep('DELETE', req.path, null);
    state.rows = state.rows.filter((r) => !req.path.endsWith(`/${r.id}`));
    return { json: { success: true } };
  }));
  backend.route(get('/templates', []));
  await page.goto('/dashboard/templates');
  await page.getByRole('tab', { name: 'Quick replies' }).click();
  await expect(page).toHaveURL(/\?tab=quick-replies$/);
  const rows = page.getByRole('list', { name: 'Quick replies' }).getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'Create Template' })).toHaveCount(0);

  // Add: a shortcut the number has is refused with the server's reason, and the form stays open to change it.
  await page.getByRole('button', { name: 'Add quick reply' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add quick reply' });
  await dialog.getByLabel('Shortcut').fill('/thanks');
  await dialog.getByLabel('Title').fill('Address');
  await dialog.getByLabel('Message').fill('Jl. Example 1\nOpen daily');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('The profile already has a quick reply with this shortcut');
  await dialog.getByLabel('Shortcut').fill('/address');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(toasts(page).getByText('Quick reply added')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(4);

  // Edit: the form holds the reply as it is; the change goes out whole.
  await page.getByRole('button', { name: 'Edit /greeting' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit quick reply' });
  await expect(edit.getByLabel('Shortcut')).toHaveValue('/greeting');
  await edit.getByLabel('Title').fill('Welcome');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(toasts(page).getByText('Quick reply saved')).toBeVisible();
  await expect(page.getByText('Welcome', { exact: true })).toBeVisible();

  // Delete, after the browser's confirm.
  page.once('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Delete /thanks' }).click();
  await expect(toasts(page).getByText('Quick reply deleted')).toBeVisible();
  await expect(rows).toHaveCount(3);

  expect(bodies).toEqual([
    { method: 'POST', path: '/autoreply/quick-replies', body: { profileId: PROFILE.id, shortcut: '/thanks', title: 'Address', message: 'Jl. Example 1\nOpen daily' } },
    { method: 'POST', path: '/autoreply/quick-replies', body: { profileId: PROFILE.id, shortcut: '/address', title: 'Address', message: 'Jl. Example 1\nOpen daily' } },
    { method: 'PUT', path: '/autoreply/quick-replies/q-1', body: { shortcut: '/greeting', title: 'Welcome', message: 'Hello! How can I help you today?' } },
    { method: 'DELETE', path: '/autoreply/quick-replies/q-2', body: null },
  ]);
});

for (const role of ['member', 'viewer']) {
  test.describe(`a ${role}`, () => {
    test.use({ user: { ...ME, role } });

    test('sees the quick replies on the Templates page, without controls to change them', async ({ page, backend }) => {
      quickReplies(backend);
      backend.route(get('/templates', []));
      await page.goto('/dashboard/templates?tab=quick-replies');
      await expect(page.getByRole('list', { name: 'Quick replies' }).getByRole('listitem')).toHaveCount(3);
      await expect(page.getByRole('button', { name: 'Add quick reply' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^(Edit|Delete) / })).toHaveCount(0);
    });
  });
}
