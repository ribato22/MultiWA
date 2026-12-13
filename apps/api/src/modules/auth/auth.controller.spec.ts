// AuthController: each route hands its request to the service that owns it, and reads the access token as the guard does.
import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { AuthController } from './auth.controller';

describe('AuthController', () => {
  const service = (owner: string) =>
    new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
      get: (calls, name: string) => (calls[name] ??= vi.fn().mockResolvedValue({ from: `${owner}.${name}` })),
    });
  const [auth, twoFactor, sessions, passwordReset] = ['auth', 'twoFactor', 'sessions', 'passwordReset'].map(service);
  const controller = new AuthController(auth as never, twoFactor as never, sessions as never, passwordReset as never);
  const req = (authorization?: string) => ({
    user: { id: 'u1' },
    ip: '203.0.113.7',
    headers: { 'user-agent': 'Firefox', ...(authorization ? { authorization } : {}) },
  });
  beforeEach(() => vi.clearAllMocks());

  it('hands each route on to its service', async () => {
    const signUp = { email: 'ada@example.com', password: 'password1234!', name: 'Ada', organizationName: 'Ada Org' };
    expect(await controller.register(signUp)).toEqual({ from: 'auth.register' });
    auth.registrationOpen.mockResolvedValueOnce(true);
    expect(await controller.registration()).toEqual({ open: true });
    await controller.forgotPassword({ email: 'ada@example.com' });
    await controller.resetPassword({ token: 'reset-token', password: 'a new password' });
    await controller.refresh({ refreshToken: 'rt' });
    await controller.me(req());
    await controller.getPreferences(req());
    await controller.updatePreferences(req(), { pushNotifications: false });
    await controller.deleteAccount(req(), { password: 'pw' });
    await controller.setup2FA(req());
    await controller.enable2FA(req(), { token: '123456' });
    expect(await controller.getSessions(req())).toEqual({ from: 'sessions.getActiveSessions' });
    expect(await controller.revokeSession(req(), 's1')).toEqual({ success: true });

    expect(auth.register).toHaveBeenCalledWith(signUp);
    expect(passwordReset.request).toHaveBeenCalledWith('ada@example.com');
    expect(passwordReset.reset).toHaveBeenCalledWith('reset-token', 'a new password');
    expect(auth.refreshToken).toHaveBeenCalledWith('rt');
    expect(auth.getProfile).toHaveBeenCalledWith('u1');
    expect(auth.getPreferences).toHaveBeenCalledWith('u1');
    expect(auth.updatePreferences).toHaveBeenCalledWith('u1', { pushNotifications: false });
    expect(auth.deleteAccount).toHaveBeenCalledWith('u1', 'pw');
    expect(twoFactor.setupTwoFactor).toHaveBeenCalledWith('u1');
    expect(twoFactor.enableTwoFactor).toHaveBeenCalledWith('u1', '123456');
    expect(sessions.getActiveSessions).toHaveBeenCalledWith('u1');
    expect(sessions.revokeSession).toHaveBeenCalledWith('u1', 's1');
  });

  it("signing in passes the client's address and browser, from the socket when the request has no ip", async () => {
    const credentials = { email: 'ada@example.com', password: 'password1234!' };
    await controller.login(credentials, req());
    await controller.verify2FA({ twoFactorToken: '2fa-token', token: '123456' }, req());
    await controller.login(credentials, { socket: { remoteAddress: '198.51.100.9' } });
    expect(auth.login).toHaveBeenNthCalledWith(1, credentials, '203.0.113.7', 'Firefox');
    expect(auth.loginWith2FA).toHaveBeenCalledWith('2fa-token', '123456', '203.0.113.7', 'Firefox');
    expect(auth.login).toHaveBeenNthCalledWith(2, credentials, '198.51.100.9', undefined);
  });

  // The guard (passport-jwt) takes the scheme in any case, with any spaces after it. These routes stripped only "Bearer ":
  // a "bearer" logout answered success and signed nothing out, and the other two signed this session out too.
  it.each(['Bearer at', 'bearer at', 'BEARER   at', 'Bearer\tat'])('reads the access token from %j as the guard does', async (header) => {
    expect(await controller.logout(req(header))).toEqual({ success: true });
    await controller.changePassword(req(header), { currentPassword: 'old', newPassword: 'a new password' });
    sessions.revokeAllSessions.mockResolvedValueOnce(3);
    expect(await controller.revokeAllSessions(req(header))).toEqual({ success: true, revokedCount: 3 });
    expect(auth.logout).toHaveBeenCalledWith('at');
    expect(auth.changePassword).toHaveBeenCalledWith('u1', 'old', 'a new password', 'at');
    expect(sessions.revokeAllSessions).toHaveBeenCalledWith('u1', 'at');
  });

  it('without a bearer token, logout signs nothing out and the others keep no session', async () => {
    expect(await controller.logout(req())).toEqual({ success: true });
    await controller.changePassword(req('Basic dXNlcjpwdw=='), { currentPassword: 'old', newPassword: 'a new password' });
    await controller.revokeAllSessions(req());
    expect(auth.logout).not.toHaveBeenCalled();
    expect(auth.changePassword).toHaveBeenCalledWith('u1', 'old', 'a new password', undefined);
    expect(sessions.revokeAllSessions).toHaveBeenCalledWith('u1', undefined);
  });
});
