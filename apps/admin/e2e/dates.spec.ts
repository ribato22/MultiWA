// Dates follow the browser: its language and its time zone, on a 24-hour clock.
// The API keys page shows a key's last use as a relative label and its creation as a date.
import { test, expect, get, type FakeBackend } from './support/fixtures';
import type { Page } from '@playwright/test';

const NOW = new Date('2026-11-20T09:41:00.000Z'); // 16.41 in Jakarta, 04:41 in New York

async function openKeys(page: Page, backend: FakeBackend, lastUsed: string) {
  backend.route(get('/api-keys', [{ id: 'k1', name: 'Recorder', key: 'mwa_live_1234', permissions: ['messages:send'], createdAt: '2026-11-01T00:00:00.000Z', lastUsed }]));
  await page.clock.setFixedTime(NOW);
  await page.goto('/dashboard/api-keys');
}

// The keys show as a table on a wide screen and as cards on a narrow one: the visible copy counts.
const visible = (page: Page, text: string) => page.getByText(text).filter({ visible: true }).first();

test.describe('an Indonesian browser in Jakarta', () => {
  test.use({ locale: 'id-ID', timezoneId: 'Asia/Jakarta' });

  test('reads Indonesian dates on Jakarta time', async ({ page, backend }) => {
    await openKeys(page, backend, '2026-11-19T10:31:00.000Z'); // 17.31 yesterday in Jakarta
    await expect(visible(page, 'Kemarin 17.31')).toBeVisible();
    await expect(visible(page, '01 Nov 2026')).toBeVisible();
  });
});

test.describe('an English browser in New York', () => {
  test.use({ locale: 'en-US', timezoneId: 'America/New_York' });

  test('reads English dates on New York time, on a 24-hour clock', async ({ page, backend }) => {
    await openKeys(page, backend, '2026-11-19T22:31:00.000Z'); // 17:31 yesterday in New York
    await expect(visible(page, 'Yesterday 17:31')).toBeVisible();
    await expect(visible(page, 'Oct 31, 2026')).toBeVisible(); // midnight UTC on Nov 1 is still Oct 31 there
  });
});
