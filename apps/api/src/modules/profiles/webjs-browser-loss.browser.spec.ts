// The adapter's watch over its page in a real headless Chrome: what the fakes of webjs-browser-loss.spec.ts take for
// granted. A page that asks before it is left (beforeunload) stops at that question, and a logout with it; a frozen
// page answers nothing, and its browser still closes, which is how the engine-manager restarts the engine.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { WhatsAppWebJsAdapter } from '@multiwa/engines';
import { launchCallMediaBrowser, sleep, until } from '../../testing/call-media-browser';

describe('WhatsAppWebJsAdapter browser loss in a real browser', () => {
  let chrome: Awaited<ReturnType<typeof launchCallMediaBrowser>>;
  let page: any;
  let adapter: any;
  let onDisconnected: ReturnType<typeof vi.fn>;
  /** The four checks of four minutes, a moment apart: enough for a page that is alive to answer. */
  const fourChecks = async () => {
    for (let i = 0; i < 4; i++) {
      adapter.checkPage(adapter.client);
      await sleep(250);
    }
  };

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    chrome = await launchCallMediaBrowser();
    page = await chrome.browser.newPage();
    await page.goto(chrome.url);
    onDisconnected = vi.fn();
    adapter = new WhatsAppWebJsAdapter();
    adapter.client = Object.assign(new EventEmitter(), {
      pupPage: page,
      pupBrowser: chrome.browser,
      initialize: async () => undefined,
      destroy: () => chrome.browser.close(),
    });
    adapter.config = { profileId: 'p1', onDisconnected };
    adapter.status = { isConnected: true, isAuthenticated: true };
    await adapter.connect();
  }, 30_000);

  afterEach(async () => {
    await adapter.destroy();
    chrome.server.close();
    vi.restoreAllMocks();
  }, 30_000);

  it('a logout that asks whether to leave the page goes through, and the page answers on', async () => {
    const asked: string[] = [];
    page.on('dialog', (dialog: any) => asked.push(dialog.type()));
    await page.evaluate(() => {
      window.addEventListener('beforeunload', (e) => e.preventDefault());
      setTimeout(() => window.location.replace('/?post_logout=1'), 0); // the address whatsapp-web.js reads a logout from
    });
    expect(await until(() => page.url().includes('post_logout=1'), 5_000)).toBe(true);
    expect(asked).toEqual(['beforeunload']);
    await fourChecks();
    expect(onDisconnected).not.toHaveBeenCalled();
  }, 30_000);

  it('a page whose script never ends is reported as PAGE_FROZEN, and its browser still closes', async () => {
    await page.evaluate(() => {
      setTimeout(() => {
        for (;;) { /* never ends */ }
      }, 0);
    });
    await fourChecks();
    expect(onDisconnected.mock.calls).toEqual([['PAGE_FROZEN']]);
    await adapter.destroy();
    expect(chrome.browser.connected).toBe(false);
  }, 30_000);
});
