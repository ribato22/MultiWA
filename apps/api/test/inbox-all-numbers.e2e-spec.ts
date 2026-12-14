// The inbox's "All numbers": GET /conversations without a profileId lists the chats of every profile GET /profiles lists
// for the caller, and GET /conversations/unread-count counts them per profile. Through the real app (HTTP → guards →
// Prisma → Postgres): never another organization's chats, nor those of a profile in no workspace, and an API key or a
// role reads no more than it does today.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { prisma } from '@multiwa/database';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { EngineManagerService } from '../src/modules/profiles/engine-manager.service';

const engineStub = { onModuleInit: () => undefined, onModuleDestroy: () => undefined, getEngine: () => null, getStatus: () => 'DISCONNECTED', useAutomation: () => undefined, useGatedText: () => undefined };

type Auth = { token?: string; apiKey?: string };
type Session = { token: string; user: { id: string; organizationId: string } };

const tag = `an${Date.now()}`;
// Registration and login allow 5 a minute per client IP: each call comes from its own address.
let clientSeq = 0;
const nextAddress = () => `10.79.${Math.floor(++clientSeq / 254) % 254}.${(clientSeq % 254) + 1}`;
const CUSTOMER = '628111000301';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 3, minute));

describe('Inbox: all numbers (e2e)', () => {
  let app: NestFastifyApplication;
  let owner: Session;
  let stranger: Session; // the owner of another organization
  let viewer: Session;
  const profile: Record<'line1' | 'line2' | 'theirs' | 'orphan', string> = {} as any;
  const chat: Record<'line1' | 'line2' | 'theirs' | 'orphan', string> = {} as any;

  const send = (method: 'GET' | 'POST', url: string, auth: Auth, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: auth.apiKey ? { 'x-api-key': auth.apiKey } : { authorization: `Bearer ${auth.token}` },
      ...(payload ? { payload } : {}),
    });
  const ids = async (url: string, auth: Auth) => {
    const res = await send('GET', url, auth);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().conversations.map((c: { id: string }) => c.id);
  };
  async function session(url: string, payload: object): Promise<Session> {
    const res = await app.inject({ method: 'POST', url: `/api/v1${url}`, remoteAddress: nextAddress(), payload });
    const body = res.json();
    if (typeof body?.accessToken !== 'string') throw new Error(`${url} failed: ${res.statusCode} — ${res.body}`);
    return { token: body.accessToken, user: body.user };
  }
  const register = (who: string) =>
    session('/auth/register', { email: `${tag}-${who}@test.local`, password: 'password1234!', name: who, organizationName: `${tag}-${who}` });
  const apiKey = async (permissions: string[]) => {
    const res = await send('POST', '/api-keys', owner, { name: `${tag} ${permissions.join(' ') || 'full'}`, permissions });
    expect(res.statusCode, res.body).toBe(201);
    return { apiKey: res.json().key as string };
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(EngineManagerService).useValue(engineStub).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    owner = await register('owner');
    stranger = await register('stranger');
    const added = await send('POST', '/organizations/members', owner, { email: `${tag}-viewer@test.local`, name: 'viewer', role: 'viewer' });
    expect(added.statusCode, added.body).toBe(201);
    viewer = await session('/auth/login', { email: `${tag}-viewer@test.local`, password: added.json().temporaryPassword });

    // The owner's organization has two workspaces, a number in each; the stranger's one; and a number in no workspace.
    const ownWorkspace = await prisma.workspace.findFirstOrThrow({ where: { organizationId: owner.user.organizationId } });
    const secondWorkspace = await prisma.workspace.create({ data: { organizationId: owner.user.organizationId, name: 'Branch', slug: `${tag}-branch` } });
    const theirWorkspace = await prisma.workspace.findFirstOrThrow({ where: { organizationId: stranger.user.organizationId } });
    const line = (workspaceId: string | null, n: number) =>
      prisma.profile.create({ data: { workspaceId, displayName: `${tag} line ${n}`, phoneNumber: `62812000000${n}` } });
    profile.line1 = (await line(ownWorkspace.id, 1)).id;
    profile.line2 = (await line(secondWorkspace.id, 2)).id;
    profile.theirs = (await line(theirWorkspace.id, 3)).id;
    profile.orphan = (await line(null, 4)).id;

    // The same customer writes to every number; each number's chat is its own. The newer chats are the other ones'.
    const conv = (profileId: string, name: string, minute: number, unreadCount: number) =>
      prisma.conversation.create({ data: { profileId, jid: `${CUSTOMER}@s.whatsapp.net`, name, lastMessageAt: at(minute), unreadCount } });
    chat.line1 = (await conv(profile.line1, 'Pak Joko', 1, 2)).id;
    chat.line2 = (await conv(profile.line2, 'Bu Sari', 2, 3)).id;
    chat.theirs = (await conv(profile.theirs, 'Theirs', 3, 5)).id;
    chat.orphan = (await conv(profile.orphan, 'Nobody', 4, 7)).id;
    // A contact of the number's own phone book names an unlinked chat; the stranger's contact of the same number must not.
    await prisma.contact.create({ data: { profileId: profile.line1, phone: CUSTOMER, name: 'Joko Susilo' } });
    await prisma.contact.create({ data: { profileId: profile.theirs, phone: CUSTOMER, name: 'Mallory' } });
    await prisma.conversation.update({ where: { id: chat.line2 }, data: { assignedUserId: owner.user.id } });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  it("lists the chats of exactly the numbers GET /profiles lists, the latest first, each naming its number", async () => {
    const res = await send('GET', '/conversations', owner);
    expect(res.statusCode, res.body).toBe(200);
    const { conversations, total } = res.json();
    expect(conversations.map((c: { id: string }) => c.id)).toEqual([chat.line2, chat.line1]);
    expect(total).toBe(2);

    const listed = (await send('GET', '/profiles', owner)).json().map((p: { id: string }) => p.id).sort();
    expect([...new Set(conversations.map((c: { profileId: string }) => c.profileId))].sort()).toEqual(listed);
    expect(conversations.map((c: any) => c.profile)).toEqual([
      { id: profile.line2, displayName: `${tag} line 2`, phoneNumber: '628120000002' },
      { id: profile.line1, displayName: `${tag} line 1`, phoneNumber: '628120000001' },
    ]);
    expect(conversations.map((c: any) => c.contactName)).toEqual([null, 'Joko Susilo']);

    // The stranger's list is theirs alone; neither lists the number in no workspace.
    expect(await ids('/conversations', stranger)).toEqual([chat.theirs]);
    // One number's list is as it was: another organization's number is still refused.
    expect(await ids(`/conversations?profileId=${profile.line1}`, owner)).toEqual([chat.line1]);
    expect((await send('GET', `/conversations?profileId=${profile.theirs}`, owner)).statusCode).toBe(403);
    expect((await send('GET', `/conversations?profileId=${profile.orphan}`, owner)).statusCode).toBe(403);
  });

  it('filters, searches and pages across the numbers', async () => {
    expect(await ids('/conversations?search=Joko', owner)).toEqual([chat.line1]);
    expect(await ids(`/conversations?search=${CUSTOMER}`, owner)).toEqual([chat.line2, chat.line1]);
    expect(await ids('/conversations?assignee=me', owner)).toEqual([chat.line2]);
    expect(await ids('/conversations?assignee=unassigned&status=open', owner)).toEqual([chat.line1]);
    const page = await send('GET', '/conversations?limit=1&offset=1', owner);
    expect([page.json().conversations.map((c: { id: string }) => c.id), page.json().total]).toEqual([[chat.line1], 2]);
  });

  it('counts the unread messages per number, of the numbers GET /profiles lists', async () => {
    const own = await send('GET', '/conversations/unread-count', owner);
    expect(own.json()).toEqual({ count: 5, byProfile: { [profile.line1]: 2, [profile.line2]: 3 } });
    expect((await send('GET', '/conversations/unread-count', stranger)).json()).toEqual({ count: 5, byProfile: { [profile.theirs]: 5 } });
  });

  it('a viewer reads the same list, as they read each number today', async () => {
    expect(await ids('/conversations', viewer)).toEqual([chat.line2, chat.line1]);
  });

  it('an API key lists every number only when it may also list the numbers (GET /profiles)', async () => {
    const both = await apiKey(['messages:read', 'profiles:read']);
    const full = await apiKey([]);
    expect(await ids('/conversations', both)).toEqual([chat.line2, chat.line1]);
    expect(await ids('/conversations', full)).toEqual([chat.line2, chat.line1]);
    expect((await send('GET', '/conversations/unread-count', both)).json().byProfile).toEqual({ [profile.line1]: 2, [profile.line2]: 3 });

    // Without profiles:read it reads one number's chats and the total, as today, but neither the list of every number
    // nor the numbers' ids.
    const messagesOnly = await apiKey(['messages:read']);
    expect((await send('GET', '/conversations', messagesOnly)).statusCode).toBe(403);
    expect((await send('GET', '/profiles', messagesOnly)).statusCode).toBe(403);
    expect(await ids(`/conversations?profileId=${profile.line1}`, messagesOnly)).toEqual([chat.line1]);
    expect((await send('GET', '/conversations/unread-count', messagesOnly)).json()).toEqual({ count: 5 });

    // Without messages:read it reads no chat at all, as today.
    const profilesOnly = await apiKey(['profiles:read']);
    expect((await send('GET', '/conversations', profilesOnly)).statusCode).toBe(403);
    expect((await send('GET', '/conversations/unread-count', profilesOnly)).statusCode).toBe(403);
  });
});
