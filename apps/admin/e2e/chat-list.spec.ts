// The chat list comes 50 chats at a time, the latest first: the older ones load on demand, and a search asks the
// server, which looks through every chat of the profile and not only the ones loaded.
import { test, expect, on, PROFILE, type FakeBackend } from './support/fixtures';
import type { Page } from '@playwright/test';

const chat = (i: number) => ({
  id: `conv-${i}`, profileId: PROFILE.id, jid: `6281100${String(i).padStart(5, '0')}@s.whatsapp.net`, name: `Customer ${i}`,
  type: 'user', unreadCount: 0, lastMessageAt: new Date(Date.UTC(2026, 10, 1) - i * 60_000).toISOString(),
});
const LATEST = Array.from({ length: 50 }, (_, i) => chat(i + 1));
const OLDER = chat(51);
/** A chat's row in the list: its name is a heading, after the icon of a one-to-one chat. */
const row = (page: Page, i: number) => page.getByRole('heading', { level: 4, name: new RegExp(` Customer ${i}$`) });
const asked = (backend: FakeBackend, param: string) =>
  backend.requests.filter((r) => r.path === '/conversations').map((r) => r.query.get(param));

test('older chats load on demand, below the latest 50', async ({ page, backend }) => {
  backend.route(on('GET', '/conversations', (req) => ({
    json: { conversations: req.query.get('offset') === '50' ? [OLDER] : LATEST, total: 51 },
  })));
  await page.goto('/dashboard/chat?profile=p-1');
  await expect(row(page, 50)).toBeVisible();
  await expect(row(page, 51)).toHaveCount(0);
  await page.getByRole('button', { name: 'Load older chats' }).click();
  await expect(row(page, 51)).toBeVisible();
  await expect(row(page, 1)).toBeVisible(); // the latest stay
  await expect(page.getByRole('button', { name: 'Load older chats' })).toHaveCount(0);
  expect(asked(backend, 'offset')).toContain('50');
});

test('a search finds a chat that is not loaded, through the server', async ({ page, backend }) => {
  backend.route(on('GET', '/conversations', (req) => ({
    json: req.query.get('search') === 'Customer 51' ? { conversations: [OLDER], total: 1 } : { conversations: LATEST, total: 51 },
  })));
  await page.goto('/dashboard/chat?profile=p-1');
  await expect(row(page, 50)).toBeVisible();
  await page.getByRole('textbox', { name: 'Search conversations' }).fill('Customer 51');
  await expect(row(page, 51)).toBeVisible();
  await expect(row(page, 50)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Load older chats' })).toHaveCount(0); // a search shows its answer whole
  expect(asked(backend, 'search')).toContain('Customer 51');
});
