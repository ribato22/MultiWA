// Revoking a session, every other session, or changing the password signs those devices out for good: their refresh
// tokens go with their sessions, or they would refresh straight back in. Two devices sign in for real (JwtService,
// AuthService, SessionsService) against in-memory session and refresh-token tables.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';

const db = vi.hoisted(() => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = { session: [], refreshToken: [] };
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => (v !== null && typeof v === 'object' && 'not' in v ? row[k] !== v.not : (row[k] ?? null) === v));
  let ids = 0;
  const row = (name: string, data: Row) => ({ id: `${name}-${++ids}`, revokedAt: null, lastActiveAt: new Date(), createdAt: new Date(), ...data }); // with the defaults
  const table = (name: string) => ({
    findUnique: async ({ where }: Row) => tables[name].find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where }: Row) => tables[name].find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: Row) => tables[name].filter((r) => matches(r, where)),
    create: async ({ data }: Row) => tables[name][tables[name].push(row(name, data)) - 1],
    upsert: async ({ where, create }: Row) => tables[name].find((r) => matches(r, where)) ?? tables[name][tables[name].push(row(name, create)) - 1],
    update: async ({ where, data }: Row) => Object.assign(tables[name].find((r) => matches(r, where))!, data),
    updateMany: async ({ where, data }: Row) => {
      const hit = tables[name].filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    delete: async ({ where }: Row) => tables[name].splice(tables[name].findIndex((r) => matches(r, where)), 1)[0],
    deleteMany: async ({ where }: Row) => {
      const before = tables[name].length;
      tables[name] = tables[name].filter((r) => !matches(r, where));
      return { count: before - tables[name].length };
    },
  });
  const user: Row = { id: 'user-1', email: 'ada@example.com', name: 'Ada', role: 'owner', organizationId: 'org-1', isActive: true, twoFactorEnabled: false };
  const prisma = {
    session: table('session'),
    refreshToken: table('refreshToken'),
    user: { findUnique: async () => user, update: async ({ data }: Row) => Object.assign(user, data) },
  };
  return { tables, user, prisma };
});
vi.mock('@multiwa/database', () => ({ prisma: db.prisma }));
vi.mock('./server-owner', () => ({ isServerOwner: vi.fn().mockResolvedValue(false), assertServerOwnerMayLeave: vi.fn() }));

import { AuthService } from './auth.service';
import { SessionsService } from './sessions.service';

const SECRETS: Record<string, string> = { JWT_SECRET: 'test-access-secret', JWT_REFRESH_SECRET: 'test-refresh-secret' };
const jwt = new JwtService({ secret: SECRETS.JWT_SECRET, signOptions: { expiresIn: '7d' } });
const sessions = new SessionsService({ disconnectSession: vi.fn(), disconnectOtherSessions: vi.fn() } as any);
const auth = new AuthService(jwt, {} as any, sessions, { get: (k: string, d?: unknown) => SECRETS[k] ?? d } as any, {} as any);

const signIn = (device: string) => auth.login({ email: db.user.email, password: 'the old password' }, '10.0.0.1', device) as Promise<{ accessToken: string; refreshToken: string }>;
/** Whether the device is still in: its access token passes, and its refresh token gives a new pair. */
async function signedIn(tokens: { accessToken: string; refreshToken: string }) {
  const access = await sessions.validateAndTouch(tokens.accessToken);
  const refresh = await auth.refreshToken(tokens.refreshToken).then(() => true, () => false);
  return { access, refresh };
}
const OUT = { access: false, refresh: false };
const IN = { access: true, refresh: true };

let oldHash: string;
beforeAll(async () => {
  oldHash = await bcrypt.hash('the old password', 4);
});
beforeEach(() => {
  db.user.passwordHash = oldHash; // a test may have changed it
  db.tables.session = [];
  db.tables.refreshToken = [];
});

describe('a revoked device cannot refresh back in', () => {
  it('revoking a session signs its device out, with the access tokens it refreshed before; the other device stays', async () => {
    const phone = await signIn('Phone');
    const laptop = await signIn('Laptop');
    const phoneLater = await auth.refreshToken(phone.refreshToken); // the phone refreshed once: two access tokens
    await sessions.revokeSession('user-1', db.tables.session[db.tables.session.length - 1].id);
    expect(await sessions.validateAndTouch(phone.accessToken)).toBe(false);
    expect(await signedIn(phoneLater)).toEqual(OUT);
    expect(await signedIn(laptop)).toEqual(IN);
  });

  // Signing out revoked every device's refresh token, and kept the access tokens this device refreshed before.
  it('signing out signs this device out, with the access tokens it refreshed before; the other device stays', async () => {
    const phone = await signIn('Phone');
    const laptop = await signIn('Laptop');
    const phoneLater = await auth.refreshToken(phone.refreshToken);
    await auth.logout(phoneLater.accessToken);
    expect(await sessions.validateAndTouch(phone.accessToken)).toBe(false);
    expect(await signedIn(phoneLater)).toEqual(OUT);
    expect(await signedIn(laptop)).toEqual(IN);
  });

  it('signing out of a session from before families were kept revokes every refresh token, failing closed', async () => {
    const phone = await signIn('Phone');
    const laptop = await signIn('Laptop');
    db.tables.session.find((s) => s.userAgent === 'Phone')!.family = null;
    await auth.logout(phone.accessToken);
    expect(await signedIn(phone)).toEqual(OUT);
    expect(await auth.refreshToken(laptop.refreshToken).then(() => true, () => false)).toBe(false);
    expect(await sessions.validateAndTouch(laptop.accessToken)).toBe(true);
  });

  it('signing out every other session signs them out; this one stays', async () => {
    const phone = await signIn('Phone');
    const laptop = await signIn('Laptop');
    await sessions.revokeAllSessions('user-1', laptop.accessToken);
    expect(await signedIn(phone)).toEqual(OUT);
    expect(await signedIn(laptop)).toEqual(IN);
  });

  it('a new password signs every other device out; this one stays', async () => {
    const phone = await signIn('Phone');
    const laptop = await signIn('Laptop');
    await auth.changePassword('user-1', 'the old password', 'a new and longer password', laptop.accessToken);
    expect(await signedIn(phone)).toEqual(OUT);
    expect(await signedIn(laptop)).toEqual(IN);
  });

  it('a session from before families were kept: revoking it revokes every refresh token, failing closed', async () => {
    const phone = await signIn('Phone');
    const laptop = await signIn('Laptop');
    const old = db.tables.session.find((s) => s.userAgent === 'Phone')!;
    old.family = null;
    await sessions.revokeSession('user-1', old.id);
    expect(await signedIn(phone)).toEqual(OUT);
    expect(await auth.refreshToken(laptop.refreshToken).then(() => true, () => false)).toBe(false); // signs in again later
    expect(await sessions.validateAndTouch(laptop.accessToken)).toBe(true); // until its access token ends
  });
});
