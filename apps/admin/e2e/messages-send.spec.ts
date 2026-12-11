// The dashboard sends a number as it was typed: the server reads a local 0 as its default country code
// (DEFAULT_COUNTRY_CODE), so the dashboard never assumes one.
import { test, expect, on, requestEnded } from './support/fixtures';

test('a local number goes to the server as typed, without a country code the dashboard chose', async ({ page, backend }) => {
  backend.route(on('POST', '/messages/text', { json: { id: 'm-1', status: 'queued' } }));
  await page.goto('/dashboard/messages');
  await page.getByPlaceholder('628xxxxxxxxxx').fill('0812-3456 7890');
  await page.getByPlaceholder('Type your message here...').fill('Halo');
  const sent = requestEnded(page, '/messages/text');
  await page.getByRole('button', { name: 'Send Text' }).click();
  await sent;
  const request = backend.requests.find((r) => r.method === 'POST' && r.path === '/messages/text');
  expect(JSON.parse(String(request?.body))).toEqual({ profileId: 'p-1', to: '081234567890', text: 'Halo' });
});
