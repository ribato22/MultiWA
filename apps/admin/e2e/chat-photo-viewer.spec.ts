// The chat's photo viewer: a photo opens large over the chat, in the page, and is saved from there.
import { test, expect, get, requestEnded, PROFILE } from './support/fixtures';
import { expectAccessible } from './support/axe';

const CONV = { id: 'conv-1', profileId: PROFILE.id, jid: '628111000111@s.whatsapp.net', contactId: 'ct-1', name: 'Pak Joko', type: 'user', unreadCount: 0 };

test('a photo opens large over the chat, saves from there, and Esc closes it', async ({ page, backend }) => {
  // A photo taller than wide, as a PNG data URL: how incoming media is stored.
  await page.goto('about:blank');
  const photo = await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 300, height: 600 });
    const g = canvas.getContext('2d')!;
    const fill = g.createLinearGradient(0, 0, 0, 600);
    fill.addColorStop(0, '#2b6cb0');
    fill.addColorStop(1, '#38a169');
    g.fillStyle = fill;
    g.fillRect(0, 0, 300, 600);
    return canvas.toDataURL('image/png');
  });
  const PHOTO = {
    id: 'm-1', messageId: 'wa-1', conversationId: 'conv-1', type: 'image', direction: 'incoming', status: 'received',
    content: { url: photo, mimetype: 'image/png', caption: 'Meter reading' }, senderName: 'Pak Joko', timestamp: '2026-11-01T03:00:00.000Z',
  };
  backend.route(get('/conversations', { conversations: [CONV], total: 1 }));
  backend.route(get('/messages/conversation/conv-1', { messages: [PHOTO], hasMore: false }));
  const loaded = requestEnded(page, '/messages/conversation/conv-1');
  await page.goto('/dashboard/chat?profile=p-1&conv=conv-1');
  await loaded;

  await page.getByRole('button', { name: 'View photo' }).click();
  const viewer = page.getByRole('dialog', { name: /^Pak Joko · / });
  await expect(viewer.getByRole('img', { name: 'Meter reading' })).toBeVisible();
  expect(page.context().pages()).toHaveLength(1); // in the page, not a new tab
  await expectAccessible(page, '[role="dialog"]');

  const download = page.waitForEvent('download');
  await viewer.getByRole('button', { name: 'Download' }).click();
  expect((await download).suggestedFilename()).toBe('photo.png');

  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
});
