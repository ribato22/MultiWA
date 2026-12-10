// The README's pictures of the dashboard, taken from the fake backend's made-up data: hero.png (the inbox in a window
// frame) and the gallery in docs/screenshots/. The landing page (index.html) shows four of them. Not a test: CI skips
// it. After a change to these screens, run it again and look at each picture:
//   DOCS_SCREENSHOTS=1 pnpm --filter admin test:e2e e2e/readme-screenshots.spec.ts
// Made-up data only: the repo is public. The phone numbers come from ranges kept for fiction (+1 202-555-01xx and
// +44 7700 900xxx), the addresses from example.com. The admin shows times in WIB with Indonesian words for "minutes
// ago" and "yesterday" (lib/datetime.ts), so the data's times are earlier today or over a week ago: those read as
// "15.06" and "12 Nov".
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, get, on, ringing, PROFILE, type FakeBackend } from './support/fixtures';

test.skip(process.env.DOCS_SCREENSHOTS !== '1', 'writes the README screenshots: set DOCS_SCREENSHOTS=1');

const OUT = path.resolve(__dirname, '../../../docs/screenshots');
// One fixed moment (16.41 WIB), so the times and the chart's days read the same whenever the pictures are taken.
const NOW = new Date('2026-11-20T09:41:00.000Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const DAY = 24 * 60;

const OWNER = { id: 'u-ada', name: 'Alex Morgan', email: 'alex@example.com', role: 'owner', organizationId: 'org-1', isServerOwner: true };
const ALEX = { id: OWNER.id, name: OWNER.name };
const JAMIE = { id: 'u-jamie', name: 'Jamie Chen' };
const TEAM = [
  { ...ALEX, email: OWNER.email, role: 'owner', isActive: true },
  { ...JAMIE, email: 'jamie@example.com', role: 'admin', isActive: true },
  { id: 'u-noor', name: 'Noor Rahman', email: 'noor@example.com', role: 'member', isActive: true },
  { id: 'u-leo', name: 'Leo Fischer', email: 'leo@example.com', role: 'member', isActive: true },
  { id: 'u-grace', name: 'Grace Kim', email: 'grace@example.com', role: 'viewer', isActive: true },
];

test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, user: OWNER });

const number = (jid: string) => jid.split('@')[0];
const profile = (id: string, name: string, phone: string, status: string, messageCount: number) => ({
  ...PROFILE, id, name, displayName: name, status, phoneNumber: phone, messageCount, sessionData: { jid: `${phone}@s.whatsapp.net` },
});
// p-1 is the fixtures' profile: the one the calls status reads as ready to answer in the dashboard.
const PROFILES = [
  profile(PROFILE.id, 'Support', '12025550143', 'connected', 18_432),
  profile('p-2', 'Sales', '12025550187', 'connected', 9_675),
  profile('p-3', 'Billing', '447700900321', 'connected', 4_210),
  profile('p-4', 'Marketing', '447700900654', 'connecting', 1_288),
  profile('p-5', 'Ops alerts', '12025550165', 'disconnected', 342),
];

const PEOPLE = {
  maya: { name: 'Maya Patel', jid: '12025550111@s.whatsapp.net' },
  daniel: { name: 'Daniel Okafor', jid: '447700900123@s.whatsapp.net' },
  sofia: { name: 'Sofia Martínez', jid: '12025550134@s.whatsapp.net' },
  kenji: { name: 'Kenji Watanabe', jid: '12025550156@s.whatsapp.net' },
  lucas: { name: 'Lucas Silva', jid: '447700900456@s.whatsapp.net' },
  priya: { name: 'Priya Nair', jid: '12025550178@s.whatsapp.net' },
  tom: { name: 'Tom Becker', jid: '447700900789@s.whatsapp.net' },
  rina: { name: 'Rina Wijaya', jid: '12025550192@s.whatsapp.net' },
};
type Person = keyof typeof PEOPLE;

