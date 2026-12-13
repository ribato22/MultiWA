// API integration (e2e) test — boots the real NestJS app (Fastify) against the CI
// postgres/redis, with the SAME global config as production (configureApp: prefix,
// helmet, ValidationPipe whitelist), and drives real HTTP requests. This exercises the
// full HTTP -> pipe -> guard -> controller -> service -> Prisma -> bcrypt path that unit
// tests (which mock Prisma and never run the pipe) cannot.
//
// The WhatsApp engine is stubbed so no Chromium/puppeteer or reconnect timer starts.

import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { beforeAll, afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { prisma } from '@multiwa/database';
import { generateSync } from 'otplib';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { EngineManagerService } from '../src/modules/profiles/engine-manager.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { EmailService, PushService } from '@multiwa/engine-runtime';

/** The profiles whose session the API stopped (with ENGINE_HOST=api, the stub below). */
const stopped: string[] = [];
const engineStub = {
  onModuleInit: () => undefined,
  onModuleDestroy: () => undefined,
  getEngine: () => null,
  getStatus: () => 'DISCONNECTED',
  // AutomationModule and MessagesModule hand the engine manager their work when the app boots.
  useAutomation: () => undefined,
  useGatedText: () => undefined,
  disconnectProfile: async (profileId: string) => {
    stopped.push(profileId);
    return { status: 'disconnected' };
  },
};

// register() creates a fresh org + default workspace + "Default Account" + owner user.
let clientSeq = 0;
async function register(app: NestFastifyApplication, email: string): Promise<string> {
  clientSeq += 1;
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    // Unique client IP per call: /auth/register carries @Throttle(5/min), which is
    // per-IP — a growing e2e suite from one IP would rate-limit itself (429). Each
    // registration is treated as a distinct client. (req.ip = socket addr; no trustProxy.)
    remoteAddress: `10.9.${Math.floor(clientSeq / 254) % 254}.${(clientSeq % 254) + 1}`,
    payload: { email, password: 'password1234!', name: 'U', organizationName: `Org-${email}` },
  });
  const token = res.json()?.accessToken;
  if (typeof token !== 'string') {
    throw new Error(`register failed: ${res.statusCode} — ${res.body}`);
  }
  return token;
}

