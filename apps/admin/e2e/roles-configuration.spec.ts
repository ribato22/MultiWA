// Broadcast and automation by role: configuration, so an owner or admin changes it and the others read it.
import { test, expect, get, ME } from './support/fixtures';

const broadcast = (id: string, name: string, status: string) =>
  ({ id, profileId: 'p-1', name, status, recipients: { value: ['628111000111'] }, message: { type: 'text', text: 'Hi' }, createdAt: '2026-10-01T03:00:00.000Z' });
const BROADCASTS = [broadcast('b-1', 'October promo', 'draft'), broadcast('b-2', 'September promo', 'completed')];
const BROADCAST_CONTROLS = ['New Broadcast', 'Send this broadcast now', 'Resend this broadcast', 'Delete broadcast October promo'];
const AUTOMATION = {
  id: 'a-1', profileId: 'p-1', name: 'Greeting', isActive: true, triggerType: 'keyword', triggerConfig: { keywords: ['hi'] },
  actions: [{ type: 'reply', config: { message: 'Hello' } }], createdAt: '2026-10-01T03:00:00.000Z',
};

test('an admin has the broadcast and automation controls', async ({ page, backend }) => {
  backend.route(get('/broadcast', BROADCASTS));
  backend.route(get('/automation', [AUTOMATION]));
  await page.goto('/dashboard/broadcast');
  for (const name of BROADCAST_CONTROLS) await expect(page.getByRole('button', { name })).toBeVisible();
  await page.goto('/dashboard/automation');
  await expect(page.getByRole('switch', { name: 'Toggle Greeting' })).toBeEnabled();
  for (const name of ['Create Automation', 'Edit', 'Delete Greeting']) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
});

for (const role of ['member', 'viewer']) {
  test.describe(`a ${role}`, () => {
    test.use({ user: { ...ME, role } });

    test('reads the broadcasts but cannot create, send, resend or delete one', async ({ page, backend }) => {
      backend.route(get('/broadcast', BROADCASTS));
      await page.goto('/dashboard/broadcast');
      await expect(page.getByText('October promo')).toBeVisible();
      for (const name of BROADCAST_CONTROLS) await expect(page.getByRole('button', { name })).toHaveCount(0);
    });

    test('with no profile, is not offered to connect one for broadcasts', async ({ page, backend }) => {
      backend.route(get('/profiles', []));
      await page.goto('/dashboard/broadcast');
      await expect(page.getByRole('heading', { name: 'No Connected Profiles' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Connect Profile' })).toHaveCount(0);
    });

    test('reads the automations but cannot create, build, switch, edit or delete one', async ({ page, backend }) => {
      backend.route(get('/automation', [AUTOMATION]));
      await page.goto('/dashboard/automation');
      await expect(page.getByRole('heading', { name: 'Greeting' })).toBeVisible();
      await expect(page.getByText('Visual Builder')).toHaveCount(0);
      await expect(page.getByRole('switch', { name: 'Toggle Greeting' })).toHaveCount(0);
      for (const name of ['Create Automation', 'Edit', 'Delete Greeting']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    });

    test('with no automation yet, is not offered to create the first one', async ({ page, backend }) => {
      backend.route(get('/automation', []));
      await page.goto('/dashboard/automation');
      await expect(page.getByRole('heading', { name: 'No Automations Yet' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Create Your First Automation' })).toHaveCount(0);
    });
  });
}