const last = (minutes: number, type: string, text?: string, direction = 'incoming') => ({
  content: text ? { text } : {}, timestamp: ago(minutes), status: direction === 'outgoing' ? 'read' : 'received', type, direction,
});
const conversation = (who: Person, minutes: number, lastMessage: ReturnType<typeof last>, unreadCount = 0) => ({
  id: `c-${who}`, profileId: PROFILE.id, jid: PEOPLE[who].jid, contactId: `ct-${who}`, name: PEOPLE[who].name, type: 'user',
  unreadCount, lastMessageAt: ago(minutes), lastMessage,
});
const CONVERSATIONS = [
  conversation('maya', 62, last(62, 'text', 'It ships today and should reach you by Friday.', 'outgoing')),
  conversation('daniel', 70, last(70, 'text', 'Can I pay by bank transfer?'), 2),
  conversation('sofia', 84, last(84, 'document'), 1),
  {
    ...conversation('kenji', 110, last(110, 'text', 'Amira: The new price list is out'), 5),
    id: 'c-partners', name: 'Wholesale partners', type: 'group', jid: '120363025550100@g.us',
  },
  conversation('kenji', 135, last(135, 'text', 'Thanks, the replacement arrived today 🙏')),
  conversation('lucas', 190, last(190, 'text', 'Is the store open on Sunday?')),
  conversation('priya', 260, last(260, 'ptt')),
  conversation('tom', 380, last(380, 'text', 'Order #4790 is on its way 🚚', 'outgoing')),
  conversation('rina', 470, last(470, 'text', 'Terima kasih, sudah sampai!')),
];

const message = (id: string, direction: 'incoming' | 'outgoing', minutes: number, content: Record<string, unknown>, type = 'text') => ({
  id, conversationId: 'c-maya', direction, type, content, timestamp: ago(minutes), status: direction === 'outgoing' ? 'read' : 'received',
});
const MESSAGES = [
  message('m1', 'incoming', 100, { text: 'Hi! I ordered the linen shirt yesterday, order #4821. Can I still change the size to M?' }),
  message('m2', 'outgoing', 97, { text: 'Hi Maya 👋 It hasn’t shipped yet, so I’ve changed it to size M for you.' }),
  message('m3', 'outgoing', 96, { url: 'https://example.com/invoice-4821.pdf', filename: 'invoice-4821.pdf', mimetype: 'application/pdf', caption: 'Here is your updated invoice.' }, 'document'),
  message('m4', 'incoming', 66, { text: 'Perfect, thank you! When will it arrive?' }),
  { ...message('m5', 'outgoing', 62, { text: 'It ships today and should reach you by Friday. I’ll send the tracking link right here.' }), status: 'delivered' },
];

const call = (id: string, who: Person, minutes: number, outcome: string, extra: Record<string, unknown> = {}) => ({
  id, profileId: PROFILE.id, waCallId: `W-${id}`, fromJid: PEOPLE[who].jid, isVideo: false, isGroup: false, direction: 'incoming',
  outcome, rejectedBy: null, startedAt: ago(minutes), endedAt: ago(minutes - 1), followUp: 'done', assignedUserId: null,
  conversationId: `c-${who}`, answeredByUserId: null, answeredAt: null, endedBy: null, endReason: null, talkSeconds: null,
  assignedUser: null, answeredBy: null, conversation: { id: `c-${who}`, name: PEOPLE[who].name }, recording: null, ...extra,
});
/** Answered in the dashboard 6 s after it began to ring. */
const answered = (minutes: number, talkSeconds: number, by: { id: string; name: string }) => ({
  answeredByUserId: by.id, answeredBy: by, answeredAt: new Date(Date.parse(ago(minutes)) + 6_000).toISOString(),
  endedBy: 'caller', endReason: 'caller_hangup', talkSeconds,
});
const CALLS = [
  call('call-1', 'maya', 80, 'answered', {
    ...answered(80, 192, ALEX),
    recording: { id: 'rec-1', durationSec: 190, bytes: 95_000, partial: false, announcementPlayed: true, createdAt: ago(76), deletedAt: null, deleteReason: null },
  }),
  call('call-2', 'daniel', 95, 'missed', { followUp: 'open', assignedUserId: JAMIE.id, assignedUser: JAMIE }),
  call('call-3', 'lucas', 130, 'missed', { isVideo: true, followUp: 'in_progress', assignedUserId: ALEX.id, assignedUser: ALEX }),
  call('call-4', 'kenji', 200, 'answered', answered(200, 340, JAMIE)),
  call('call-5', 'priya', 300, 'answered_elsewhere'),
  call('call-6', 'tom', 8 * DAY, 'rejected', { rejectedBy: 'auto' }),
];
const SOFIA_RINGS = ringing({ caller: { name: PEOPLE.sofia.name, number: number(PEOPLE.sofia.jid) }, profileName: 'Support', conversationId: 'c-sofia', recorded: true });

