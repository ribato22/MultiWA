// apps/api/src/modules/organizations/organizations.service.ts
import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { nextLocalMidnight } from '@multiwa/engine-runtime';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { withoutLookupSecret } from '../customers/customer-settings';
import { EventsGateway } from '../events/events.gateway';
import { createResetToken } from '../auth/password-reset-token';
import { ASSIGNABLE_ROLES } from '../auth/roles';

const EMAIL_TAKEN = 'A user with this email already exists';

/** Who asks for a team change: their id and role, from the request. */
type Requester = { id: string; role: string };

@Injectable()
export class OrganizationsService {
  constructor(private readonly gateway: EventsGateway) {}

  private assertAssignableRole(role: string | undefined) {
    if (role !== undefined && !ASSIGNABLE_ROLES.includes(role)) {
      throw new BadRequestException(
        `Invalid role "${role}". Allowed: ${ASSIGNABLE_ROLES.join(', ')}`,
      );
    }
  }

  async findById(id: string) {
    const org = await prisma.organization.findUnique({
      where: { id },
      include: { workspaces: true },
    });
    if (!org) throw new NotFoundException('Organization not found');
    return withoutLookupSecret(org);
  }

  // settings.customers holds the customer lookup's settings, written by PUT /customers/config, which checks the URL and
  // encrypts the secret. An update here keeps them, whatever settings it is sent. The row is locked before they are
  // read, so a save of them made meanwhile is not written back over.
  async update(id: string, dto: any) {
    const { name, settings, timezone } = dto;
    const org =
      !settings || typeof settings !== 'object'
        ? await prisma.organization.update({ where: { id }, data: { name, settings, timezone } })
        : await prisma.$transaction(async (tx) => {
            const { customers: _sent, ...rest } = settings;
            await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${id} FOR UPDATE`;
            const current = await tx.organization.findUnique({ where: { id }, select: { settings: true } });
            const kept = (current?.settings as Record<string, unknown> | null)?.customers;
            return tx.organization.update({
              where: { id },
              data: { name, timezone, settings: kept === undefined ? rest : { ...rest, customers: kept } },
            });
          });
    if (timezone !== undefined) {
      // The profiles' next daily reset, at the midnight of the zone they were last reset in, moves to the new zone's. A
      // profile already due is reset from the new zone by the reset cron or its next send.
      const now = new Date();
      await prisma.profile.updateMany({
        where: { workspace: { organizationId: id }, dailyResetAt: { gt: now } },
        data: { dailyResetAt: nextLocalMidnight(now, timezone) },
      });
    }
    return withoutLookupSecret(org);
  }

  // ── Member Management ──

  async listMembers(organizationId: string) {
    return prisma.user.findMany({
      where: { organizationId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async addMember(organizationId: string, requester: Requester, dto: { email: string; name: string; role?: string }) {
    this.assertAssignableRole(dto.role);
    if (dto.role === 'admin' && requester.role !== 'owner') {
      throw new ForbiddenException('Only the owner can add an admin');
    }

    // Check if email already used
    const existing = await prisma.user.findUnique({ where: { email: dto.email } });
    if (existing) {
      throw new BadRequestException(EMAIL_TAKEN);
    }

    // Create member with a temporary password. Must be cryptographically random:
    // Math.random() is a predictable PRNG, so a temp LOGIN password minted with it
    // is guessable -> account takeover before first login.
    const tempPassword = crypto.randomBytes(12).toString('base64url');
    const passwordHash = await bcrypt.hash(tempPassword, 10);

    const user = await prisma.user
      .create({
        data: {
          organizationId,
          email: dto.email,
          name: dto.name,
          role: dto.role || 'member',
          passwordHash,
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isActive: true,
          createdAt: true,
        },
      })
      .catch((e: unknown) => {
        // Taken since the check, by another add or a sign-up: the same answer, not a 500.
        throw (e as { code?: string }).code === 'P2002' ? new BadRequestException(EMAIL_TAKEN) : e;
      });

    return { ...user, temporaryPassword: tempPassword };
  }

  async updateMemberRole(organizationId: string, requester: Requester, memberId: string, role: string) {
    this.assertAssignableRole(role);
    if (requester.id === memberId) {
      throw new BadRequestException('You cannot change your own role');
    }

    const member = await prisma.user.findFirst({
      where: { id: memberId, organizationId },
    });
    if (!member) throw new NotFoundException('Member not found');
    if (member.role === 'owner') {
      throw new ForbiddenException('Cannot change the role of the organization owner');
    }
    if ((member.role === 'admin' || role === 'admin') && requester.role !== 'owner') {
      throw new ForbiddenException('Only the owner can make someone admin or change an admin');
    }

    return prisma.user.update({
      where: { id: memberId },
      data: { role },
      select: { id: true, name: true, email: true, role: true, isActive: true },
    });
  }

  async removeMember(organizationId: string, requester: Requester, memberId: string) {
    if (requester.id === memberId) {
      throw new BadRequestException('You cannot remove yourself');
    }
    const member = await prisma.user.findFirst({
      where: { id: memberId, organizationId },
    });
    if (!member) throw new NotFoundException('Member not found');
    if (member.role === 'owner') {
      throw new ForbiddenException('Cannot remove the organization owner');
    }
    if (member.role === 'admin' && requester.role !== 'owner') {
      throw new ForbiddenException('Only the owner can remove an admin');
    }

    await prisma.user.delete({ where: { id: memberId } });
    // After the delete: a socket closed before it could reconnect as the member.
    this.gateway.disconnectUser(memberId);
    return { success: true };
  }

  /**
   * A password reset link's token, for the owner or an admin to send a member who gets no email from this server. The
   * team rules hold: never the owner's (they reset theirs by email or on the server), an admin's by the owner only, and
   * never your own (you change it in your account).
   */
  async passwordResetLink(organizationId: string, requester: Requester, memberId: string) {
    if (requester.id === memberId) {
      throw new BadRequestException('Change your own password in your account settings');
    }
    const member = await prisma.user.findFirst({ where: { id: memberId, organizationId } });
    if (!member) throw new NotFoundException('Member not found');
    if (member.role === 'owner') {
      throw new ForbiddenException('The organization owner resets their password by email or on the server');
    }
    if (member.role === 'admin' && requester.role !== 'owner') {
      throw new ForbiddenException("Only the owner resets an admin's password");
    }
    if (!member.isActive) throw new BadRequestException('This member is deactivated');
    return createResetToken(member.id);
  }
}
