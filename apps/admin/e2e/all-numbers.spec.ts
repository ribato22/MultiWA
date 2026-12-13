// With more than one number, the broadcast list and the analytics page cover every number, not just the first, and the
// analytics page one number when it is picked.
import { test, expect, get, on, PROFILE } from './support/fixtures';

const LINE_2 = { ...PROFILE, id: 'p-2', name: 'Line 2', displayName: 'Line 2', phoneNumber: '628120000002' };
const forNumber = <T,>(answers: Record<string, T>) => (req: { query: URLSearchParams }) => ({ json: answers[req.query.get('profileId') ?? ''] ?? [] });

test('the broadcast list shows the broadcasts of every number, newest first, each with its number', async ({ page, backend }) => {
  const broadcast = (id: string, profileId: string, name: string, createdAt: string) => ({
    id, profileId, name, status: 'completed', stats: { total: 1, sent: 1 }, createdAt,
    recipients: { type: 'contacts', value: ['628111000111'] }, message: { type: 'text', text: 'Hi' },
  });
  backend.route(get('/profiles', [PROFILE, LINE_2]));
  backend.route(on('GET', '/broadcast', forNumber({
    'p-1': [broadcast('b-1', 'p-1', 'October promo', '2026-10-01T03:00:00.000Z')],
    'p-2': [broadcast('b-2', 'p-2', 'November promo', '2026-11-01T03:00:00.000Z')],
  })));
  await page.goto('/dashboard/broadcast');

  await expect(page.getByText(/^(October|November) promo$/)).toHaveText(['November promo', 'October promo']);
  await expect(page.getByText(/1 recipient · Line 2 ·/)).toBeVisible();
  await expect(page.getByText(/1 recipient · Line 1 ·/)).toBeVisible();
});

test('analytics for all numbers adds up the messages, the new contacts and the automations of every number', async ({ page, backend }) => {
  backend.route(get('/profiles', [PROFILE, LINE_2]));
  backend.route(on('GET', '/statistics/messages/trend', forNumber({
    'p-1': [{ period: '2026-12-01', incoming: 2, outgoing: 1 }],
    'p-2': [{ period: '2026-12-01', incoming: 4, outgoing: 0 }, { period: '2026-12-02', incoming: 1, outgoing: 1 }],
  })));
  backend.route(on('GET', '/statistics/contacts', forNumber({
    'p-1': { total: 10, growth: [{ date: '2026-12-01', count: 2 }] },
    'p-2': { total: 20, growth: [{ date: '2026-12-02', count: 3 }] },
  })));
  backend.route(on('GET', '/automation', forNumber({
    'p-1': [{ id: 'r-1', name: 'Hello', isActive: true, triggerType: 'all', stats: {} }],
    'p-2': [{ id: 'r-2', name: 'Orders', isActive: false, triggerType: 'keyword', stats: {} }],
  })));
  await page.goto('/dashboard/analytics');

  await expect(page.getByText('9 total')).toBeVisible();
  await expect(page.getByText('5 new contacts')).toBeVisible();
  await expect(page.getByText('Automations', { exact: true }).locator('xpath=following-sibling::p')).toHaveText('2');
});

test('analytics for one number counts that number only, in its cards too', async ({ page, backend }) => {
  backend.route(get('/profiles', [PROFILE, LINE_2]));
  backend.route(on('GET', '/statistics/dashboard', (req) => ({
    json: req.query.get('profileId') === 'p-2'
      ? { profiles: { total: 1, connected: 1 }, messages: { total: 7, today: 1 }, contacts: { total: 20 }, broadcasts: { total: 1 } }
      : { profiles: { total: 2, connected: 1 }, messages: { total: 30, today: 4 }, contacts: { total: 30 }, broadcasts: { total: 3 } },
  })));
  await page.goto('/dashboard/analytics');
  await expect(page.getByText('Across 2 profiles')).toBeVisible();

  await page.getByRole('combobox').first().click();
  await page.getByRole('option', { name: 'Line 2' }).click();
  await expect(page.getByText('Across 1 profile', { exact: true })).toBeVisible();
  // Before the pick the page asks for no profile (twice under `next dev`'s strict mode), then for the one picked.
  const asked = backend.requests.filter((r) => r.path === '/statistics/dashboard').map((r) => r.query.get('profileId'));
  expect(asked[0]).toBeNull();
  expect(asked.filter((id) => id !== null)).toEqual(['p-2']);
});

