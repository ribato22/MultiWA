// MultiWA Gateway - a password reset link's token: one link per user at a time, for an hour, spent on use
// apps/api/src/modules/auth/password-reset-token.ts
// No Nest here: the command-line tool in src/cli makes a link with it too.
import { prisma } from '@multiwa/database';
import * as crypto from 'crypto';

export const RESET_LINK_TTL_MS = 60 * 60 * 1000;

/** Only the token's SHA-256 is stored: the database alone never opens a link. */
export const hashResetToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/** A new link's token for the user, and when it stops working. The user's previous link stops working now. */
export async function createResetToken(userId: string, now = new Date()): Promise<{ token: string; expiresAt: Date }> {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + RESET_LINK_TTL_MS);
  await prisma.user.update({
    where: { id: userId },
    data: { passwordResetHash: hashResetToken(token), passwordResetExpiresAt: expiresAt },
  });
  return { token, expiresAt };
}

/** The dashboard page a link opens, on ADMIN_URL. The token is in the fragment, which the browser sends to no server. */
export const resetLink = (token: string, dashboardUrl = process.env.ADMIN_URL || 'http://localhost:3001') =>
  `${dashboardUrl.replace(/\/+$/, '')}/auth/reset-password#token=${token}`;
