// The team inbox: the chat list starts on everyone's open chats and filters by status and assignee on the server; an
// agent assigns, resolves and snoozes the open chat, and a change made elsewhere (conversation:update) moves its row.
import { test, expect, on, get, ME, PROFILE, type FakeBackend } from './support/fixtures';
import { sentBody } from './support/customers';
import type { Page } from '@playwright/test';

const AT = '2026-11-01T03:00:00.000Z';
const chat = (i: number, over: Record<string, unknown> = {}) => ({
  id: `conv-${i}`, profileId: PROFILE.id, jid: `62811000000${i}@s.whatsapp.net`, name: `Customer ${i}`,
  type: 'user', unreadCount: 0, lastMessageAt: AT, status: 'open', snoozedUntil: null, assignedUserId: null, assignedUser: null, ...over,
});
const MIA = { id: 'u-mia', name: 'Mia Member', email: 'mia@example.com', role: 'member', isActive: true };
const triage = (id: string, over: Record<string, unknown>) => ({
  id, profileId: PROFILE.id, status: 'open', snoozedUntil: null, assignedUserId: null, assignedUser: null, ...over,
});

const row = (page: Page, i: number) => page.getByRole('heading', { level: 4, name: new RegExp(` Customer ${i}$`) });
const listAsked = (backend: FakeBackend) =>
  backend.requests.filter((r) => r.path === '/conversations').map((r) => `${r.query.get('status')}|${r.query.get('assignee')}`);

async function openChat(page: Page, backend: FakeBackend) {
  backend.route(get('/conversations', { conversations: [chat(1), chat(2)], total: 2 }));
  backend.route(get('/organizations/members', [{ ...ME, isActive: true }, MIA]));
  backend.route(get('/messages/conversation/conv-1', { messages: [], hasMore: false }));
  await page.goto(`/dashboard/chat?profile=${PROFILE.id}`);
  await row(page, 1).click();
  await expect(page.getByRole('button', { name: 'Resolve' })).toBeVisible();
}

test('the list starts on open chats, and its filters ask the server', async ({ page, backend }) => {
  backend.route(get('/conversations', { conversations: [chat(1)], total: 1 }));
  await page.goto(`/dashboard/chat?profile=${PROFILE.id}`);
  await expect(row(page, 1)).toBeVisible();
  expect(listAsked(backend)).toEqual(['open|null']);

  await page.getByRole('tab', { name: 'Mine' }).click();
  await expect.poll(() => listAsked(backend)).toContain('open|me');
  await page.getByRole('combobox', { name: 'Show chats with status' }).click();
  await page.getByRole('option', { name: 'All statuses' }).click();
  await expect.poll(() => listAsked(backend)).toContain('null|me');
  await page.getByRole('tab', { name: 'Unassigned' }).click();
  await expect.poll(() => listAsked(backend)).toContain('null|unassigned');
});

test('an agent resolves the open chat, which leaves the list of open chats', async ({ page, backend }) => {
  backend.route(on('PATCH', '/conversations/conv-1', { json: triage('conv-1', { status: 'resolved' }) }));
  await openChat(page, backend);
  await page.getByRole('button', { name: 'Resolve' }).click();
  await expect(page.getByRole('button', { name: 'Reopen' })).toBeVisible();
  await expect(page.getByText(/· Resolved$/)).toBeVisible(); // under the chat's name
  expect(sentBody(backend, 'PATCH', '/conversations/conv-1')).toEqual({ status: 'resolved' });
  await expect(row(page, 1)).toHaveCount(0);
  await expect(row(page, 2)).toBeVisible();
});

test('an agent assigns the chat to a teammate and snoozes it until tomorrow 08:00', async ({ page, backend }) => {
  backend.route(on('PATCH', '/conversations/conv-1', (req) => {
    const body = JSON.parse(req.body!.toString());
    return { json: body.assignedUserId ? triage('conv-1', { assignedUserId: MIA.id, assignedUser: { id: MIA.id, name: MIA.name } }) : triage('conv-1', body) };
  }));
  await openChat(page, backend);

  await page.getByRole('combobox', { name: 'Assignee' }).click();
  await page.getByRole('option', { name: 'Mia Member' }).click();
  await expect(page.getByRole('combobox', { name: 'Assignee' })).toHaveText('Mia Member');
  expect(sentBody(backend, 'PATCH', '/conversations/conv-1')).toEqual({ assignedUserId: MIA.id });

  await page.getByRole('button', { name: 'Other statuses' }).click();
  await page.getByRole('menuitem', { name: 'Tomorrow, 08:00' }).click();
  await expect.poll(() => backend.requests.filter((r) => r.method === 'PATCH').length).toBe(2);
  const snooze = JSON.parse(backend.requests.filter((r) => r.method === 'PATCH')[1].body!.toString());
  expect(snooze.status).toBe('snoozed');
  expect(new Date(snooze.snoozedUntil).getTime()).toBeGreaterThan(Date.now());
  // 08:00 where the browser is: its time zone is not this process's.
  const hhmm = await page.evaluate((iso) => [new Date(iso).getHours(), new Date(iso).getMinutes()], snooze.snoozedUntil);
  expect(hhmm).toEqual([8, 0]);
  await expect(page.getByText(/· Snoozed until /)).toBeVisible();
});

test('a change made elsewhere moves the chat: one put on pending leaves the open list', async ({ page, backend }) => {
  await openChat(page, backend);
  await expect.poll(() => backend.joined).toContain(PROFILE.id);
  // The page reads the list again after each update: the API answers it as it is by then.
  const mia = { assignedUserId: MIA.id, assignedUser: { id: MIA.id, name: MIA.name } };
  backend.route(get('/conversations', { conversations: [chat(1)], total: 1 }));
  backend.emitToProfile(PROFILE.id, 'conversation:update', triage('conv-2', { status: 'pending' }));
  await expect(row(page, 2)).toHaveCount(0);
  backend.route(get('/conversations', { conversations: [chat(1, mia)], total: 1 }));
  backend.emitToProfile(PROFILE.id, 'conversation:update', triage('conv-1', mia));
  await expect(page.getByRole('combobox', { name: 'Assignee' })).toHaveText('Mia Member');
});

test.describe('a viewer', () => {
  test.use({ user: { ...ME, role: 'viewer' } });

  test('sees the status and the assignee, and changes neither', async ({ page, backend }) => {
    backend.route(get('/conversations', { conversations: [chat(1, { assignedUserId: MIA.id, assignedUser: { id: MIA.id, name: MIA.name } })], total: 1 }));
    backend.route(get('/messages/conversation/conv-1', { messages: [], hasMore: false }));
    await page.goto(`/dashboard/chat?profile=${PROFILE.id}`);
    await row(page, 1).click();
    await expect(page.getByText('Open · Mia Member')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Resolve' })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Assignee' })).toHaveCount(0);
  });
});
