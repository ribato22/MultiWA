// Two-factor sign-in and its settings: the code goes back with the token the password step gave, never with a user id,
// and turning 2FA off or making new backup codes asks for the password.
import { test, expect, get, on, ME, type FakeBackend } from './support/fixtures';
import { expectAccessible } from './support/axe';

/** The JSON body of the first `method path` request the pages sent, if one was sent. */
const sentBody = (backend: FakeBackend, method: string, path: string) => {
  const req = backend.requests.find((r) => r.method === method && r.path === path);
  return req?.body ? JSON.parse(req.body.toString()) : undefined;
};

test('a 2FA sign-in sends the code with the token the password step gave, and no user id', async ({ page, backend }) => {
  backend.route(on('POST', '/auth/login', { json: { requires2FA: true, twoFactorToken: 'pending-2fa-token' } }));
  backend.route(on('POST', '/auth/2fa/verify', { json: { accessToken: 'access', refreshToken: 'refresh', user: ME } }));
  await page.goto('/auth/login');
  await page.getByLabel('Email address').fill(ME.email);
  await page.getByLabel('Password', { exact: true }).fill('the right password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Digit 1 of 6').fill('123456'); // a pasted code fills all six and sends itself
  await expect.poll(() => sentBody(backend, 'POST', '/auth/2fa/verify')).toEqual({ twoFactorToken: 'pending-2fa-token', token: '123456' });
  await expect(page).toHaveURL(/\/dashboard/);
});

test.describe('with 2FA on', () => {
  test.beforeEach(({ backend }) => backend.route(get('/auth/me', { ...ME, twoFactorEnabled: true, backupCodesRemaining: 5 })));

  test('new backup codes and turning 2FA off wait for the password; new codes send it', async ({ page, backend }) => {
    backend.route(on('POST', '/auth/2fa/backup-codes', { json: { backupCodes: ['AAAA1111', 'BBBB2222'] } }));
    await page.goto('/dashboard/settings?tab=security');
    const password = page.getByLabel('Your password, to regenerate backup codes or disable 2FA');
    const regenerate = page.getByRole('button', { name: 'Regenerate' });
    const disable = page.getByRole('button', { name: 'Disable 2FA' });
    await expect(regenerate).toBeDisabled();
    await expect(disable).toBeDisabled();
    await expectAccessible(page, 'section[aria-labelledby="two-factor-heading"]');

    await password.fill('the right password');
    await regenerate.click();
    await expect.poll(() => sentBody(backend, 'POST', '/auth/2fa/backup-codes')).toEqual({ password: 'the right password' });
    await expect(page.getByText('AAAA1111')).toBeVisible(); // shown, to be saved
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(password).toHaveValue(''); // used once: the next step asks again
  });

  test('turning 2FA off sends the password', async ({ page, backend }) => {
    backend.route(on('POST', '/auth/2fa/disable', { json: { success: true, message: 'Two-factor authentication disabled' } }));
    await page.goto('/dashboard/settings?tab=security');
    await page.getByLabel('Your password, to regenerate backup codes or disable 2FA').fill('the right password');
    await page.getByRole('button', { name: 'Disable 2FA' }).click();
    await expect.poll(() => sentBody(backend, 'POST', '/auth/2fa/disable')).toEqual({ password: 'the right password' });
    await expect(page.getByRole('button', { name: 'Disable 2FA' })).toHaveCount(0);
  });
});