const CUSTOMER = {
  id: 'cus-maya', externalId: 'CUS-10482', displayName: 'Maya Patel', tags: ['vip', 'wholesale'], manualFields: [] as unknown[],
  lastLookupAt: ago(62), createdAt: ago(260 * DAY), updatedAt: ago(62),
  links: [{ id: 'lnk-maya', phone: number(PEOPLE.maya.jid), lastUsedAt: ago(62), createdAt: ago(260 * DAY), linkedBy: { type: 'user', ...JAMIE } }],
  notes: [
    { id: 'n-2', body: 'Prefers WhatsApp to e-mail. Orders ship to her studio on weekdays.', createdAt: ago(9 * DAY), updatedAt: ago(9 * DAY), author: { type: 'user', ...JAMIE } },
    { id: 'n-1', body: 'Asked about bulk pricing for 50+ shirts for her shop.', createdAt: ago(40 * DAY), updatedAt: ago(40 * DAY), author: { type: 'user', ...ALEX } },
  ],
};
const LOOKUP = {
  state: 'ok', fetchedAt: ago(62), cached: false,
  data: {
    id: 'CUS-10482', name: 'Maya Patel',
    fields: [{ label: 'Tier', value: 'Gold' }, { label: 'Orders', value: '12' }, { label: 'Lifetime value', value: '$1,240' }],
    sections: [{ title: 'Recent orders', rows: [{ label: '#4821 · Nov 19', value: 'Processing' }, { label: '#4790 · Oct 28', value: 'Delivered' }] }],
  },
};
const TAGS: string[][] = [['vip'], ['wholesale'], [], ['vip', 'returning'], ['lead'], [], ['returning'], ['b2b']];
const CONTACTS = (Object.keys(PEOPLE) as Person[]).map((who, i) => ({
  id: `ct-${who}`, profileId: PROFILE.id, phone: number(PEOPLE[who].jid), name: PEOPLE[who].name, email: `${who}@example.com`,
  tags: TAGS[i], createdAt: ago((i * 9 + 3) * DAY),
}));

/** What every picture shares: the team, the profiles, the inbox, the calls and Maya's customer. */
function seed(backend: FakeBackend) {
  backend.route(get('/profiles', PROFILES));
  backend.route(get('/organizations/members', TEAM));
  backend.route(get('/conversations', { conversations: CONVERSATIONS, total: CONVERSATIONS.length }));
  backend.route(get('/conversations/unread-count', { count: 8 }));
  backend.route(get('/calls/open-count', { count: 2 }));
  backend.route(get('/messages/conversation/c-maya', { messages: MESSAGES, hasMore: false }));
  // "Load older" finds nothing older, and the button goes.
  backend.route(get('/messages/conversation/c-maya/load-older', { synced: 0, engineReady: true, messages: MESSAGES, hasMore: false }));
  backend.route((r) => {
    if (r.method !== 'GET' || r.path !== '/calls') return undefined;
    const [from, outcome, followUp] = [r.query.get('from'), r.query.get('outcome'), r.query.get('followUp')];
    const calls = CALLS.filter((c) => (!from || c.fromJid === from) && (!outcome || c.outcome === outcome) && (!followUp || c.followUp === followUp));
    return { json: { calls, nextCursor: null } };
  });
  backend.route(get('/customers/config', { idLabel: 'Customer ID', lookupUrl: 'https://crm.example.com/lookup', hasSecret: true, timeoutMs: 5000, configured: true }));
  backend.route(get(`/customers/by-phone/${number(PEOPLE.maya.jid)}`, [
    { id: CUSTOMER.id, externalId: CUSTOMER.externalId, displayName: CUSTOMER.displayName, linkId: 'lnk-maya', lastUsedAt: ago(62) },
  ]));
  backend.route(get(`/customers/${CUSTOMER.id}`, CUSTOMER));
  backend.route(get(`/customers/${CUSTOMER.id}/lookup`, LOOKUP));
  backend.route(on('GET', '/contacts', (r) => {
    const q = r.query.get('search');
    const contacts = q ? CONTACTS.filter((c) => c.phone === q) : CONTACTS;
    return { json: { contacts, total: contacts.length, limit: 50, offset: 0 } };
  }));
}

