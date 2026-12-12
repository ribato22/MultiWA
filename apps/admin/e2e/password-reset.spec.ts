// A forgotten password: the login page's link asks for the email, the emailed link sets a new password, and on a server
// that sends no email an owner or admin makes the link in Settings → Team.
import { test, expect, get, on, ME } from './support/fixtures';
import { expectAccessible } from './support/axe';
import { sentBody } from './support/customers';
import type { Page } from '@playwright/test';

const person = (id: string, name: string, role: string) =>
  ({ id, name, email: `${id}@example.com`, role, isActive: true, lastLoginAt: null, createdAt: '2026-10-01T03:00:00.000Z' });
const SPENT = 'This reset link is invalid, used or expired';
/** The form's problem: Next.js keeps an empty route announcer with role alert on every page too. */
const problem = (page: Page, text: string) => page.getByRole('alert').filter({ hasText: text });

async function choose(page: Page, password: string, again = password) {
  await page.getByLabel('New password', { exact: true }).fill(password);
  await page.getByLabel('New password, again').fill(again);
  await page.getByRole('button', { name: 'Set new password' }).click();
}

test('"Forgot password?" asks for the email, and the answer never says whether it has an account', async ({ page, backend }) => {
  backend.route(get('/auth/registration', { open: false }));
  backend.route(on('POST', '/auth/forgot-password', { json: { email: true } }));
  await page.goto('/auth/login');
  await page.getByRole('link', { name: 'Forgot password?' }).click();
  await expect(page).toHaveURL(/\/auth\/forgot-password$/);
  await page.getByLabel('Email address').fill('mia@example.com');
  await expectAccessible(page, 'form');
  await page.getByRole('button', { name: 'Send reset link' }).click();

  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('If an account uses mia@example.com, a link to choose a new password is on its way');
  expect(sentBody(backend, 'POST', '/auth/forgot-password')).toEqual({ email: 'mia@example.com' });
});

test('a server that sends no email says whom to ask', async ({ page, backend }) => {
  backend.route(on('POST', '/auth/forgot-password', { json: { email: false } }));
  await page.goto('/auth/forgot-password');
  await page.getByLabel('Email address').fill('mia@example.com');
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByRole('heading', { name: 'Ask for a reset link' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Settings → Team');
});

test('the link sets a new password once both fields agree', async ({ page, backend }) => {
  backend.route(on('POST', '/auth/reset-password', { json: { success: true } }));
  await page.goto('/auth/reset-password#token=tok-123');
  await choose(page, 'a-new-password-1', 'a-new-password-2');
  await expect(problem(page, 'The two passwords are not the same.')).toBeVisible();
  expect(backend.requests.some((r) => r.path === '/auth/reset-password')).toBe(false);

  await choose(page, 'a-new-password-1');
  await expect(page.getByRole('heading', { name: 'Password changed' })).toBeVisible();
  expect(sentBody(backend, 'POST', '/auth/reset-password')).toEqual({ token: 'tok-123', password: 'a-new-password-1' });
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/auth/login');
});

test('a spent or expired link says so and offers a new one', async ({ page, backend }) => {
  backend.route(on('POST', '/auth/reset-password', { status: 400, json: { message: SPENT } }));
  await page.goto('/auth/reset-password#token=old');
  await choose(page, 'a-new-password-1');
  await expect(problem(page, SPENT).getByRole('link', { name: 'Ask for a new link' })).toHaveAttribute('href', '/auth/forgot-password');
});

test('a link without its token says it is incomplete', async ({ page }) => {
  await page.goto('/auth/reset-password');
  await expect(page.getByRole('heading', { name: 'This link is incomplete' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set new password' })).toHaveCount(0);
});

test("an admin makes a member's reset link to send them, never the owner's, another admin's or their own", async ({ page, backend }) => {
  const OWNER = person('u-olga', 'Olga Owner', 'owner');
  const ADMIN = person('u-adam', 'Adam Admin', 'admin');
  const MEMBER = person('u-mia', 'Mia Member', 'member');
  backend.route(get('/organizations/members', [OWNER, person(ME.id, ME.name, 'admin'), ADMIN, MEMBER]));
  backend.route(on('POST', '/organizations/members/u-mia/password-reset', { json: { token: 'tok-mia', expiresAt: '2026-12-12T04:00:00.000Z' } }));
  await page.goto('/dashboard/settings?tab=team');

  const resetOf = (name: string) => page.getByRole('button', { name: `Reset password of ${name}` });
  await expect(resetOf(MEMBER.name)).toBeVisible();
  for (const name of [OWNER.name, ME.name, ADMIN.name]) await expect(resetOf(name)).toHaveCount(0);
  await resetOf(MEMBER.name).click();

  const dialog = page.getByRole('dialog', { name: 'Reset link for Mia Member' });
  const origin = new URL(page.url()).origin;
  await expect(dialog.getByRole('textbox', { name: 'Reset link' })).toHaveValue(`${origin}/auth/reset-password#token=tok-mia`);
  await expect(dialog).toContainText('It works once, until');
});
