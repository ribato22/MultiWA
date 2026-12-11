// The overview with statistics it did not get in full: zeros where a number is missing, not a crash.
import { test, expect, get, requestEnded } from './support/fixtures';

test('the overview shows 0 for a statistic it did not get, and does not crash', async ({ page, backend }) => {
  backend.route(get('/statistics/dashboard', { messages: { today: 4 } }));
  const loaded = requestEnded(page, '/statistics/dashboard');
  await page.goto('/dashboard');
  await loaded;
  await expect(page.getByText('0 total profiles')).toBeVisible();
  await expect(page.getByText('0 total messages')).toBeVisible();
  // The fixture fails a test on any uncaught error in its pages.
});