test.beforeEach(async ({ page, context, backend }) => {
  seed(backend);
  await page.clock.setFixedTime(NOW);
  // The Next.js dev tools' button sits in a corner of every page `next dev` serves.
  await context.addInitScript(() =>
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = 'nextjs-portal { display: none !important; }';
      document.head.append(style);
    }),
  );
});

async function shoot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), animations: 'disabled', caret: 'hide' });
}

test('hero: the inbox, a customer and a call ringing, in a window frame', async ({ page, context, backend }) => {
  await page.goto(`/dashboard/chat?profile=${PROFILE.id}&conv=c-maya`);
  const lastMessage = page.getByText('I’ll send the tracking link right here.');
  await expect(lastMessage).toBeVisible();
  await page.getByRole('button', { name: 'Muat pesan lama' }).click();
  await expect(page.getByRole('button', { name: 'Muat pesan lama' })).toBeHidden();
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Contact Info', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Customer', exact: true })).toContainText('Lifetime value');
  backend.emit('call:ringing', SOFIA_RINGS);
  await expect(page.getByRole('region', { name: 'Incoming calls' }).getByRole('button', { name: 'Answer' })).toBeEnabled();
  // The panel narrowed the thread after it scrolled down: show its last message again.
  await lastMessage.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await page.evaluate(() => document.fonts.ready);
  const shot = (await page.screenshot({ animations: 'disabled', caret: 'hide' })).toString('base64');

  const frame = await context.newPage();
  await frame.setViewportSize({ width: 1200, height: 800 });
  await frame.setContent(`<!doctype html><html><body style="margin:0;background:#0b1120">
    <div id="frame" style="padding:56px 64px 64px;background:radial-gradient(120% 90% at 50% 0%,#14532d 0%,#0b1120 62%)">
      <div style="border-radius:14px;overflow:hidden;background:#0f172a;box-shadow:0 0 0 1px rgb(255 255 255/.10),0 30px 80px rgb(0 0 0/.55)">
        <div style="display:flex;align-items:center;gap:8px;height:38px;padding:0 16px;background:#111a2e;border-bottom:1px solid rgb(255 255 255/.06)">
          <span style="width:12px;height:12px;border-radius:50%;background:#ff5f57"></span>
          <span style="width:12px;height:12px;border-radius:50%;background:#febc2e"></span>
          <span style="width:12px;height:12px;border-radius:50%;background:#28c840"></span>
          <span style="margin:0 auto;padding:4px 64px;border-radius:7px;background:rgb(255 255 255/.06);color:#94a3b8;font:12px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">localhost:3001/dashboard/chat</span>
        </div>
        <img src="data:image/png;base64,${shot}" style="display:block;width:100%">
      </div>
    </div></body></html>`);
  await frame.locator('#frame').screenshot({ path: path.join(OUT, 'hero.png') });
});

test('overview', async ({ page, backend }) => {
  backend.route(get('/statistics/dashboard', { profiles: { total: 5, connected: 3 }, messages: { total: 48_210, today: 1_284 }, contacts: { total: 2_873 }, broadcasts: { total: 38 } }));
  const week = [[312, 268], [345, 290], [298, 251], [402, 356], [455, 389], [210, 174], [388, 331]];
  backend.route(get('/statistics/messages/trend', week.map(([incoming, outgoing], i) => ({ period: ago((6 - i) * DAY), incoming, outgoing }))));
  await page.goto('/dashboard');
  await expect(page.getByText('1,284')).toBeVisible();
  await page.waitForTimeout(2_000); // the chart draws itself in
  await shoot(page, 'overview');
});

