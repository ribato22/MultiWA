// Settings → Organization: the time zone the organization's daily limits reset in and its automation hours follow. An
// owner or admin picks it from the zones the browser knows and sees the local time there; a member and a viewer read it.
import { test, expect, get, on, toasts, ME, type FakeBackend } from './support/fixtures';
import { expectAccessible } from './support/axe';
import type { Page } from '@playwright/test';

const ORG = { id: 'org-1', name: 'Acme', timezone: 'Asia/Jakarta' };
const NOW = new Date('2026-12-14T10:00:00Z');
const panel = (page: Page) => page.getByRole('tabpanel');
const zone = (page: Page) => panel(page).getByRole('combobox', { name: 'Time zone' });
const save = (page: Page) => panel(page).getByRole('button', { name: 'Save', exact: true });
/** The bodies of the organization saves, oldest first. */
const saves = (backend: FakeBackend) =>
  backend.requests.filter((r) => r.method === 'PUT' && r.path === '/organizations/current').map((r) => JSON.parse(String(r.body)));

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW); // timers run; Date answers NOW
});

test('an admin picks a time zone from the list, sees the local time there, and saves it', async ({ page, backend }) => {
  backend.route(get('/organizations/current', ORG));
  backend.route(on('PUT', '/organizations/current', (r) => ({ json: { ...ORG, ...JSON.parse(String(r.body)) } })));
  await page.goto('/dashboard/settings?tab=organization');
  await expect(page.getByRole('tab', { name: 'Organization', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(zone(page)).toHaveValue('Asia/Jakarta');
  await expect(panel(page).getByText('Local time there: Dec 14, 2026, 17:00')).toBeVisible();
  const listed = await panel(page).locator('datalist option').evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value));
  // Chrome lists some zones by their older names (Asia/Katmandu); a newer name typed in is known all the same.
  expect(listed).toEqual(expect.arrayContaining(['America/New_York', 'Europe/Berlin', 'Pacific/Chatham', 'UTC', 'Asia/Jakarta']));
  await expectAccessible(page, '[role="tabpanel"]');

  await zone(page).fill('America/New_Yo'); // still searching: no zone yet
  await expect(panel(page).getByText('Pick a time zone from the list.')).toBeVisible();
  await expect(save(page)).toBeDisabled();
  await zone(page).fill('America/New_York');
  await expect(panel(page).getByText('Local time there: Dec 14, 2026, 05:00')).toBeVisible();
  await save(page).click();
  await expect(toasts(page).getByText('Time zone saved')).toBeVisible();
  expect(saves(backend)).toEqual([{ timezone: 'America/New_York' }]);
  await expect(zone(page)).toHaveValue('America/New_York');
});

test('a time zone the server refuses says why, and nothing changes', async ({ page, backend }) => {
  backend.route(get('/organizations/current', ORG));
  backend.route(on('PUT', '/organizations/current', { status: 400, json: { message: ['timezone must be a valid IANA time-zone'] } }));
  await page.goto('/dashboard/settings?tab=organization');
  await zone(page).fill('Asia/Kathmandu');
  await expect(panel(page).getByText('Local time there: Dec 14, 2026, 15:45')).toBeVisible();
  await save(page).click();
  await expect(toasts(page).getByText('timezone must be a valid IANA time-zone')).toBeVisible();
  await expect(zone(page)).toHaveValue('Asia/Kathmandu'); // kept, to fix or try again
});

test('the tab says so when the organization cannot be read, and offers no form', async ({ page, backend }) => {
  backend.route(on('GET', '/organizations/current', { status: 500, json: { message: 'Internal server error' } }));
  await page.goto('/dashboard/settings?tab=organization');
  await expect(panel(page).getByRole('alert')).toHaveText('Internal server error');
  await expect(zone(page)).toHaveCount(0);
});

for (const role of ['member', 'viewer']) {
  test.describe(`a ${role}`, () => {
    test.use({ user: { ...ME, role } });

    test('reads the time zone and the local time there, but cannot change it', async ({ page, backend }) => {
      backend.route(get('/organizations/current', { ...ORG, timezone: 'America/New_York' }));
      await page.goto('/dashboard/settings?tab=organization');
      await expect(zone(page)).toHaveValue('America/New_York');
      await expect(zone(page)).toBeDisabled();
      await expect(panel(page).getByText('Local time there: Dec 14, 2026, 05:00')).toBeVisible();
      await expect(panel(page).getByText('Your role can read these settings but not change them.')).toBeVisible();
      await expect(save(page)).toHaveCount(0);
    });
  });
}
