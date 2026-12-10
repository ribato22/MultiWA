// The auth guards sign the caller in, then check who may call the route (assertRole).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { JwtAuthGuard, JwtOrApiKeyGuard } from './jwt-auth.guard';
import { RequireScope } from '../decorators/require-scope.decorator';

// One request for the whole call, with no user until sign-in sets one: the role check sees only the user Passport set.
const post = () => {
  const request = { method: 'POST' };
  return {
    getHandler: () => function route() {},
    getClass: () => class Routes {},
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
};

describe.each([['JwtAuthGuard', JwtAuthGuard], ['JwtOrApiKeyGuard', JwtOrApiKeyGuard]] as const)('%s', (_name, Guard) => {
  // The sign-in itself is Passport's: stubbed here to set the user on the request as Passport does, so the test is
  // about what follows it.
  const signedInAs = (role: string) =>
    vi.spyOn(Object.getPrototypeOf(Guard.prototype), 'canActivate').mockImplementation(async (ctx: ExecutionContext) => {
      ctx.switchToHttp().getRequest().user = { role };
      return true;
    });
  afterEach(() => vi.restoreAllMocks());

  it('refuses a viewer on a route that changes something, after signing them in', async () => {
    const signIn = signedInAs('viewer');
    const context = post();
    await expect(new Guard(new Reflector()).canActivate(context)).rejects.toThrow(ForbiddenException);
    expect(signIn).toHaveBeenCalledWith(context);
  });

  it('lets a member through the same route', async () => {
    signedInAs('member');
    await expect(new Guard(new Reflector()).canActivate(post())).resolves.toBe(true);
  });
});

// The API-key scopes are the same guard's: deny by default for a key with a scope list.
describe('JwtOrApiKeyGuard and API-key scopes', () => {
  class Routes {
    @RequireScope('messages:write')
    send() {}

    dashboardOnly() {}
  }
  const call = (name: 'send' | 'dashboardOnly', apiKeyScopes?: string[]) => {
    vi.spyOn(Object.getPrototypeOf(JwtOrApiKeyGuard.prototype), 'canActivate').mockImplementation(async (ctx: ExecutionContext) => {
      ctx.switchToHttp().getRequest().user = { role: 'admin', apiKeyScopes };
      return true;
    });
    const request = { method: 'GET' };
    const context = { getHandler: () => Routes.prototype[name], getClass: () => Routes, switchToHttp: () => ({ getRequest: () => request }) };
    return new JwtOrApiKeyGuard(new Reflector()).canActivate(context as unknown as ExecutionContext);
  };
  afterEach(() => vi.restoreAllMocks());

  it('refuses a key with a scope list a route that names no scope, or not its scope; lets it through one that does', async () => {
    await expect(call('dashboardOnly', ['messages:write'])).rejects.toThrow(ForbiddenException);
    await expect(call('send', ['contacts:read'])).rejects.toThrow(ForbiddenException);
    await expect(call('send', ['messages:write'])).resolves.toBe(true);
  });

  it('lets a login, a key with no scope list and a wildcard key through both', async () => {
    for (const scopes of [undefined, [], ['*']]) {
      await expect(call('dashboardOnly', scopes)).resolves.toBe(true);
      await expect(call('send', scopes)).resolves.toBe(true);
    }
  });
});