test('calls', async ({ page, backend }) => {
  await page.goto('/dashboard/calls');
  await page.getByRole('tab', { name: 'All' }).click();
  await expect(page.getByRole('list', { name: 'Calls', exact: true })).toContainText('Kenji Watanabe');
  backend.emit('call:ringing', SOFIA_RINGS);
  await expect(page.getByRole('region', { name: 'Incoming calls' }).getByRole('button', { name: 'Answer' })).toBeEnabled();
  await shoot(page, 'calls');
});

test('automation: the flow builder', async ({ page, context }) => {
  // The minimap covers the canvas's bottom right corner, whatever fitView makes of the flow: the right branch ends high.
  const node = (id: string, type: string, x: number, y: number, data: Record<string, unknown>) => ({ id, type, position: { x, y }, data });
  const flow = {
    nodes: [
      node('t1', 'trigger', 260, 0, { label: 'Message Received', triggerType: 'message.received' }),
      node('c1', 'condition', 260, 140, { label: 'Asks about an order?', field: 'message', operator: 'contains', value: 'order' }),
      node('a1', 'action', 0, 330, { label: 'Call Webhook', actionType: 'webhook' }),
      node('a2', 'action', 0, 470, { label: 'Send Text', actionType: 'send_text' }),
      node('a3', 'action', 0, 610, { label: 'Add Tag', actionType: 'add_tag' }),
      node('a4', 'action', 520, 330, { label: 'AI Reply', actionType: 'ai_reply' }),
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'c1' },
      { id: 'e2', source: 'c1', target: 'a1', sourceHandle: 'true' },
      { id: 'e3', source: 'a1', target: 'a2' },
      { id: 'e4', source: 'a2', target: 'a3' },
      { id: 'e5', source: 'c1', target: 'a4', sourceHandle: 'false' },
    ],
  };
  await context.addInitScript((f) => localStorage.setItem('multiwa-flow-draft', f), JSON.stringify(flow));
  await page.goto('/dashboard/automation/builder');
  await expect(page.getByText('AI Reply')).toBeVisible();
  await page.waitForTimeout(800); // fitView eases in
  await shoot(page, 'automation');
});

test('broadcast', async ({ page, backend }) => {
  const broadcast = (id: string, name: string, status: string, minutes: number, total: number, sent: number, failed = 0) => ({
    id, profileId: PROFILE.id, name, status, createdAt: ago(minutes), stats: { total, sent, failed },
  });
  backend.route(get('/broadcast', [
    broadcast('b1', 'VIP early access', 'running', 75, 140, 131),
    broadcast('b2', 'Holiday opening hours', 'scheduled', 140, 120, 0),
    broadcast('b3', 'Appointment reminders, week 46', 'completed', 8 * DAY, 312, 309, 3),
    broadcast('b4', 'Order-ready notices', 'completed', 10 * DAY, 254, 252, 2),
    broadcast('b5', 'Restock alert: linen shirts (opt-in)', 'completed', 12 * DAY, 186, 186),
    broadcast('b6', 'Feedback survey', 'draft', 9 * DAY, 40, 0),
  ]));
  await page.goto('/dashboard/broadcast');
  await expect(page.getByText('VIP early access')).toBeVisible();
  await shoot(page, 'broadcast');
});

test('profiles', async ({ page }) => {
  await page.goto('/dashboard/profiles');
  await expect(page.getByText('Ops alerts')).toBeVisible();
  await shoot(page, 'profiles');
});

test('contacts', async ({ page }) => {
  await page.goto('/dashboard/contacts');
  await expect(page.getByText('Rina Wijaya').first()).toBeVisible();
  await shoot(page, 'contacts');
});

test('settings: the team and its roles', async ({ page }) => {
  await page.goto('/dashboard/settings?tab=team');
  await expect(page.getByText('grace@example.com')).toBeVisible();
  await shoot(page, 'settings');
});
