// The global rate limit counts a call against its user or API key, and only a call that carries neither against its
// address: behind one proxy or NAT, every client shared one limit. A made-up token or key counts against the address,
// so it cannot get round the limit. test/access-boundaries.e2e-spec.ts runs the same through the app.
import { describe, it, expect, vi } from 'vitest';
import * as crypto from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { Reflector } from '@nestjs/core';

vi.mock('@multiwa/database', () => ({
  prisma: { apiKey: { findUnique: vi.fn(), update: vi.fn() } },
}));

import { prisma } from '@multiwa/database';
import { ApiKeyStrategy } from '../strategies/api-key.strategy';
import { AppThrottlerGuard } from './throttler.guard';

const jwt = new JwtService({ secret: 'test-jwt-secret' });
const guard = new AppThrottlerGuard({ throttlers: [{ ttl: 60_000, limit: 120 }] }, {} as never, new Reflector());
Object.assign(guard, { jwt });
const tracker = (headers: Record<string, string> = {}, ip = '198.51.100.7') =>
  (guard as unknown as { getTracker(req: object): Promise<string> }).getTracker({ ip, headers });

describe('AppThrottlerGuard', () => {
  it('counts a call with no credential against its address', async () => {
    expect(await tracker()).toBe('198.51.100.7');
  });

  it("counts a signed-in call against its user, whatever the address", async () => {
    const token = jwt.sign({ sub: 'user-1' });
    expect(await tracker({ authorization: `Bearer ${token}` })).toBe('user:user-1');
    expect(await tracker({ authorization: `Bearer ${token}` }, '203.0.113.9')).toBe('user:user-1');
  });

  it('counts a token signed with another secret, or expired, against the address', async () => {
    const forged = new JwtService({ secret: 'not-ours' }).sign({ sub: 'user-1' });
    const expired = jwt.sign({ sub: 'user-1' }, { expiresIn: -10 });
    expect(await tracker({ authorization: `Bearer ${forged}` })).toBe('198.51.100.7');
    expect(await tracker({ authorization: `Bearer ${expired}` })).toBe('198.51.100.7');
    expect(await tracker({ authorization: 'Bearer made-up' })).toBe('198.51.100.7');
  });

  it('counts an API key against the key once the API accepted it, and a key it never accepted against the address', async () => {
    const raw = 'mwa_throttle_key';
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    expect(await tracker({ 'x-api-key': raw })).toBe('198.51.100.7');

    vi.mocked(prisma.apiKey.findUnique).mockResolvedValue({
      id: 'k1', keyHash: hash, permissions: [], expiresAt: null, lastUsedAt: new Date(),
      user: { id: 'u1', email: 'user@example.com', name: 'User', role: 'admin', organizationId: 'o1', organization: { id: 'o1' }, isActive: true },
    } as never);
    await new ApiKeyStrategy().validate({ headers: { 'x-api-key': raw } });
    expect(await tracker({ 'x-api-key': raw })).toBe(`key:${hash}`);
    expect(await tracker({ 'x-api-key': 'mwa_made_up' })).toBe('198.51.100.7');

    // Deleted since: the next refusal forgets it.
    vi.mocked(prisma.apiKey.findUnique).mockResolvedValue(null);
    await expect(new ApiKeyStrategy().validate({ headers: { 'x-api-key': raw } })).rejects.toThrow('Invalid API key');
    expect(await tracker({ 'x-api-key': raw })).toBe('198.51.100.7');
  });
});
