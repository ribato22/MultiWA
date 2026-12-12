// MultiWA Gateway - who a call or a chat can be assigned to
// apps/api/src/modules/auth/assignable-user.ts
import { BadRequestException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { AGENT_ROLES } from './roles';

/**
 * The user's id when they are an active owner, admin or member of the profile's organization; 400 otherwise. A viewer
 * reads the calls and the chats but never holds one.
 */
export async function assignableUser(profileId: string, userId: string): Promise<string> {
  const profile = await prisma.profile.findUnique({ where: { id: profileId }, select: { workspace: { select: { organizationId: true } } } });
  const organizationId = profile?.workspace?.organizationId;
  const user = organizationId
    ? await prisma.user.findFirst({ where: { id: userId, organizationId, isActive: true, role: { in: [...AGENT_ROLES] } }, select: { id: true } })
    : null;
  if (!user) throw new BadRequestException('assignedUserId must be an active owner, admin or member of this organization');
  return user.id;
}
