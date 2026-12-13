// A profile's events reach an API-key socket only with the scope their HTTP read needs, so a key reads no more over the
// socket than over the API (PROFILE_ROOM_SCOPES in events.gateway.ts). The QR has its own check (qr-update.spec.ts).
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { EventsGateway } from './events.gateway';
import { API_KEY_SCOPES } from '../auth/decorators/require-scope.decorator';

/** A socket that keeps the rooms it is in. */
const socket = () => {
  const rooms = new Set<string>();
  return {
    id: 's1',
    connected: true,
    data: {} as Record<string, unknown>,
    rooms,
    join: vi.fn((r: string | string[]) => [r].flat().forEach((x) => rooms.add(x))),
    leave: vi.fn((r: string) => rooms.delete(r)),
  };
};

describe("EventsGateway: a profile's events, by the API key's scopes", () => {
  let gateway: EventsGateway;
  let sent: { room: string; event: string }[];

  beforeEach(() => {
    sent = [];
    gateway = new EventsGateway({} as any, { emit: vi.fn() } as any);
    gateway.server = { to: (room: string) => ({ emit: (event: string) => sent.push({ room, event }) }) } as any;
    vi.spyOn(gateway as any, 'ownsProfile').mockResolvedValue(true);
  });

  /** A socket of this principal, joined to profile p1. */
  const joined = async (apiKeyScopes?: string[]) => {
    const client = socket();
    vi.spyOn(gateway as any, 'authOf').mockResolvedValue({ userId: 'u1', organizationId: 'o1', apiKeyScopes });
    await expect(gateway.handleJoin(client as any, { profileId: 'p1' })).resolves.toEqual({ success: true, profileId: 'p1' });
    return client;
  };

  /** Sends one event of each kind to profile p1, and gives those that reach this socket. */
  const got = (client: ReturnType<typeof socket>) => {
    gateway.emitMessage('p1', { id: 'm1', body: 'hello' });
    gateway.emitMessageAck('p1', 'm1', 'read');
    gateway.emitOutgoingMessage('p1', { id: 'm2', status: 'sent' });
    gateway.emitConversationUpdate('p1', { id: 'conv-1', status: 'resolved' });
    gateway.emitConnectionStatus('p1', 'connected', '628111000999');
    gateway.emitCallUpdate('p1', { id: 'c1' });
    return sent.filter((s) => client.rooms.has(s.room)).map((s) => s.event);
  };

  const ALL = ['message', 'message:ack', 'message:outgoing', 'conversation:update', 'connection:status', 'call:update'];

  it.each([
    ['a dashboard login', undefined, ALL],
    ['an API key with no scope list (full access)', [], ALL],
    ['an API key with the wildcard scope', ['*'], ALL],
    ['a send-only API key', ['messages:write'], []],
    ['an API key with messages:read', ['messages:read'], ['message', 'message:ack', 'message:outgoing', 'conversation:update']],
    ['an API key with profiles:read', ['profiles:read'], ['connection:status']],
    // GET /calls names no scope: only full access lists calls over HTTP.
    ['an API key with every scope but the wildcard', [...API_KEY_SCOPES], ['message', 'message:ack', 'message:outgoing', 'conversation:update', 'connection:status']],
  ])('%s gets only the events it may read over HTTP', async (_, scopes, events) => {
    expect(got(await joined(scopes as string[] | undefined))).toEqual(events);
  });

  it('sends nothing to the profile room itself, which every socket of the profile is in', async () => {
    got(await joined(['messages:write']));
    expect(sent).toHaveLength(6);
    expect(sent.map((s) => s.room)).not.toContain('profile:p1');
  });

  it('a socket that leaves the profile leaves all its rooms', async () => {
    const client = await joined();
    expect(client.rooms.size).toBe(4);
    gateway.handleUnsubscribeProfile(client as any, { profileId: 'p1' });
    expect([...client.rooms]).toEqual([]);
  });
});
