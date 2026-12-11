// The audit log's Export CSV: a file of the events shown, in which no cell runs as a spreadsheet formula.
import { readFile } from 'node:fs/promises';
import { test, expect, get, requestEnded } from './support/fixtures';

test('Export CSV downloads the events shown, and no cell runs as a formula', async ({ page, backend }) => {
  backend.route(get('/audit/logs', [
    {
      id: 'a-1', action: 'contact.create', resourceType: 'contact', resourceId: 'c-1', userId: 'u-1',
      user: { name: '=HYPERLINK("https://example.com","open")' }, metadata: { name: 'Budi, Jr.' },
      ip: '203.0.113.7', userAgent: 'Mozilla/5.0', timestamp: '2026-12-11T03:00:00.000Z',
    },
  ]));
  const loaded = requestEnded(page, '/audit/logs');
  await page.goto('/dashboard/audit');
  await loaded;

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^audit-log-\d{4}-\d{2}-\d{2}\.csv$/);
  expect((await readFile(await file.path(), 'utf8')).split('\r\n')).toEqual([
    'time,user,action,resource,resource_id,details,ip,user_agent',
    `2026-12-11T03:00:00.000Z,"'=HYPERLINK(""https://example.com"",""open"")",contact.create,contact,c-1,"{""name"":""Budi, Jr.""}",203.0.113.7,Mozilla/5.0`,
  ]);
});

test('Export CSV is off while no event is shown', async ({ page, backend }) => {
  backend.route(get('/audit/logs', []));
  const loaded = requestEnded(page, '/audit/logs');
  await page.goto('/dashboard/audit');
  await loaded;
  await expect(page.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
});
