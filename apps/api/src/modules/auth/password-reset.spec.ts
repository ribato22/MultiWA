// A forgotten password: a link by email that works once, for an hour, and never tells who has an account; the same link
// from the command line for an owner on a server without SMTP. Users live in an in-memory table.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';

const db = vi.hoisted(() => {
  type Row = Record<string, any>;
  const users: Row[] = [];
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([k, v]) =>
      v instanceof Object && 'gt' in v ? row[k] instanceof Date && row[k] > v.gt : (row[k] ?? null) === v,
    );
  const find = async ({ where }: Row) => users.find((u) => matches(u, where)) ?? null;
  const prisma = {
    user: {
      findUnique: find,
      findFirst: find,
      update: async ({ where, data }: Row) => Object.assign(users.find((u) => matches(u, where))!, data),
      updateMany: async ({ where, data }: Row) => {
        const hit = users.filter((u) => matches(u, where));
        hit.forEach((u) => Object.assign(u, data));
        return { count: hit.length };
      },
    },
    $disconnect: async () => undefined,
  };
  return { users, prisma };
});
vi.mock('@multiwa/database', () => ({ prisma: db.prisma }));

import { PasswordResetService } from './password-reset.service';
import { passwordResetLink } from '../../cli/password-reset-link';

const NOW = new Date('2026-12-12T03:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const tokenIn = (s: string) => s.match(/#token=([\w-]+)/)![1];

let email: { enabled: boolean; send: ReturnType<typeof vi.fn> };
let sessions: { revokeAllSessions: ReturnType<typeof vi.fn> };
let service: PasswordResetService;

/** The token in the link the last email carried. */
const mailedToken = () => tokenIn(email.send.mock.lastCall![0].text);

beforeEach(() => {
  db.users.length = 0;
  db.users.push(
    { id: 'u-ada', email: 'ada@example.com', isActive: true, passwordHash: 'old-hash', passwordResetHash: null, passwordResetExpiresAt: null },
    { id: 'u-gone', email: 'gone@example.com', isActive: false, passwordHash: 'old-hash', passwordResetHash: null, passwordResetExpiresAt: null },
  );
  email = { enabled: true, send: vi.fn().mockResolvedValue(true) };
  sessions = { revokeAllSessions: vi.fn().mockResolvedValue(1) };
  service = new PasswordResetService(email as any, sessions as any);
  delete process.env.ADMIN_URL;
});

describe('asking for a link', () => {
  it('answers the same for an address with an account and one without, and only the first gets an email', async () => {
    expect(service.request('ada@example.com', NOW)).toEqual({ email: true });
    expect(service.request('nobody@example.com', NOW)).toEqual({ email: true });
    await vi.waitFor(() => expect(email.send).toHaveBeenCalledTimes(1));
    expect(email.send.mock.calls[0][0].to).toBe('ada@example.com');
  });

  it('says so when this server sends no email, and makes no link', () => {
    email.enabled = false;
    expect(service.request('ada@example.com', NOW)).toEqual({ email: false });
    expect(db.users[0].passwordResetHash).toBeNull();
  });

  it('emails a link to the dashboard that works for an hour; only its hash is stored', async () => {
    process.env.ADMIN_URL = 'https://wa.example.com/';
    expect(await service.emailLink('ada@example.com', NOW)).toBe(true);
    const { text, html } = email.send.mock.calls[0][0];
    const token = mailedToken();
    expect(text).toContain(`https://wa.example.com/auth/reset-password#token=${token}`);
    expect(html).toContain(`href="https://wa.example.com/auth/reset-password#token=${token}"`);
    expect(db.users[0]).toMatchObject({ passwordResetHash: sha256(token), passwordResetExpiresAt: later(60 * 60 * 1000) });
  });

  it('sends nothing to a deactivated account', async () => {
    expect(await service.emailLink('gone@example.com', NOW)).toBe(false);
    expect(email.send).not.toHaveBeenCalled();
  });

  it('sends one email a minute at most; a newer link replaces the older one', async () => {
    await service.emailLink('ada@example.com', NOW);
    const first = mailedToken();
    expect(await service.emailLink('ada@example.com', later(59_000))).toBe(false);
    expect(await service.emailLink('ada@example.com', later(61_000))).toBe(true);
    await expect(service.reset(first, 'a-new-password-1', later(62_000))).rejects.toThrow(/invalid, used or expired/);
  });
});

describe('setting a new password with the link', () => {
  it('changes the password, spends the link, signs every device out and says so by email', async () => {
    await service.emailLink('ada@example.com', NOW);
    const token = mailedToken();
    await expect(service.reset(token, 'a-new-password-1', later(10_000))).resolves.toEqual({ success: true });

    expect(await bcrypt.compare('a-new-password-1', db.users[0].passwordHash)).toBe(true);
    expect(db.users[0]).toMatchObject({ passwordResetHash: null, passwordResetExpiresAt: null });
    expect(sessions.revokeAllSessions).toHaveBeenCalledWith('u-ada');
    expect(email.send).toHaveBeenLastCalledWith(expect.objectContaining({ to: 'ada@example.com', subject: 'Your MultiWA password was changed' }));
    await expect(service.reset(token, 'another-password-2', later(20_000))).rejects.toThrow(/invalid, used or expired/);
  });

  it('refuses an expired link and keeps the password', async () => {
    await service.emailLink('ada@example.com', NOW);
    await expect(service.reset(mailedToken(), 'a-new-password-1', later(60 * 60 * 1000))).rejects.toThrow(/invalid, used or expired/);
    expect(db.users[0].passwordHash).toBe('old-hash');
    expect(sessions.revokeAllSessions).not.toHaveBeenCalled();
  });

  it('lets one of two requests with the same link through', async () => {
    await service.emailLink('ada@example.com', NOW);
    const token = mailedToken();
    const both = await Promise.allSettled([
      service.reset(token, 'first-password-1', later(1000)),
      service.reset(token, 'second-password-2', later(1000)),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(sessions.revokeAllSessions).toHaveBeenCalledTimes(1);
  });

  it('refuses a link once its account is deactivated', async () => {
    await service.emailLink('ada@example.com', NOW);
    db.users[0].isActive = false;
    await expect(service.reset(mailedToken(), 'a-new-password-1', later(1000))).rejects.toThrow(/invalid, used or expired/);
  });

  it('refuses a made-up token', async () => {
    await expect(service.reset('not-a-token', 'a-new-password-1', NOW)).rejects.toThrow(/invalid, used or expired/);
  });
});

describe('the command-line link, for a server without email', () => {
  it('prints a link to the reset page on ADMIN_URL that works once, for an hour', async () => {
    process.env.ADMIN_URL = 'https://wa.example.com';
    const out = await passwordResetLink('ada@example.com', NOW);
    const token = tokenIn(out);
    expect(out).toBe(`https://wa.example.com/auth/reset-password#token=${token}\nIt works once, until 2026-12-12T04:00:00.000Z.`);
    expect(db.users[0].passwordResetHash).toBe(sha256(token));
  });

  it('names the problem: no email given, or no active account with it', async () => {
    await expect(passwordResetLink(undefined)).rejects.toThrow(/^Usage:/);
    await expect(passwordResetLink('nobody@example.com')).rejects.toThrow('No active account has the email nobody@example.com');
    await expect(passwordResetLink('gone@example.com')).rejects.toThrow(/No active account/);
  });
});
