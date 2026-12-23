// The adapter's watch over its page in a real headless Chrome: what the fakes of webjs-browser-loss.spec.ts take for
// granted. A page that asks before it is left (beforeunload) stops at that question, and a logout with it; a frozen
// page answers nothing, and its browser still closes, which is how the engine-manager restarts the engine; a reload the
// page asks of itself can be refused before anything in the page hears of it, while a logout still goes through.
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
    adapter.setupEventHandlers();
    await adapter.connect();
    adapter.client.emit('authenticated'); // from here on the page refuses to reload itself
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

  it('a page that reloads itself stays as it is: the reload after a link is only refused, any other restarts the engine', async () => {
    const reload = async () => {
      await page.evaluate(() => setTimeout(() => window.location.reload(), 0));
      await fourChecks();
    };
    await page.evaluate(() => {
      const w = window as any;
      w.require = () => ({ isCanonicalReloadPending: () => true }); // WhatsApp Web's WAWebCanonicalUtils, from a link on
      w.leaving = 0; // a new document would not know it
      window.addEventListener('beforeunload', () => w.leaving++); // where WhatsApp Web already lets go of its tab
    });
    await reload();
    expect(onDisconnected).not.toHaveBeenCalled();
    await reload(); // the one after the link comes once per document
    expect(onDisconnected.mock.calls).toEqual([['PAGE_RELOAD']]);
    expect(await page.evaluate(() => (window as any).leaving)).toBe(0);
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
