// The statistics that Postgres computes in raw SQL (the trend, the hourly spread, contact growth, top tags and response
// times, and the tag counts a broadcast's picker shows), and the dashboard's scope (an organization, or one of its
// profiles), through the real app against seeded messages: the unit specs mock Prisma, so only this runs the SQL itself.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { prisma } from '@multiwa/database';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { EngineManagerService } from '../src/modules/profiles/engine-manager.service';

const engineStub = { onModuleInit: () => undefined, onModuleDestroy: () => undefined, getEngine: () => null, getStatus: () => 'DISCONNECTED', useAutomation: () => undefined, useGatedText: () => undefined };
const tag = `st${Date.now()}`;
const RANGE = 'startDate=2026-12-01T00:00:00.000Z&endDate=2026-12-02T00:00:00.000Z';

describe('Statistics computed in SQL (e2e)', () => {
  let app: NestFastifyApplication;
  let token = '';
  let profileId = '';

  const get = async (url: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EngineManagerService)
      .useValue(engineStub)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    const res = await app.inject({
      method: 'POST', url: '/api/v1/auth/register', remoteAddress: '10.78.0.1',
      payload: { email: `${tag}@test.local`, password: 'password1234!', name: 'Owner', organizationName: tag },
    });
    token = res.json().accessToken;
    const workspace = await prisma.workspace.findFirstOrThrow({ where: { organizationId: res.json().user.organizationId } });
    profileId = (await prisma.profile.create({ data: { workspaceId: workspace.id, displayName: `${tag} line` } })).id;

    // Two customers and a group, on 1 December 2026 (UTC). [time, direction, status?]
    const chats: Array<[string, string, Array<[string, 'incoming' | 'outgoing', string?]>]> = [
      ['628111@s.whatsapp.net', 'user', [
        ['09:00:00', 'incoming'], ['09:00:30', 'incoming'], // one turn: the second message does not start another
        ['09:02:00', 'outgoing'], ['09:05:00', 'outgoing'], // answered after 120 s
        ['10:00:00', 'incoming'], ['10:00:10', 'outgoing', 'failed'], ['10:01:00', 'outgoing'], // 60 s: a failed send is no answer
      ]],
      ['628222@s.whatsapp.net', 'user', [['09:30:00', 'incoming'], ['09:30:30', 'outgoing'], ['11:00:00', 'incoming']]], // 30 s, then unanswered
      ['1203630@g.us', 'group', [['09:10:00', 'incoming'], ['09:10:05', 'outgoing']]], // a group: no response time
    ];
    let n = 0;
    for (const [jid, type, messages] of chats) {
      const conversation = await prisma.conversation.create({ data: { profileId, jid, type } });
      for (const [time, direction, status] of messages) {
        await prisma.message.create({
          data: {
            profileId, conversationId: conversation.id, messageId: `${tag}-${++n}`, direction, senderJid: jid, type: 'text',
            content: { text: 'x' }, status: status ?? (direction === 'incoming' ? 'received' : 'sent'), timestamp: new Date(`2026-12-01T${time}.000Z`),
          },
        });
      }
    }
    await prisma.contact.createMany({ data: [{ profileId, phone: '628111', tags: ['vip', 'new'] }, { profileId, phone: '628222', tags: ['vip'] }] });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  it('the response times: each customer turn to the first answer, groups and failed sends left out', async () => {
    const stats = await get(`/statistics/response-time?profileId=${profileId}&${RANGE}`);
    expect(stats).toMatchObject({ averageResponseTime: 70, medianResponseTime: 60, percentile95: 120, answered: 3, unanswered: 1 });
    expect(stats.byHour).toHaveLength(24);
    expect(stats.byHour.filter((h: { avgResponseTime: number | null }) => h.avgResponseTime !== null))
      .toEqual([{ hour: 9, avgResponseTime: 75 }, { hour: 10, avgResponseTime: 60 }]);
  });

  it('no messages in the range: no times, and nothing made up', async () => {
    const stats = await get(`/statistics/response-time?profileId=${profileId}&startDate=2026-11-01T00:00:00.000Z&endDate=2026-11-02T00:00:00.000Z`);
    expect(stats).toMatchObject({ averageResponseTime: null, medianResponseTime: null, percentile95: null, answered: 0, unanswered: 0 });
    expect(stats.byHour.every((h: { avgResponseTime: number | null }) => h.avgResponseTime === null)).toBe(true);
  });

  it('the trend, by day, hour and ISO week', async () => {
    expect(await get(`/statistics/messages/trend?profileId=${profileId}&${RANGE}`)).toEqual([{ period: '2026-12-01', incoming: 6, outgoing: 6 }]);
    expect(await get(`/statistics/messages/trend?profileId=${profileId}&granularity=hour&${RANGE}`)).toEqual([
      { period: '2026-12-01 09:00', incoming: 4, outgoing: 4 },
      { period: '2026-12-01 10:00', incoming: 1, outgoing: 2 },
      { period: '2026-12-01 11:00', incoming: 1, outgoing: 0 },
    ]);
    expect(await get(`/statistics/messages/trend?profileId=${profileId}&granularity=week&${RANGE}`)).toEqual([{ period: '2026-W49', incoming: 6, outgoing: 6 }]);
  });

  it('the messages of each hour of the day', async () => {
    const { hourly } = await get(`/statistics/messages?profileId=${profileId}&${RANGE}`);
    expect(hourly).toHaveLength(24);
    expect(hourly.filter((h: { count: number }) => h.count > 0)).toEqual([{ hour: 9, count: 8 }, { hour: 10, count: 3 }, { hour: 11, count: 1 }]);
  });

  it('the new contacts of each day, and the tags most used', async () => {
    const { total, withTags, growth, topTags } = await get(`/statistics/contacts?profileId=${profileId}`);
    expect([total, withTags]).toEqual([2, 2]);
    expect(growth).toEqual([{ date: new Date().toISOString().slice(0, 10), count: 2 }]);
    expect(topTags).toEqual([{ tag: 'vip', count: 2 }, { tag: 'new', count: 1 }]);
  });

  it('the tags a broadcast can go to, each with how many contacts carry it', async () => {
    expect(await get(`/contacts/tags?profileId=${profileId}`)).toEqual([{ tag: 'vip', count: 2 }, { tag: 'new', count: 1 }]);
  });

  it("the dashboard counts the organization's own: none for an organization without a profile", async () => {
    expect(await get('/statistics/dashboard')).toMatchObject({ profiles: { total: 1 }, messages: { total: 12 }, contacts: { total: 2 } });
    const other = await app.inject({
      method: 'POST', url: '/api/v1/auth/register', remoteAddress: '10.78.0.2',
      payload: { email: `${tag}-other@test.local`, password: 'password1234!', name: 'Other', organizationName: `${tag}-other` },
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/statistics/dashboard', headers: { authorization: `Bearer ${other.json().accessToken}` } });
    expect(res.json()).toEqual({ profiles: { total: 0, connected: 0 }, messages: { total: 0, today: 0 }, contacts: { total: 0 }, broadcasts: { total: 0 } });
  });

  it("the dashboard of one profile counts that profile's own, and another organization's profile is a 403", async () => {
    const { workspaceId } = await prisma.profile.findUniqueOrThrow({ where: { id: profileId } });
    const quiet = await prisma.profile.create({ data: { workspaceId, displayName: `${tag} quiet` } });
    expect(await get('/statistics/dashboard')).toMatchObject({ profiles: { total: 2 }, messages: { total: 12 }, contacts: { total: 2 } });
    expect(await get(`/statistics/dashboard?profileId=${profileId}`)).toMatchObject({ profiles: { total: 1 }, messages: { total: 12 }, contacts: { total: 2 } });
    expect(await get(`/statistics/dashboard?profileId=${quiet.id}`)).toEqual({
      profiles: { total: 1, connected: 0 }, messages: { total: 0, today: 0 }, contacts: { total: 0 }, broadcasts: { total: 0 },
    });

    const other = await app.inject({
      method: 'POST', url: '/api/v1/auth/register', remoteAddress: '10.78.0.3',
      payload: { email: `${tag}-third@test.local`, password: 'password1234!', name: 'Third', organizationName: `${tag}-third` },
    });
    const res = await app.inject({
      method: 'GET', url: `/api/v1/statistics/dashboard?profileId=${profileId}`, headers: { authorization: `Bearer ${other.json().accessToken}` },
    });
    expect(res.statusCode).toBe(403);
  });
});
