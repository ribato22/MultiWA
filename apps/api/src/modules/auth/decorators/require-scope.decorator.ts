// MultiWA Gateway API - API-key Scope Decorator
// apps/api/src/modules/auth/decorators/require-scope.decorator.ts

import { SetMetadata } from '@nestjs/common';

export const API_KEY_SCOPE = 'multiwa_api_key_scope';

/** Every scope an API key may carry, besides `*`: the ones the dashboard offers and the controllers name. */
export const API_KEY_SCOPES = [
  'messages:read', 'messages:write', 'contacts:read', 'contacts:write', 'profiles:read', 'profiles:write',
  'webhooks:read', 'webhooks:write', 'broadcast:write', 'recordings:read', 'recordings:delete',
  'customers:read', 'customers:write',
] as const;

/**
 * Declare the API-key scope(s) a route requires. Enforced by JwtOrApiKeyGuard (assertApiKeyScope),
 * which reads `req.user.apiKeyScopes` (present only for API-key auth). A route with none is refused
 * to every API key with a scope list.
 *
 * Semantics: the guard passes when the key carries ANY of the listed scopes.
 * Backward-compat escape hatches: a key with NO scopes (`[]`) or a wildcard `*`
 * is full-access, and JWT-authenticated requests are unaffected (no apiKeyScopes).
 *
 * The scopes are the values the dashboard issues to API keys (`apps/admin/src/app/dashboard/api-keys/page.tsx`).
 *
 * @example
 * @RequireScope('messages:write')
 */
export const RequireScope = (...scopes: string[]) => SetMetadata(API_KEY_SCOPE, scopes);
