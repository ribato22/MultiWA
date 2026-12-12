// MultiWA Gateway - password reset by email: a link that works once, for an hour
// apps/api/src/modules/auth/password-reset.service.ts
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { EmailService } from '@multiwa/engine-runtime';
import * as bcrypt from 'bcrypt';
import { SessionsService } from './sessions.service';
import { RESET_LINK_TTL_MS, createResetToken, hashResetToken, resetLink } from './password-reset-token';

/** One email a minute per account, however often someone asks. */
const EMAIL_EVERY_MS = 60 * 1000;
const INVALID_LINK = 'This reset link is invalid, used or expired';
const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly email: EmailService,
    private readonly sessions: SessionsService,
  ) {}

  /**
   * Starts emailing a reset link to the address and answers before it goes: the answer, and the time it takes, are the
   * same whether or not the address has an account. `email: false` when this server sends no email (no SMTP): an owner
   * or admin then makes the link in the dashboard.
   */
  request(address: string, now = new Date()): { email: boolean } {
    if (!this.email.enabled) return { email: false };
    this.emailLink(address, now).catch((err) =>
      this.logger.warn(`Password reset email failed: ${String(err?.message ?? err).replace(/[\r\n]/g, '')}`),
    );
    return { email: true };
  }

  /** Emails a new link when the address is an active user's and their last link was made over a minute ago. */
  async emailLink(address: string, now = new Date()): Promise<boolean> {
    const user = await prisma.user.findUnique({
      where: { email: address },
      select: { id: true, isActive: true, passwordResetExpiresAt: true },
    });
    if (!user?.isActive) return false;
    const madeAt = user.passwordResetExpiresAt ? user.passwordResetExpiresAt.getTime() - RESET_LINK_TTL_MS : 0;
    if (now.getTime() - madeAt < EMAIL_EVERY_MS) return false;

    const { token } = await createResetToken(user.id, now);
    const url = resetLink(token);
    return this.email.send({
      to: address,
      subject: 'Reset your MultiWA password',
      text: `Someone asked to reset the password of your MultiWA account. To choose a new one, open this link within an hour: ${url}\n\nThe link works once. If you did not ask, ignore this email: your password stays as it is.`,
      html: `<p>Someone asked to reset the password of your MultiWA account.</p><p><a href="${attr(url)}">Choose a new password</a> within an hour. The link works once.</p><p>If you did not ask, ignore this email: your password stays as it is.</p>`,
    });
  }

  /** Sets the password the link's user chose. The link is spent, and every device of theirs is signed out. */
  async reset(token: string, password: string, now = new Date()): Promise<{ success: true }> {
    const hash = hashResetToken(token);
    const user = await prisma.user.findFirst({
      where: { passwordResetHash: hash, passwordResetExpiresAt: { gt: now }, isActive: true },
      select: { id: true, email: true },
    });
    if (!user) throw new BadRequestException(INVALID_LINK);
    // The token in the filter spends it: of two requests with one link, only the first changes the password.
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, passwordResetHash: hash },
      data: { passwordHash: await bcrypt.hash(password, 12), passwordResetHash: null, passwordResetExpiresAt: null },
    });
    if (count === 0) throw new BadRequestException(INVALID_LINK);

    await this.sessions.revokeAllSessions(user.id);
    void this.email.send({
      to: user.email,
      subject: 'Your MultiWA password was changed',
      text: "The password of your MultiWA account was changed, and every device signed in to it was signed out. If you did not change it, tell your organization's owner or an admin now.",
    });
    return { success: true };
  }
}
