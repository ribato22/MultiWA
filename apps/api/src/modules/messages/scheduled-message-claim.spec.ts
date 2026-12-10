// A scheduled message goes out once.
//
// The cron runs every 30 seconds and a tick can take longer than that (the send gate spaces messages out), and a
// server can run more than one API. Each tick read the due rows and sent them, and marked them sent only after the
// send: a second tick, or a second server, sent the same rows again. A cancel read the row, saw `pending`, and wrote
// `cancelled` over a message the cron was already sending.
//
// These specs run the real cron and the real cancel against an in-memory scheduled_messages table.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { table } = vi.hoisted(() => ({ table: new Map<string, any>() }));

const matches = (row: any, where: any = {}) =>
  Object.entries(where).every(([k, v]: [string, any]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('lte' in v) return row[k] <= v.lte;
      if ('lt' in v) return row[k] < v.lt;
    }
    return row[k] === v;
  });

vi.mock('@multiwa/database', () => ({
  prisma: {
    scheduledMessage: {
      findMany: vi.fn(async ({ where, take }: any) =>
        [...table.values()]
          .filter((r) => matches(r, where))
          .sort((a, b) => a.scheduledAt - b.scheduledAt)
          .slice(0, take ?? Infinity)
          .map((r) => ({ ...r })),
      ),
      findUnique: vi.fn(async ({ where }: any) => (table.has(where.id) ? { ...table.get(where.id) } : null)),
      update: vi.fn(async ({ where, data }: any) => {
        const row = table.get(where.id);
        if (!row) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const rows = [...table.values()].filter((r) => matches(r, where));
        for (const row of rows) Object.assign(row, data, { updatedAt: new Date() });
        return { count: rows.length };
      }),
    },
  },
}));

// MessagesService's import graph: keep the engines (and their native deps) out of it.
vi.mock('../profiles/engine-manager.service', () => ({ EngineManagerService: class {} }));

import { ScheduledMessageCron } from './scheduled-message.cron';
import { MessagesService } from './messages.service';

const MINUTE = 60_000;
const due = (id: string, extra: Record<string, unknown> = {}) =>
  table.set(id, {
    id, profileId: 'p1', to: '628123', type: 'text', content: { text: id }, status: 'pending',
    scheduledAt: new Date(Date.now() - MINUTE), updatedAt: new Date(Date.now() - MINUTE), ...extra,
  });

/** A send that waits until the test lets it finish. */
function heldSends() {
  const releases: Array<() => void> = [];
  const sendText = vi.fn(
    () => new Promise((resolve) => releases.push(() => resolve({ success: true, status: 'sent' }))),
  );
  const releaseAll = async () => {
    while (releases.length) releases.shift()!();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { sendText, releaseAll, sent: () => sendText.mock.calls.map(([dto]: any) => dto.text) };
}

const cancel = (id: string) => MessagesService.prototype.cancelScheduledMessage.call({}, id);
const tick = (svc: any) => new ScheduledMessageCron(svc).processScheduledMessages();
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => table.clear());

describe('a scheduled message goes out once', () => {
  it('when two ticks run at once', async () => {
    due('s1');
    const sends = heldSends();
    const ticks = Promise.all([tick(sends), tick(sends)]);
    await settle();
    await sends.releaseAll();
    await ticks;
    expect(sends.sent()).toEqual(['s1']);
    expect(table.get('s1').status).toBe('sent');
  });

  it('and a cancel that comes while it is being sent is refused', async () => {
    due('s1');
    const sends = heldSends();
    const ticking = tick(sends);
    await settle();
    await expect(cancel('s1')).rejects.toThrow('Only pending messages can be cancelled');
    await sends.releaseAll();
    await ticking;
    expect(table.get('s1').status).toBe('sent');
  });

  it('a message cancelled after the tick read it, before its turn, is not sent', async () => {
    due('s1');
    due('s2', { scheduledAt: new Date(Date.now() - MINUTE / 2) });
    const sends = heldSends();
    const ticking = tick(sends); // reads s1 and s2, then waits on s1's send
    await settle();
    await cancel('s2');
    await sends.releaseAll();
    await sends.releaseAll();
    await ticking;
    expect(sends.sent()).toEqual(['s1']);
    expect(table.get('s2').status).toBe('cancelled');
  });

  it('a message left sending by a stopped server is marked failed, never sent again', async () => {
    due('s1', { status: 'sending', updatedAt: new Date(Date.now() - 11 * MINUTE) });
    due('s2', { status: 'sending', updatedAt: new Date(Date.now() - MINUTE) }); // still going out
    const sends = heldSends();
    await tick(sends);
    expect(sends.sent()).toEqual([]);
    expect(table.get('s1')).toMatchObject({ status: 'failed', error: expect.stringContaining('may or may not have gone out') });
    expect(table.get('s2').status).toBe('sending');
  });
});