// A mock-engine profile of the token's organization, made the way the webhook test makes one.
async function profileOf(app: NestFastifyApplication, token: string): Promise<string> {
  const accountId: string = (await authGet(app, '/api/v1/accounts', token)).json()[0].id;
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/accounts/${accountId}/profiles`,
    headers: { authorization: `Bearer ${token}` },
    payload: { displayName: 'e2e-profile', engine: 'mock' },
  });
  expect([200, 201]).toContain(res.statusCode);
  return res.json().id;
}

const authGet = (app: NestFastifyApplication, url: string, token: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

describe('API (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EngineManagerService)
      .useValue(engineStub)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  it('boots and answers the root route', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBeLessThan(500);
  });

  // NotificationsService has no constructor of its own: Nest injects it through the one it inherits from Notifier. Without
  // the services, the app would still boot, and no notification would go out by email or push.
  it('gives the notifications service its email and push services', () => {
    const notifications = app.get(NotificationsService) as unknown as { emailService: unknown; pushService: unknown };
    expect(notifications.emailService).toBe(app.get(EmailService));
    expect(notifications.pushService).toBe(app.get(PushService));
  });

  // Against this run's PostgreSQL and Redis: the readiness check and the dependency metrics share their checks.
  it('reports PostgreSQL and Redis up at /health/ready and /metrics, with the memory Redis uses', async () => {
    const ready = await app.inject({ method: 'GET', url: '/api/v1/health/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().checks).toEqual({ database: 'ok', redis: 'ok' });

    const metrics = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    expect(metrics).toMatch(/^multiwa_dependency_up\{[^}]*dependency="postgres"[^}]*\} 1$/m);
    expect(metrics).toMatch(/^multiwa_dependency_up\{[^}]*dependency="redis"[^}]*\} 1$/m);
    expect(metrics).toMatch(/^multiwa_redis_memory_bytes\{[^}]*kind="used"[^}]*\} [1-9]\d*$/m);
    expect(metrics).toMatch(/^multiwa_redis_memory_bytes\{[^}]*kind="max"[^}]*\} \d+$/m);
  });

  // X-Request-Id is the reqId of Fastify's log lines for the request: a failed call's id finds them.
  it('answers every request with an X-Request-Id, and keeps a tidy one it was sent', async () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const idOf = async (url: string, headers: Record<string, string> = {}) =>
      (await app.inject({ method: 'GET', url, headers })).headers['x-request-id'];

    expect(await idOf('/api/v1/health')).toMatch(UUID);
    expect(await idOf('/api/v1/auth/me')).toMatch(UUID); // 401
    expect(await idOf('/api/v1/no-such-route')).toMatch(UUID); // 404
    expect(await idOf('/api/v1/health', { 'x-request-id': 'edge-7f3a.42' })).toBe('edge-7f3a.42');
    expect(await idOf('/api/v1/health', { 'x-request-id': 'a b<c>' })).toMatch(UUID);
  });

  // Through the dashboard's /api proxy the API shares the dashboard's origin: it runs no script but its own.
  it('sends a Content-Security-Policy that allows scripts from this origin only, and none to a stored file', async () => {
    const csp = (await app.inject({ method: 'GET', url: '/api/v1/health' })).headers['content-security-policy'];
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('upgrade-insecure-requests'); // a plain-HTTP install still loads Swagger UI

    // A stored file keeps the stricter policy of its route, which replaces helmet's.
    const dir = resolve(process.env.STORAGE_PATH || './media', 'media');
    const name = `${randomUUID()}.png`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, name), Buffer.from('89504e470d0a1a0a', 'hex'));
    try {
      const file = await app.inject({ method: 'GET', url: `/api/v1/uploads/file/media/${name}` });
      expect(file.statusCode).toBe(200);
      expect(file.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    } finally {
      rmSync(resolve(dir, name), { force: true });
    }
  });

  // The dashboard uploads a file, then sends a message with the URL the upload answered, and the send fetches that URL
  // from this API: an upload is stored in its type's folder, which the media route must serve.
  it('serves an uploaded file at the URL its upload answered', async () => {
    const token = await register(app, `upload_${Date.now()}@test.local`);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const boundary = 'multiwa-e2e-boundary';
    const upload = await app.inject({
      method: 'POST',
      url: '/api/v1/uploads/media',
      headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`),
        png,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    expect([200, 201]).toContain(upload.statusCode);
    const { url, key } = upload.json().data;
    try {
      const file = await app.inject({ method: 'GET', url: new URL(url).pathname });
      expect(file.statusCode).toBe(200);
      expect(file.rawPayload.equals(png)).toBe(true);
    } finally {
      rmSync(resolve(process.env.STORAGE_PATH || './media', key), { force: true });
    }
  });

  it('registers a user then logs in (HTTP -> pipe -> bcrypt -> Postgres)', async () => {
    const email = `e2e_${Date.now()}@test.local`;

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email,
        password: 'password1234!',
        name: 'E2E User',
        organizationName: 'E2E Org',
        // hostile extra: RegisterDto has no `role` — whitelist must strip it so the
        // caller can't self-assign a privileged role.
        role: 'super-admin',
      },
    });
    expect(reg.statusCode).toBe(201);
    const regBody = reg.json();
    expect(regBody.accessToken).toBeTruthy();
    expect(regBody.user.role).not.toBe('super-admin'); // extra field was stripped

    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'password1234!' },
    });
    expect([200, 201]).toContain(login.statusCode);
    expect(login.json().accessToken).toBeTruthy();
  });

  it('rejects a login with the wrong password (401)', async () => {
    const email = `e2e_${Date.now()}_b@test.local`;
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: 'password1234!', name: 'B', organizationName: 'B Org' },
    });

    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'wrong-password' },
    });
    expect(bad.statusCode).toBe(401);
  });

  it('rejects a register missing required fields (ValidationPipe runs end-to-end)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'x@test.local', password: 'password1234!' }, // no name / organizationName
    });
    expect(res.statusCode).toBe(400);
  });

  it('requires auth on a protected route (401 without a token)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(res.statusCode).toBe(401);
  });

  it('enforces the 12-char register password floor (400 under, 201 at)', async () => {
    const short = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `pw_${Date.now()}@test.local`, password: 'elevenchar1', name: 'P', organizationName: 'P Org' },
    });
    expect(short.statusCode).toBe(400); // 11 chars < 12

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `pw_ok_${Date.now()}@test.local`, password: 'twelvechars1', name: 'P', organizationName: 'P Org' },
    });
    expect(ok.statusCode).toBe(201); // exactly 12 chars
  });

  // Unqueued, both found the email free and each created an organization; the second user's insert then failed (500),
  // leaving an organization with no user. On a new server it could be the oldest: then nobody owns the server.
  it('answers two sign-ups with the same new email at once with 201 and 409, and leaves no organization without its owner', async () => {
    const tag = `race_${Date.now()}`;
    const signUp = (n: number) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: `10.10.0.${n}`, // the register throttle counts per client IP
        payload: { email: `${tag}@test.local`, password: 'password1234!', name: 'R', organizationName: tag },
      });
    const statuses = (await Promise.all([signUp(1), signUp(2)])).map((r) => r.statusCode);
    expect(statuses.sort()).toEqual([201, 409]);
    const orgs = await prisma.organization.findMany({ where: { name: tag }, select: { _count: { select: { users: true } } } });
    expect(orgs.map((o) => o._count.users)).toEqual([1]); // the winner's, with its owner
  });

  // Tenant isolation / IDOR: the TenantGuard must stop one org from reaching another
  // org's resources. Unit tests assert the guard is *applied* (route-coverage meta-test);
  // this proves it actually *blocks* over real HTTP + Prisma.
  describe('tenant isolation (IDOR)', () => {
    it("blocks cross-org access to another org's account, and scopes the list", async () => {
      const stamp = Date.now();
      const tokenA = await register(app, `idor_a_${stamp}@test.local`);
      const tokenB = await register(app, `idor_b_${stamp}@test.local`);
      expect(tokenA).toBeTruthy();
      expect(tokenB).toBeTruthy();

      // A owns a "Default Account" created at register time.
      const listA = await authGet(app, '/api/v1/accounts', tokenA);
      expect(listA.statusCode).toBe(200);
      const accountsA = listA.json();
      expect(Array.isArray(accountsA)).toBe(true);
      expect(accountsA.length).toBeGreaterThan(0);
      const accountIdA: string = accountsA[0].id;

      // Owner can read their own account.
      const ownerRead = await authGet(app, `/api/v1/accounts/${accountIdA}`, tokenA);
      expect(ownerRead.statusCode).toBe(200);

      // A different org's user cannot (TenantGuard → forbidden/not-found, never 200).
      const crossRead = await authGet(app, `/api/v1/accounts/${accountIdA}`, tokenB);
      expect([403, 404]).toContain(crossRead.statusCode);

      // B's account list must not leak A's account.
      const listB = await authGet(app, '/api/v1/accounts', tokenB);
      expect(listB.statusCode).toBe(200);
      expect((listB.json() as any[]).map((a) => a.id)).not.toContain(accountIdA);
    });

    it("blocks cross-org update and delete of another org's account", async () => {
      const stamp = Date.now();
      const tokenA = await register(app, `widor_a_${stamp}@test.local`);
      const tokenB = await register(app, `widor_b_${stamp}@test.local`);

      const accountIdA: string = (await authGet(app, '/api/v1/accounts', tokenA)).json()[0].id;

      // B cannot rename A's account (TenantGuard blocks the write, not just reads).
      const bUpdate = await app.inject({
        method: 'PUT',
        url: `/api/v1/accounts/${accountIdA}`,
        headers: { authorization: `Bearer ${tokenB}` },
        payload: { name: 'hacked-by-b' },
      });
      expect([403, 404]).toContain(bUpdate.statusCode);

      // B cannot delete A's account.
      const bDelete = await app.inject({
        method: 'DELETE',
        url: `/api/v1/accounts/${accountIdA}`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect([403, 404]).toContain(bDelete.statusCode);

      // A's account survives and was never renamed by B's blocked write.
      const aRead = await authGet(app, `/api/v1/accounts/${accountIdA}`, tokenA);
      expect(aRead.statusCode).toBe(200);
      expect(aRead.json().name).not.toBe('hacked-by-b');
    });
  });

  // DELETE /accounts/:id marks the account deleted. It still answered as before: read, renamed, deleted again, and
  // given new profiles.
  describe('a deleted account', () => {
    it('is not there: not listed, read, changed, deleted again or given a profile', async () => {
      const token = await register(app, `deleted_account_${Date.now()}@test.local`);
      const as = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
        app.inject({ method, url: `/api/v1/accounts${url}`, headers: { authorization: `Bearer ${token}` }, payload });
      const created = await as('POST', '', { name: 'Old line' });
      expect(created.statusCode, created.body).toBe(201);
      const id: string = created.json().id;
      const deleted = await as('DELETE', `/${id}`);
      expect(deleted.statusCode, deleted.body).toBe(200);

      const answers = [
        await as('GET', `/${id}`),
        await as('PUT', `/${id}`, { name: 'Back again' }),
        await as('DELETE', `/${id}`),
        await as('GET', `/${id}/profiles`),
        await as('POST', `/${id}/profiles`, { name: 'Ghost line' }),
      ];
      expect(answers.map((res) => [res.statusCode, res.json().message])).toEqual(
        Array(5).fill([403, 'Resource not found in your organization']),
      );
      expect((await as('GET', '')).json().map((account: { id: string }) => account.id)).not.toContain(id);
      expect(await prisma.account.findUniqueOrThrow({ where: { id } })).toMatchObject({ name: 'Old line', status: 'DELETED' });
      expect(await prisma.profile.count({ where: { accountId: id } })).toBe(0);
    });
  });

  // ENGINE_HOST=worker, as CI runs it, and no worker here: the engine command is never answered.
  describe('a worker that does not answer', () => {
    it.runIf(process.env.ENGINE_HOST === 'worker')("a profile's engine status is a 504, not a 500", async () => {
      const token = await register(app, `silent_worker_${Date.now()}@test.local`);
      const as = (method: 'GET' | 'POST', url: string, payload?: object) =>
        app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
      const [account] = (await as('GET', '/accounts')).json();
      const profile = await as('POST', `/accounts/${account.id}/profiles`, { name: 'Quiet line' });
      expect(profile.statusCode, profile.body).toBe(201);
      const status = await as('GET', `/profiles/${profile.json().id}/status`);
      expect([status.statusCode, status.json().message]).toEqual([504, 'WhatsApp did not answer in time']);
    });
  });

  // The dashboard saves four of the five preferences; a PATCH replaced them all, and a key it left out was on again.
  describe('notification preferences', () => {
    it('a PATCH changes the keys it names, and keeps the others', async () => {
      const token = await register(app, `preferences_${Date.now()}@test.local`);
      const patch = (payload: object) =>
        app.inject({ method: 'PATCH', url: '/api/v1/auth/preferences', headers: { authorization: `Bearer ${token}` }, payload });
      expect((await patch({ pushNotifications: false, notifyOnConnect: false })).statusCode).toBe(200);
      expect((await patch({ notifyOnMessage: false, notifyOnConnect: true })).statusCode).toBe(200);
      expect((await authGet(app, '/api/v1/auth/preferences', token)).json()).toEqual({
        pushNotifications: false,
        notifyOnConnect: true,
        notifyOnMessage: false,
      });
    });
  });

  // Settings' Save Changes sent the notification preferences only: no route changed a user's name.
  describe('your own name', () => {
    it('a PATCH /auth/me saves it, trimmed, and an empty one is a 400', async () => {
      const token = await register(app, `own_name_${Date.now()}@test.local`);
      const patch = (payload: object) =>
        app.inject({ method: 'PATCH', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` }, payload });

      const saved = await patch({ name: '  Ada Lovelace ' });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toMatchObject({ name: 'Ada Lovelace' });
      expect(saved.json()).not.toHaveProperty('passwordHash');
      expect((await authGet(app, '/api/v1/auth/me', token)).json().name).toBe('Ada Lovelace');

      expect((await patch({ name: '   ' })).statusCode).toBe(400);
      expect((await patch({})).statusCode).toBe(400);
      expect((await authGet(app, '/api/v1/auth/me', token)).json().name).toBe('Ada Lovelace');
    });
  });

  // API-key auth is how bots/integrations authenticate (not JWT). Exercises the
  // JwtOrApiKeyGuard + api-key passport strategy end-to-end.
  describe('API-key authentication', () => {
    it('creates a key and authenticates a request with x-api-key', async () => {
      const token = await register(app, `apikey_${Date.now()}@test.local`);
      expect(typeof token).toBe('string');

      // Sanity: the same token authenticates a known-good endpoint (isolates any
      // failure below to the api-keys route rather than the token).
      const sanity = await authGet(app, '/api/v1/accounts', token);
      expect(sanity.statusCode).toBe(200);

      // Create an API key (JWT-authed).
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/api-keys',
        headers: { authorization: `Bearer ${token}` },
        payload: { name: 'e2e-integration' },
      });
      expect([200, 201]).toContain(created.statusCode);
      const apiKey: string = created.json().key;
      expect(apiKey).toMatch(/^mwa_/); // raw key returned only on creation

      // The key authenticates a JwtOrApiKey-guarded endpoint.
      const withKey = await app.inject({
        method: 'GET',
        url: '/api/v1/accounts',
        headers: { 'x-api-key': apiKey },
      });
      expect(withKey.statusCode).toBe(200);

      // A bogus key is rejected.
      const bogus = await app.inject({
        method: 'GET',
        url: '/api/v1/accounts',
        headers: { 'x-api-key': 'mwa_not_a_real_key' },
      });
      expect(bogus.statusCode).toBe(401);
    });

    it('enforces API-key scopes: a messages:read key reads, cannot send, and reaches no route outside its scopes', async () => {
      const token = await register(app, `scope_${Date.now()}@test.local`);

      // A restricted, read-only messaging key.
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/api-keys',
        headers: { authorization: `Bearer ${token}` },
        payload: { name: 'read-only', permissions: ['messages:read'] },
      });
      expect([200, 201]).toContain(created.statusCode);
      const readKey: string = created.json().key;

      // The scope gate runs before tenant/validation, so sending is a clean 403
      // (missing messages:write) — not a 400/404 from the body/tenant.
      const send = await app.inject({
        method: 'POST',
        url: '/api/v1/messages/text',
        headers: { 'x-api-key': readKey },
        payload: { profileId: 'nonexistent', to: '628123', text: 'hi' },
      });
      expect(send.statusCode).toBe(403);

      // A read its scope names goes through.
      const unread = await app.inject({
        method: 'GET',
        url: '/api/v1/conversations/unread-count',
        headers: { 'x-api-key': readKey },
      });
      expect(unread.statusCode).toBe(200);

      // A route that names no scope is closed to a key with a scope list.
      const list = await app.inject({
        method: 'GET',
        url: '/api/v1/accounts',
        headers: { 'x-api-key': readKey },
      });
      expect(list.statusCode).toBe(403);
    });
  });

  // 2FA end to end: a backup code signs in once, and the row holds the secret sealed and the codes as HMACs.
  describe('two-factor sign-in', () => {
    it('signs in with a backup code once, and stores neither the secret nor the codes as shown', async () => {
      const email = `twofa_${Date.now()}@test.local`;
      const auth = { authorization: `Bearer ${await register(app, email)}` };
      let ip = 0;
      const from = () => `10.7.0.${++ip}`; // the sign-in routes allow 5 calls a minute per address

      const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/2fa/setup', headers: auth, remoteAddress: from() });
      const { secret } = setup.json();
      const enable = await app.inject({
        method: 'POST', url: '/api/v1/auth/2fa/enable', headers: auth, remoteAddress: from(),
        payload: { token: generateSync({ secret }) },
      });
      expect([200, 201]).toContain(enable.statusCode);
      const { backupCodes } = enable.json();

      const row = await prisma.user.findUniqueOrThrow({ where: { email }, select: { twoFactorSecret: true, backupCodes: true } });
      expect(row.twoFactorSecret).not.toContain(secret);
      expect(row.backupCodes).toHaveLength(8);
      expect(row.backupCodes.join(' ')).not.toContain(backupCodes[0]);

      const signIn = async (code: string) => {
        const login = await app.inject({
          method: 'POST', url: '/api/v1/auth/login', remoteAddress: from(),
          payload: { email, password: 'password1234!' },
        });
        expect(login.json()).toMatchObject({ requires2FA: true });
        return app.inject({
          method: 'POST', url: '/api/v1/auth/2fa/verify', remoteAddress: from(),
          payload: { twoFactorToken: login.json().twoFactorToken, token: code },
        });
      };
      const first = await signIn(backupCodes[0]);
      expect([200, 201], first.body).toContain(first.statusCode);
      expect(first.json().accessToken).toEqual(expect.any(String));
      expect((await signIn(backupCodes[0])).statusCode).toBe(401); // used
      expect((await prisma.user.findUniqueOrThrow({ where: { email } })).backupCodes).toHaveLength(7);
      // The code of the next 30 seconds: taken a step early, and newer than the one that turned 2FA on, which is spent.
      const next = generateSync({ secret, epoch: Math.floor(Date.now() / 1000) + 30 });
      expect([200, 201]).toContain((await signIn(next)).statusCode);
    });
  });

  // A body of the wrong shape is the caller's mistake: 400 from the ValidationPipe, before any service runs.
  describe('request bodies', () => {
    it('answers a malformed body with 400, and a well-formed one as before', async () => {
      const auth = { authorization: `Bearer ${await register(app, `bodies_${Date.now()}@test.local`)}` };
      const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth, payload });

      expect((await post('/api/v1/api-keys', { name: 'k', permissions: 'messages:read' })).statusCode).toBe(400);
      expect((await post('/api/v1/api-keys', { name: 'k', permissions: ['messages:raed'] })).statusCode).toBe(400);
      expect((await post('/api/v1/auth/change-password', { currentPassword: 'password1234!' })).statusCode).toBe(400);

      const created = await post('/api/v1/api-keys', { name: 'k', permissions: ['messages:read'], expiresInDays: 30 });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ permissions: ['messages:read'], expiresAt: expect.any(String) });
    });
  });

  // Session revocation: logout must invalidate the access token server-side (a stolen
  // or logged-out JWT can't keep working until it expires).
  describe('session revocation', () => {
    it('logout invalidates the access token', async () => {
      const token = await register(app, `logout_${Date.now()}@test.local`);

      const before = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(before.statusCode).toBe(200);

      const logout = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { authorization: `Bearer ${token}` },
      });
      expect([200, 201]).toContain(logout.statusCode);

      // The same token is now rejected (its session was removed).
      const after = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(after.statusCode).toBe(401);
    });

    // The guard takes the scheme in any case (RFC 6750); logout stripped only "Bearer ", answered success, and revoked nothing.
    it('a lowercase "bearer" signs out too, the refresh token with it', async () => {
      const ip = '10.50.0.3';
      const reg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: ip,
        payload: { email: `lowerlogout_${Date.now()}@test.local`, password: 'password1234!', name: 'L', organizationName: 'L Org' },
      });
      const { accessToken, refreshToken } = reg.json();
      const send = (method: 'GET' | 'POST', url: string) =>
        app.inject({ method, url: `/api/v1/auth/${url}`, remoteAddress: ip, headers: { authorization: `bearer ${accessToken}` } });

      expect((await send('GET', 'me')).statusCode).toBe(200); // the guard takes it
      expect([200, 201]).toContain((await send('POST', 'logout')).statusCode);
      const refresh = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', remoteAddress: ip, payload: { refreshToken } });
      expect([(await send('GET', 'me')).statusCode, refresh.statusCode]).toEqual([401, 401]);
    });
  });

  // Refresh tokens are revocable + rotated with reuse detection, so a leaked or
  // logged-out refresh token can't keep minting access tokens.
  describe('refresh token rotation & revocation', () => {
    it('rotates the refresh token and rejects reuse of the old one', async () => {
      // Dedicated client IP: /auth/register is per-IP throttled (5/min).
      const ip = '10.50.0.1';
      const email = `refresh_${Date.now()}@test.local`;
      const reg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: ip,
        payload: { email, password: 'password1234!', name: 'R', organizationName: 'R Org' },
      });
      expect(reg.statusCode).toBe(201);
      const r1: string = reg.json().refreshToken;
      expect(r1).toBeTruthy();

      // Rotate: exchange r1 for a fresh pair.
      const rot = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        remoteAddress: ip,
        payload: { refreshToken: r1 },
      });
      expect([200, 201]).toContain(rot.statusCode);
      const r2: string = rot.json().refreshToken;
      expect(r2).toBeTruthy();
      expect(r2).not.toBe(r1);

      // Replaying the now-rotated r1 is reuse → rejected, and it revokes the whole
      // family, so even the fresh r2 is dead afterwards.
      const reuse = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        remoteAddress: ip,
        payload: { refreshToken: r1 },
      });
      expect(reuse.statusCode).toBe(401);

      const afterReuse = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        remoteAddress: ip,
        payload: { refreshToken: r2 },
      });
      expect(afterReuse.statusCode).toBe(401);
    });

    it('logout revokes the refresh token (no new access tokens after logout)', async () => {
      const ip = '10.50.0.2';
      const email = `refreshlogout_${Date.now()}@test.local`;
      const reg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: ip,
        payload: { email, password: 'password1234!', name: 'R', organizationName: 'R Org' },
      });
      const { accessToken, refreshToken } = reg.json();

      const logout = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        remoteAddress: ip,
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect([200, 201]).toContain(logout.statusCode);

      const refresh = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        remoteAddress: ip,
        payload: { refreshToken },
      });
      expect(refresh.statusCode).toBe(401);
    });
  });

  // Webhooks are profile-scoped; the profile is org-scoped, so webhook access is
  // isolated across orgs. (This is the surface behind the recent bot integration.)
  describe('webhooks (profile-scoped, cross-org isolation)', () => {
    it('creates a webhook for own profile and blocks another org', async () => {
      const stamp = Date.now();
      const tokenA = await register(app, `wh_a_${stamp}@test.local`);
      const tokenB = await register(app, `wh_b_${stamp}@test.local`);

      const accountIdA: string = (await authGet(app, '/api/v1/accounts', tokenA)).json()[0].id;

      // A creates a profile (mock engine — no real WhatsApp session).
      const profileRes = await app.inject({
        method: 'POST',
        url: `/api/v1/accounts/${accountIdA}/profiles`,
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { displayName: 'e2e-profile', engine: 'mock' },
      });
      expect([200, 201]).toContain(profileRes.statusCode);
      const profileIdA: string = profileRes.json().id;
      expect(profileIdA).toBeTruthy();

      // A creates a webhook for that profile.
      const whCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/webhooks',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { profileId: profileIdA, url: 'https://bot.example.com/hook', events: ['message.received'] },
      });
      expect([200, 201]).toContain(whCreate.statusCode);

      // A can list its own profile's webhooks.
      const listA = await authGet(app, `/api/v1/webhooks?profileId=${profileIdA}`, tokenA);
      expect(listA.statusCode).toBe(200);
      expect((listA.json() as any[]).length).toBeGreaterThan(0);

      // B cannot create a webhook on A's profile (TenantGuard on body.profileId).
      const bCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/webhooks',
        headers: { authorization: `Bearer ${tokenB}` },
        payload: { profileId: profileIdA, url: 'https://evil.example.com/hook', events: ['message.received'] },
      });
      expect([403, 404]).toContain(bCreate.statusCode);

      // B cannot list A's profile's webhooks either.
      const bList = await authGet(app, `/api/v1/webhooks?profileId=${profileIdA}`, tokenB);
      expect([403, 404]).toContain(bList.statusCode);
    });

    // Prisma refuses a null for a column that must have a value: each of these updates was a 500.
    it('an update with null for url, events, headers or enabled is a 400, and changes nothing', async () => {
      const token = await register(app, `wh_null_${Date.now()}@test.local`);
      const send = (method: 'POST' | 'PUT', url: string, payload: object) =>
        app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
      const accountId: string = (await authGet(app, '/api/v1/accounts', token)).json()[0].id;
      const profileId: string = (await send('POST', `/accounts/${accountId}/profiles`, { displayName: 'e2e-null', engine: 'mock' })).json().id;
      const hook = (await send('POST', '/webhooks', { profileId, url: 'https://bot.example.com/hook', events: ['message.received'] })).json();

      const answers = [];
      for (const body of [{ url: null }, { events: null }, { headers: null }, { enabled: null }]) answers.push((await send('PUT', `/webhooks/${hook.id}`, body)).statusCode);
      expect(answers).toEqual([400, 400, 400, 400]);
      expect((await authGet(app, `/api/v1/webhooks/${hook.id}`, token)).json()).toMatchObject({
        url: 'https://bot.example.com/hook',
        events: ['message.received'],
        headers: {},
        enabled: true,
      });
      expect((await send('PUT', `/webhooks/${hook.id}`, { enabled: false })).json()).toMatchObject({ enabled: false }); // a value still goes
    });
  });

  // Reading a chat is the agent reading what the customer wrote. A message sent to the customer keeps the status its
  // receipts gave it: a failed send stays failed, and a broadcast counts its delivered and read messages from it.
  describe('reading a chat', () => {
    it('marks the incoming messages read and leaves each outgoing one as it was', async () => {
      const token = await register(app, `read_${Date.now()}@test.local`);
      const profileId = await profileOf(app, token);
      const jid = '628111000222@s.whatsapp.net';
      const conversation = await prisma.conversation.create({ data: { profileId, jid, unreadCount: 2 } });
      let n = 0; // a message is stored once per profile: each its own WhatsApp id
      const message = (direction: string, status: string) =>
        prisma.message.create({
          data: { profileId, conversationId: conversation.id, messageId: `e2e-${direction}-${status}-${++n}`, direction, senderJid: jid,
            type: 'text', content: { text: status }, status, timestamp: new Date() },
        });
      for (const [direction, status] of [['incoming', 'received'], ['incoming', 'received'], ['outgoing', 'pending'],
        ['outgoing', 'sent'], ['outgoing', 'delivered'], ['outgoing', 'failed']]) await message(direction, status);

      const read = await app.inject({ method: 'PUT', url: `/api/v1/conversations/${conversation.id}/read`, headers: { authorization: `Bearer ${token}` } });
      expect(read.statusCode).toBe(200);

      const statuses = await prisma.message.findMany({ where: { conversationId: conversation.id }, select: { direction: true, status: true } });
      expect(statuses.map((m) => `${m.direction}:${m.status}`).sort()).toEqual(
        ['incoming:read', 'incoming:read', 'outgoing:delivered', 'outgoing:failed', 'outgoing:pending', 'outgoing:sent']);
      expect((await prisma.conversation.findUnique({ where: { id: conversation.id } }))?.unreadCount).toBe(0);
    });
  });

  // Calls are recorded by the engine runtime and no endpoint creates one, so the rows are seeded through Prisma. What is
  // under test is the HTTP -> TenantGuard -> CallsService -> Prisma path that keeps a call inside its organization.
  describe('calls (profile-scoped, cross-org isolation)', () => {
    const FROM = '628111000111@s.whatsapp.net';

    // A missed call is recorded with an open follow-up.
    const missedCall = (profileId: string, waCallId: string, startedAt?: Date) =>
      prisma.call.create({ data: { profileId, waCallId, fromJid: FROM, outcome: 'missed', endedAt: new Date(), ...(startedAt ? { startedAt } : {}) } });

    it("blocks cross-org access to another org's calls, and open-count counts only its own organization", async () => {
      const stamp = Date.now();
      const tokenA = await register(app, `calls_a_${stamp}@test.local`);
      const tokenB = await register(app, `calls_b_${stamp}@test.local`);
      const profileA = await profileOf(app, tokenA);
      const profileB = await profileOf(app, tokenB);
      const callA = await missedCall(profileA, `e2e-${stamp}-a1`);
      const callB = await missedCall(profileB, `e2e-${stamp}-b1`);
      await missedCall(profileB, `e2e-${stamp}-b2`);

      // The owner reads its call, and finds it in the list of its profile.
      const ownRead = await authGet(app, `/api/v1/calls/${callA.id}`, tokenA);
      expect(ownRead.statusCode).toBe(200);
      expect(ownRead.json().fromJid).toBe(FROM);
      const ownList = await authGet(app, `/api/v1/calls?profileId=${profileA}`, tokenA);
      expect(ownList.statusCode).toBe(200);
      expect((ownList.json().calls as any[]).map((c) => c.id)).toEqual([callA.id]);

      // Another org's user reaches neither (TenantGuard: a call through its profile, a profile through its workspace).
      const crossRead = await authGet(app, `/api/v1/calls/${callA.id}`, tokenB);
      expect(crossRead.statusCode).toBe(403);
      const crossList = await authGet(app, `/api/v1/calls?profileId=${profileA}`, tokenB);
      expect(crossList.statusCode).toBe(403);

      // A page cursor is a call of the listed profile: a call of another organization is refused, not silently skipped.
      const foreignCursor = await authGet(app, `/api/v1/calls?profileId=${profileA}&cursor=${callB.id}`, tokenA);
      expect(foreignCursor.statusCode).toBe(400);
      const ownCursor = await authGet(app, `/api/v1/calls?profileId=${profileA}&cursor=${callA.id}`, tokenA);
      expect(ownCursor.statusCode).toBe(200);
      expect(ownCursor.json().calls).toEqual([]); // the page after the only call

      // ...nor changes it: the blocked write leaves the follow-up as it was.
      const crossWrite = await app.inject({
        method: 'PATCH',
        url: `/api/v1/calls/${callA.id}`,
        headers: { authorization: `Bearer ${tokenB}` },
        payload: { followUp: 'done' },
      });
      expect(crossWrite.statusCode).toBe(403);
      expect((await authGet(app, `/api/v1/calls/${callA.id}`, tokenA)).json().followUp).toBe('open');

      // open-count has no tenant check of its own: it counts the organization of the caller and nothing else.
      expect((await authGet(app, '/api/v1/calls/open-count', tokenA)).json()).toEqual({ count: 1 });
      expect((await authGet(app, '/api/v1/calls/open-count', tokenB)).json()).toEqual({ count: 2 });
    });

    // "Load more" on a filtered list: the call an agent loaded last may stop matching the filter before the next page is
    // asked for. The page starts from that call's position, so it must not lose a call of its own (Prisma's cursor + skip: 1
    // dropped one row whether or not the cursor row still matched the filter).
    it('pages a filtered list past a cursor call that no longer matches the filter, skipping none', async () => {
      const stamp = Date.now();
      const token = await register(app, `calls_page_${stamp}@test.local`);
      const profileId = await profileOf(app, token);
      // three open calls, a second apart: newest first they are c, b, a
      const [a, b, c] = await Promise.all([0, 1, 2].map((i) => missedCall(profileId, `e2e-${stamp}-p${i}`, new Date(stamp - 10_000 + i * 1_000))));
      const ids = (res: { json: () => { calls: Array<{ id: string }> } }) => res.json().calls.map((call) => call.id);
      const open = `/api/v1/calls?profileId=${profileId}&followUp=open&limit=1`;

      const first = await authGet(app, open, token);
      expect(first.statusCode).toBe(200);
      expect(ids(first)).toEqual([c.id]);
      expect(first.json().nextCursor).toBe(c.id);

      // The agent marks the call they loaded last Done, then clicks "Load more": it is not in the open list any more.
      const done = await app.inject({
        method: 'PATCH',
        url: `/api/v1/calls/${c.id}`,
        headers: { authorization: `Bearer ${token}` },
        payload: { followUp: 'done' },
      });
      expect(done.statusCode).toBe(200);

      const second = await authGet(app, `${open}&cursor=${c.id}`, token);
      expect(second.statusCode).toBe(200);
      expect(ids(second)).toEqual([b.id]); // the next call, not the one after it
      expect(second.json().nextCursor).toBe(b.id);

      const third = await authGet(app, `${open}&cursor=${b.id}`, token);
      expect(ids(third)).toEqual([a.id]);
      expect(third.json().nextCursor).toBeNull();
    });
  });

  // A workspace's or an organization's profiles are deleted as one profile is: the cascade from the workspace or the
  // organization only dropped rows, and left the sessions running and their files on disk.
  describe('deleting a workspace or an owner account', () => {
    const before = { host: process.env.ENGINE_HOST, sessions: process.env.SESSIONS_DIR };
    let sessions: string;
    beforeEach(() => {
      sessions = mkdtempSync(join(tmpdir(), 'e2e-sessions-'));
      process.env.SESSIONS_DIR = sessions;
      process.env.ENGINE_HOST = 'api'; // the stub stops the session; a worker would be waited for
      stopped.length = 0;
    });
    afterEach(() => {
      for (const [key, value] of [['ENGINE_HOST', before.host], ['SESSIONS_DIR', before.sessions]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(sessions, { recursive: true, force: true });
    });
    const withSession = async (token: string) => {
      const profileId = await profileOf(app, token);
      mkdirSync(join(sessions, profileId, 'session'), { recursive: true });
      writeFileSync(join(sessions, profileId, 'session', 'creds.json'), '{}');
      return profileId;
    };

    it("stops a workspace's sessions and removes their files", async () => {
      const token = await register(app, `workspace_delete_${Date.now()}@test.local`);
      const profileId = await withSession(token);
      const workspaceId: string = (await authGet(app, '/api/v1/workspaces', token)).json()[0].id;

      const res = await app.inject({ method: 'DELETE', url: `/api/v1/workspaces/${workspaceId}`, headers: { authorization: `Bearer ${token}` } });

      expect(res.statusCode, res.body).toBe(200);
      expect(stopped).toEqual([profileId]);
      expect(existsSync(join(sessions, profileId))).toBe(false);
      expect(await prisma.profile.findUnique({ where: { id: profileId } })).toBeNull();
    });

    it("stops the sessions of an owner's organization and removes their files", async () => {
      const token = await register(app, `owner_delete_${Date.now()}@test.local`);
      const profileId = await withSession(token);

      const res = await app.inject({
        method: 'DELETE',
        url: '/api/v1/auth/account',
        headers: { authorization: `Bearer ${token}` },
        remoteAddress: '10.6.0.1', // its own address: the route takes 5 a minute from one
        payload: { password: 'password1234!' },
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(stopped).toEqual([profileId]);
      expect(existsSync(join(sessions, profileId))).toBe(false);
    });
  });
});
