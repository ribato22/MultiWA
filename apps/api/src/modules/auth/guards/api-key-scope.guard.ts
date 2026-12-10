// MultiWA Gateway API - API-key scopes
// apps/api/src/modules/auth/guards/api-key-scope.guard.ts

import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { API_KEY_SCOPE } from '../decorators/require-scope.decorator';

/** An API key with a scope list. A JWT login has none, and an unscoped (`[]`) or wildcard (`*`) key is full-access. */
const scoped = (user?: { apiKeyScopes?: string[] }): boolean => !!user?.apiKeyScopes?.length && !user.apiKeyScopes.includes('*');

/**
 * Whether `user` is an API key whose scope list does not grant `scope`. Exported for the routes that need a scope for
 * only some of their input.
 */
export function apiKeyLacksScope(user: { apiKeyScopes?: string[] } | undefined, scope: string): boolean {
  return scoped(user) && !user!.apiKeyScopes!.includes(scope);
}

/**
 * The scope check of `@RequireScope(...)`, which JwtOrApiKeyGuard runs after sign-in and the role check, so no route an
 * API key reaches goes without it. Deny by default: an API key with a scope list reaches only the routes that name one
 * of its scopes; a route that names none is the dashboard's. A JWT login, and an unscoped or wildcard key, pass: their
 * authorization is the role check's and TenantGuard's.
 */
export function assertApiKeyScope(reflector: Reflector, context: ExecutionContext): void {
  const user = context.switchToHttp().getRequest().user;
  if (!scoped(user)) return;
  const required = reflector.getAllAndOverride<string[] | undefined>(API_KEY_SCOPE, [context.getHandler(), context.getClass()]) ?? [];
  if (required.length === 0) {
    throw new ForbiddenException('An API key with a scope list cannot call this route: use a key with full access, or sign in');
  }
  // ANY of the listed scopes will do.
  if (required.every((s) => apiKeyLacksScope(user, s))) {
    throw new ForbiddenException(`API key missing required scope(s): ${required.join(', ')}`);
  }
}
