// Who may do what around API keys and automation order, through the real app (HTTP → guards → Prisma →
// Postgres), tried as someone inside one organization would try them:
//   - an API key making a wider key;
//   - an order naming another organization's rule;
//   - one user using up the rate limit for everyone behind the same address.
// The unit specs pin the same rules with Prisma mocked.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { prisma } from '@multiwa/database';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { EngineManagerService } from '../src/modules/profiles/engine-manager.service';

const engineStub = {
  onModuleInit: () => undefined,
  onModuleDestroy: () => undefined,
  getEngine: () => null,
  getStatus: () => 'DISCONNECTED',
  // AutomationModule and MessagesModule hand the engine manager their work when the app boots.
  useAutomation: () => undefined,
  useGatedText: () => undefined,
};

type Session = { token: string; user: { id: string; organizationId: string } };

const tag = `ab${Date.now()}`;
// Registration and login allow 5 a minute per client IP: each call comes from its own address.
let clientSeq = 0;
const nextAddress = () => `10.77.${Math.floor(++clientSeq / 254) % 254}.${(clientSeq % 254) + 1}`;

describe('Access boundaries (e2e)', () => {
  let app: NestFastifyApplication;
  let owner: Session;
  let stranger: Session; // the owner of another organization

  const send = (method: 'GET' | 'POST' | 'PUT', url: string, auth: { token?: string; apiKey?: string }, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: auth.apiKey ? { 'x-api-key': auth.apiKey } : { authorization: `Bearer ${auth.token}` },
      ...(payload ? { payload } : {}),
    });

  async function session(url: string, payload: object): Promise<Session> {
    const res = await app.inject({ method: 'POST', url: `/api/v1${url}`, remoteAddress: nextAddress(), payload });
    const body = res.json();
    if (typeof body?.accessToken !== 'string') throw new Error(`${url} failed: ${res.statusCode} — ${res.body}`);
    return { token: body.accessToken, user: body.user };
  }
  const register = (who: string) =>
    session('/auth/register', { email: `${tag}-${who}@test.local`, password: 'password1234!', name: who, organizationName: `${tag}-${who}` });

  async function profileOf(s: Session) {
    const workspace = await prisma.workspace.findFirstOrThrow({ where: { organizationId: s.user.organizationId } });
    return prisma.profile.create({ data: { workspaceId: workspace.id, displayName: `${tag} line` } });
  }
  const rule = (profileId: string, priority: number) =>
    prisma.automation.create({ data: { profileId, name: `${tag} rule`, priority, triggerType: 'keyword', triggerConfig: { keywords: ['hi'] }, actions: [] } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EngineManagerService)
      .useValue(engineStub)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    owner = await register('owner');
    stranger = await register('stranger');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  it('lets a signed-in user create an API key, and refuses that key making another', async () => {
    const created = await send('POST', '/api-keys', owner, { name: `${tag} narrow`, permissions: ['messages:read'] });
    expect(created.statusCode).toBe(201);
    const wider = await send('POST', '/api-keys', { apiKey: created.json().key }, { name: `${tag} wider`, permissions: [] });
    expect(wider.statusCode).toBe(403);
    expect(await prisma.apiKey.count({ where: { userId: owner.user.id } })).toBe(1);
  });

  it("refuses an order naming another organization's rule, changes no priority, and still orders the profile's own", async () => {
    const mine = await rule((await profileOf(owner)).id, 5);
    const theirs = await rule((await profileOf(stranger)).id, 7);

    const refused = await send('POST', '/automation/reorder', owner, { profileId: mine.profileId, order: [mine.id, theirs.id] });
    expect(refused.statusCode).toBe(404);
    const priorities = await prisma.automation.findMany({ where: { id: { in: [mine.id, theirs.id] } }, select: { id: true, priority: true } });
    expect(Object.fromEntries(priorities.map((a) => [a.id, a.priority]))).toEqual({ [mine.id]: 5, [theirs.id]: 7 });

    expect((await send('POST', '/automation/reorder', owner, { profileId: mine.profileId, order: [mine.id] })).statusCode).toBe(201);
    expect((await prisma.automation.findUniqueOrThrow({ where: { id: mine.id } })).priority).toBe(1);
  });

  // The API stored any trigger, one nothing would ever run. A fraction was cut to the whole number below, and a number past
  // 32 bits was a 500.
  it('refuses a rule with a trigger nothing runs, or a number its column cannot hold, and stores none', async () => {
    const profileId = (await profileOf(owner)).id;
    const body = { profileId, name: `${tag} checked`, triggerConfig: {}, actions: [{ type: 'reply', message: 'Hi' }] };
    const answers = [
      await send('POST', '/automation', owner, { ...body, triggerType: 'schedule' }),
      await send('POST', '/automation', owner, { ...body, triggerType: 'all', cooldownSecs: 1.5 }),
      await send('POST', '/automation', owner, { ...body, triggerType: 'all', maxTriggersPerDay: 3_000_000_000 }),
    ];
    expect(answers.map((res) => res.statusCode)).toEqual([400, 400, 400]);
    expect(await prisma.automation.count({ where: { profileId } })).toBe(0);

    const saved = await send('POST', '/automation', owner, { ...body, triggerType: 'all', cooldownSecs: 30 });
    expect(saved.statusCode, saved.body).toBe(201);
    const changed = await send('PUT', `/automation/${saved.json().id}`, owner, { priority: 0.5 });
    expect([changed.statusCode, changed.json().message]).toEqual([400, ['priority must be an integer number']]);
    expect(await prisma.automation.findUniqueOrThrow({ where: { id: saved.json().id } })).toMatchObject({ priority: 1, cooldownSecs: 30 });
  });

  // Last: it uses up the owner's limit on GET /profiles for a minute.
  it("counts the rate limit per user: one user's 121st call in a minute is refused, another user's from the same address is not, and made-up tokens count against the address", async () => {
    const call = (authorization: string) =>
      app.inject({ method: 'GET', url: '/api/v1/profiles', remoteAddress: '10.78.0.1', headers: { authorization } });
    for (let i = 0; i < 120; i++) expect((await call(`Bearer ${owner.token}`)).statusCode).toBe(200);
    expect((await call(`Bearer ${owner.token}`)).statusCode).toBe(429);
    expect((await call(`Bearer ${stranger.token}`)).statusCode).toBe(200);

    for (let i = 0; i < 120; i++) expect((await call('Bearer made-up')).statusCode).toBe(401);
    expect((await call('Bearer made-up')).statusCode).toBe(429);
    expect((await call(`Bearer ${stranger.token}`)).statusCode).toBe(200);
  });
});
