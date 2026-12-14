import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerGuard } from '@nestjs/throttler';
import { extractToken } from '../bearer-token';
import { acceptedApiKeyHash } from '../strategies/api-key.strategy';

/**
 * The global rate limit, counted per caller: a signed-in user's calls against the user, an API key's against the key,
 * and only a call that carries neither (signing up, signing in, a password reset) against its address. Counted by
 * address, every client behind one proxy or NAT shared a single limit, and one busy client used it up for all.
 *
 * It runs before a route's sign-in guard, so it checks the credential itself, without the database: an access token by
 * its signature, an API key by whether the API accepted it lately. Anything else counts against the address, so a
 * made-up token or key cannot get round the limit.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  @Inject(JwtService) private readonly jwt!: JwtService;

  protected override async getTracker(req: Record<string, any>): Promise<string> {
    const token = extractToken(req as never);
    if (token) {
      try {
        const { sub } = this.jwt.verify<{ sub?: string }>(token);
        if (sub) return `user:${sub}`;
      } catch {
        // Expired, or not one of ours: counted against the address.
      }
    }
    const key = acceptedApiKeyHash(req.headers?.['x-api-key']);
    if (key) return `key:${key}`;
    return super.getTracker(req);
  }
}
