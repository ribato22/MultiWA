// The inbox's "All numbers": the chats of every number in one list, each row with its number, each number's unread
// count in the number picker, live updates from every number, and a reply that goes out from the chat's own number.
import { test, expect, on, get, requestEnded, PROFILE, type FakeBackend } from './support/fixtures';
import type { Page } from '@playwright/test';

const LINE_2 = { ...PROFILE, id: 'p-2', name: 'Line 2', displayName: 'Line 2', phoneNumber: '628120000002' };
// The same customer wrote to both numbers: each number's chat with them is a row of its own.
const JID = '628111000111@s.whatsapp.net';
const chat = (id: string, profileId: string, text: string, minute: number, unreadCount: number) => ({
  id, profileId, jid: JID, name: 'Pak Joko', type: 'user', unreadCount, status: 'open', assignedUserId: null, assignedUser: null,
  lastMessageAt: new Date(Date.UTC(2026, 10, 1, 3, minute)).toISOString(),
  lastMessage: { content: { text }, type: 'text', direction: 'incoming', status: 'received', timestamp: new Date(Date.UTC(2026, 10, 1, 3, minute)).toISOString() },
});

/** The fake backend's chats and unread counts, which a test changes as messages come in. */
function inbox(backend: FakeBackend) {
  const state = {
    chats: [chat('c-1', PROFILE.id, 'Hello from line one', 1, 2), chat('c-2', LINE_2.id, 'Hi from line two', 2, 3)],
    unread: { count: 5, byProfile: { [PROFILE.id]: 2, [LINE_2.id]: 3 } as Record<string, number> },
  };
  backend.route(get('/profiles', [PROFILE, LINE_2]));
  backend.route(on('GET', '/conversations', (req) => {
    const profileId = req.query.get('profileId');
    const rows = state.chats.filter((c) => !profileId || c.profileId === profileId).sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
    return { json: { conversations: rows, total: rows.length } };
  }));
  backend.route(on('GET', '/conversations/unread-count', () => ({ json: state.unread })));
  for (const id of ['c-1', 'c-2']) backend.route(get(`/messages/conversation/${id}`, { messages: [], hasMore: false }));
  return state;
}

/** The list's previews and its rows' numbers, top to bottom. */
const previews = (page: Page) => page.getByText(/^(Hello from line one|Hi from line two|Is my meter fixed\?)$/);
const numbers = (page: Page) => page.getByText(/^Line [12]$/);
const listAsked = (backend: FakeBackend) => backend.requests.filter((r) => r.path === '/conversations').map((r) => r.query.get('profileId'));
const textSends = (backend: FakeBackend) =>
  backend.requests.filter((r) => r.method === 'POST' && r.path === '/messages/text').map((r) => JSON.parse(r.body!.toString()));

test('"All numbers" lists every number\'s chats, each with its number, and the picker counts each number\'s unread', async ({ page, backend }) => {
  inbox(backend);
  await page.goto('/dashboard/chat');
  // The first number stays the default.
  await expect(previews(page)).toHaveText(['Hello from line one']);
  expect(listAsked(backend)).toEqual([PROFILE.id]);

  await page.getByRole('combobox', { name: 'Number' }).click();
  await expect(page.getByRole('option', { name: /^All numbers/ })).toContainText('5 unread');
  await expect(page.getByRole('option', { name: /^Line 1/ })).toContainText('2 unread');
  await expect(page.getByRole('option', { name: /^Line 2/ })).toContainText('3 unread');
  await page.getByRole('option', { name: /^All numbers/ }).click();

  await expect(previews(page)).toHaveText(['Hi from line two', 'Hello from line one']); // the latest first
  await expect(numbers(page)).toHaveText(['Line 2', 'Line 1']);
  expect(listAsked(backend).at(-1)).toBeNull(); // no profileId: every number's
});

test('every number\'s chats update live, a second number\'s too', async ({ page, backend }) => {
  const state = inbox(backend);
  await page.goto('/dashboard/chat?profile=all');
  await expect(previews(page)).toHaveText(['Hi from line two', 'Hello from line one']);
  await expect.poll(() => [...new Set(backend.joined)].sort()).toEqual([PROFILE.id, LINE_2.id]);

  // The customer writes to the first number again: its chat comes to the top, with one more unread message.
  state.chats[0] = { ...chat('c-1', PROFILE.id, 'Is my meter fixed?', 3, 3) };
  state.unread = { count: 6, byProfile: { [PROFILE.id]: 3, [LINE_2.id]: 3 } };
  const message = { id: 'm-1', messageId: 'wa-1', profileId: PROFILE.id, conversationId: 'c-1', type: 'text', direction: 'incoming', status: 'received', content: { text: 'Is my meter fixed?' }, timestamp: state.chats[0].lastMessageAt };
  backend.emitToProfile(PROFILE.id, 'message', { type: 'message:received', message, conversation: state.chats[0] });
  await expect(previews(page)).toHaveText(['Is my meter fixed?', 'Hi from line two']);
  await expect(numbers(page)).toHaveText(['Line 1', 'Line 2']);

  // And to the second number, whose chat is open (opening it read it): the message shows in it too.
  await page.getByText('Hi from line two', { exact: true }).click();
  await expect(page.getByText(/· via Line 2$/)).toBeVisible();
  state.chats[1] = { ...chat('c-2', LINE_2.id, 'Thank you!', 4, 0) };
  state.unread = { count: 3, byProfile: { [PROFILE.id]: 3 } };
  const reply = { ...message, id: 'm-2', messageId: 'wa-2', profileId: LINE_2.id, conversationId: 'c-2', content: { text: 'Thank you!' } };
  backend.emitToProfile(LINE_2.id, 'message', { type: 'message:received', message: reply, conversation: state.chats[1] });
  await expect(page.getByText('Thank you!', { exact: true })).toHaveCount(2); // in the list and in the open chat
  await expect(numbers(page)).toHaveText(['Line 2', 'Line 1']);

  // Each number's unread count follows.
  await page.getByRole('combobox', { name: 'Number' }).click();
  await expect(page.getByRole('option', { name: /^All numbers/ })).toContainText('3 unread');
  await expect(page.getByRole('option', { name: /^Line 1/ })).toContainText('3 unread');
  await expect(page.getByRole('option', { name: /^Line 2/ })).not.toContainText('unread');
});

test("a reply goes out from the chat's own number", async ({ page, backend }) => {
  inbox(backend);
  backend.route(on('POST', '/messages/text', { status: 201, json: { success: true, messageId: 'm-9', conversationId: 'c-2', status: 'sent', waMessageId: 'wa-9' } }));
  await page.goto('/dashboard/chat?profile=all');

  const send = async (text: string) => {
    const sent = requestEnded(page, '/messages/text');
    await page.getByPlaceholder('Type a message').fill(text);
    await page.getByRole('button', { name: 'Send message' }).click();
    await sent;
  };
  await page.getByText('Hi from line two', { exact: true }).click();
  await expect(page).toHaveURL(/profile=all/); // a reload keeps every number's chats
  await send('We are on it');
  await page.getByText('Hello from line one', { exact: true }).click();
  await expect(page.getByText(/· via Line 1$/)).toBeVisible();
  await send('Hello again');

  expect(textSends(backend)).toEqual([
    { profileId: LINE_2.id, to: JID, text: 'We are on it' },
    { profileId: PROFILE.id, to: JID, text: 'Hello again' },
  ]);
});
