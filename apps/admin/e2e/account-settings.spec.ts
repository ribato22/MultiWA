// Settings → Account: Save Changes saves the display name with the notification settings, and the header shows the new
// name at once. Only the notification settings were sent, and no route changed a name. A save the server refuses says
// so: the API client answers an error rather than throwing, so every save was reported as saved.
import { test, expect, on, toasts, ME } from './support/fixtures';
import type { Page } from '@playwright/test';

const nameField = (page: Page) => page.getByLabel('Display Name');
const save = (page: Page) => page.getByRole('button', { name: 'Save Changes' });
const sent = (backend: { requests: { method: string; path: string; body?: unknown }[] }, method: string, path: string) =>
  backend.requests.filter((r) => r.method === method && r.path === path).map((r) => JSON.parse(String(r.body)));

test('a new display name is saved, and the header shows it at once', async ({ page, backend }) => {
  backend.route(on('PATCH', '/auth/me', (r) => ({ json: { ...ME, ...JSON.parse(String(r.body)) } })));
  await page.goto('/dashboard/settings');
  await expect(nameField(page)).toHaveValue(ME.name);
  await nameField(page).fill('  Ada Lovelace ');
  await save(page).click();

  await expect(toasts(page).getByText('Settings saved successfully')).toBeVisible();
  expect(sent(backend, 'PATCH', '/auth/me')).toEqual([{ name: 'Ada Lovelace' }]);
  expect(sent(backend, 'PATCH', '/auth/preferences')).toHaveLength(1);
  await expect(page.getByRole('button', { name: /Ada Lovelace/ })).toBeVisible(); // the account menu
});

test('a name left as it was is not sent again', async ({ page, backend }) => {
  await page.goto('/dashboard/settings');
  await expect(nameField(page)).toHaveValue(ME.name);
  await save(page).click();

  await expect(toasts(page).getByText('Settings saved successfully')).toBeVisible();
  expect(sent(backend, 'PATCH', '/auth/me')).toEqual([]);
});

test('an empty name is not sent, and says why', async ({ page, backend }) => {
  await page.goto('/dashboard/settings');
  await expect(nameField(page)).toHaveValue(ME.name);
  await nameField(page).fill('   ');
  await save(page).click();

  await expect(toasts(page).getByText('Enter a display name')).toBeVisible();
  expect(sent(backend, 'PATCH', '/auth/me')).toEqual([]);
  expect(sent(backend, 'PATCH', '/auth/preferences')).toEqual([]);
});

test('a save the server refuses says so', async ({ page, backend }) => {
  backend.route(on('PATCH', '/auth/preferences', { status: 500, json: { message: 'Database unavailable' } }));
  await page.goto('/dashboard/settings');
  await expect(nameField(page)).toHaveValue(ME.name);
  await save(page).click();

  await expect(toasts(page).getByText('Failed to save settings')).toBeVisible();
  await expect(toasts(page).getByText('Settings saved successfully')).toHaveCount(0);
});

test('a name the server refuses is not shown in the header', async ({ page, backend }) => {
  backend.route(on('PATCH', '/auth/me', { status: 500, json: { message: 'Database unavailable' } }));
  await page.goto('/dashboard/settings');
  await expect(nameField(page)).toHaveValue(ME.name);
  await nameField(page).fill('Ada Lovelace');
  await save(page).click();

  await expect(toasts(page).getByText('Failed to save settings')).toBeVisible();
  await expect(page.getByRole('button', { name: new RegExp(ME.name) })).toBeVisible();
  expect(sent(backend, 'PATCH', '/auth/preferences')).toEqual([]);
});
