// MultiWA Gateway API - API Key Strategy
// apps/api/src/modules/auth/strategies/api-key.strategy.ts

import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-custom';
import { prisma } from '@multiwa/database';
import * as crypto from 'crypto';
import { withoutLookupSecret } from '../../customers/customer-settings';

/** Persist lastUsedAt at most once per window (mirrors sessions TOUCH_THROTTLE_MS). */
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

/**
 * The keys this API accepted lately, by hash, the latest last. The rate limit runs before this strategy, so it counts
 * a call against its key only when the key is in here (throttler.guard.ts); a key it has not seen, made up or not,
 * counts against the caller's address, so sending made-up keys cannot get round the limit.
 * ponytail: per process, like the rate limit's own counters.
 */
const ACCEPTED_KEYS_MAX = 10_000;
const acceptedKeys = new Set<string>();

function hashKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex');
}

/** The hash of an `X-Api-Key` header's key when this API accepted that key lately, otherwise undefined. */
export function acceptedApiKeyHash(header: unknown): string | undefined {
  if (typeof header !== 'string' || !header) return undefined;
  const hash = hashKey(header);
  return acceptedKeys.has(hash) ? hash : undefined;
}

@Injectable()
export class ApiKeyStrategy extends PassportStrategy(Strategy, 'api-key') {
  constructor() {
    super();
  }

  async validate(req: any) {
    const apiKey = req.headers['x-api-key'];
    
    if (!apiKey) {
      throw new UnauthorizedException('API key required');
    }

    // Hash the API key to find it
    const keyHash = hashKey(apiKey);

    const key = await prisma.apiKey.findUnique({
      where: { keyHash },
      include: {
        user: {
          include: { organization: true },
        },
      },
    });
    acceptedKeys.delete(keyHash); // added back below, once the key passes every check

    if (!key) {
      throw new UnauthorizedException('Invalid API key');
    }

    // Check expiration
    if (key.expiresAt && new Date() > key.expiresAt) {
      throw new UnauthorizedException('API key expired');
    }

    // A deactivated user's keys stop working, as their JWT sessions do (jwt.strategy.ts).
    if (!key.user || !key.user.isActive) {
      throw new UnauthorizedException('Invalid API key');
    }

    // Update last used (throttled — avoid a DB write per request)
    const now = new Date();
    if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS) {
      await prisma.apiKey.update({
        where: { id: key.id },
        data: { lastUsedAt: now },
      });
    }

    acceptedKeys.add(keyHash);
    if (acceptedKeys.size > ACCEPTED_KEYS_MAX) acceptedKeys.delete(acceptedKeys.values().next().value as string);

    return {
      id: key.user.id,
      email: key.user.email,
      name: key.user.name,
      role: key.user.role,
      organizationId: key.user.organizationId,
      organization: withoutLookupSecret(key.user.organization),
      apiKeyId: key.id,
      apiKeyScopes: key.permissions, // string[]; [] or ['*'] == full access (enforced by JwtOrApiKeyGuard)
    };
  }
}
