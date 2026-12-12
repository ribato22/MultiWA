// MultiWA Gateway - prints a password reset link, for an owner locked out of a server that sends no email (no SMTP):
//   docker compose exec api node /app/apps/api/dist/cli/password-reset-link.js owner@example.com
// The link opens the reset page on ADMIN_URL and works once, for an hour.
import { prisma } from '@multiwa/database';
import { createResetToken, resetLink } from '../modules/auth/password-reset-token';

export async function passwordResetLink(email: string | undefined, now = new Date()): Promise<string> {
  if (!email) throw new Error('Usage: node dist/cli/password-reset-link.js <email>');
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, isActive: true } });
  if (!user?.isActive) throw new Error(`No active account has the email ${email}`);
  const { token, expiresAt } = await createResetToken(user.id, now);
  return `${resetLink(token)}\nIt works once, until ${expiresAt.toISOString()}.`;
}

if (require.main === module) {
  passwordResetLink(process.argv[2])
    .then(
      (out) => console.log(out),
      (err) => {
        console.error(err.message);
        process.exitCode = 1;
      },
    )
    .finally(() => prisma.$disconnect());
}
