// The API-key scope check (assertApiKeyScope, run by JwtOrApiKeyGuard): deny by default for a key with a scope list,
// full access for an unscoped or wildcard key, nothing for a login. Without HTTP (Reflector-stubbed).

import { describe, it, expect, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { apiKeyLacksScope, assertApiKeyScope } from './api-key-scope.guard';

function ctx(user: any) {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as any;
}

/** The check on a route that names `required` (undefined: names none); true when it lets `user` through. */
function guardWith(required: string[] | undefined) {
  const reflector = { getAllAndOverride: vi.fn().mockReturnValue(required) } as any;
  return { canActivate: (context: any) => (assertApiKeyScope(reflector, context), true) };
}

describe('assertApiKeyScope', () => {
  it('refuses a key with a scope list a route that names no scope: deny by default', () => {
    expect(() => guardWith(undefined).canActivate(ctx({ apiKeyScopes: ['message:read'] }))).toThrow(ForbiddenException);
    expect(() => guardWith([]).canActivate(ctx({ apiKeyScopes: ['message:read'] }))).toThrow(ForbiddenException);
  });

  it('lets a login, an unscoped key and a wildcard key through a route that names no scope', () => {
    for (const user of [{ role: 'owner' }, { apiKeyScopes: [] }, { apiKeyScopes: ['*'] }]) {
      expect(guardWith(undefined).canActivate(ctx(user))).toBe(true);
    }
  });

  it('legacy unscoped key ([]) stays full-access', () => {
    expect(guardWith(['message:send']).canActivate(ctx({ apiKeyScopes: [] }))).toBe(true);
  });

  it('wildcard key (*) is full-access', () => {
    expect(guardWith(['message:send']).canActivate(ctx({ apiKeyScopes: ['*'] }))).toBe(true);
  });

  it('passes when the key carries the required scope', () => {
    expect(guardWith(['message:send']).canActivate(ctx({ apiKeyScopes: ['message:send'] }))).toBe(true);
  });

  it('passes on ANY-of when the key has one of several required scopes', () => {
    expect(guardWith(['message:send', 'message:read']).canActivate(ctx({ apiKeyScopes: ['message:read'] }))).toBe(true);
  });

  it('throws Forbidden when the key lacks the required scope', () => {
    expect(() =>
      guardWith(['message:send']).canActivate(ctx({ apiKeyScopes: ['message:read'] })),
    ).toThrow(ForbiddenException);
  });

  it('JWT principal (no apiKeyScopes) is never blocked by the scope check', () => {
    expect(guardWith(['message:send']).canActivate(ctx({ role: 'owner' }))).toBe(true);
  });
});

// The same rule for a check a route makes itself (a scope only some of its input needs).
describe('apiKeyLacksScope', () => {
  it('only an API key with a scope list that does not name the scope lacks it', () => {
    expect(apiKeyLacksScope({ apiKeyScopes: ['message:read'] }, 'message:send')).toBe(true);
    expect(apiKeyLacksScope({ apiKeyScopes: ['message:read', 'message:send'] }, 'message:send')).toBe(false);
    expect(apiKeyLacksScope({ apiKeyScopes: [] }, 'message:send')).toBe(false); // unscoped: full access
    expect(apiKeyLacksScope({ apiKeyScopes: ['*'] }, 'message:send')).toBe(false);
    expect(apiKeyLacksScope({ role: 'owner' } as any, 'message:send')).toBe(false); // a login
    expect(apiKeyLacksScope(undefined, 'message:send')).toBe(false);
  });
});
