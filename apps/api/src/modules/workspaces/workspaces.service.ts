// apps/api/src/modules/workspaces/workspaces.service.ts
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import * as crypto from 'crypto';
import { publicProfile } from '../profiles/profile-settings';
import { ProfilesService } from '../profiles/profiles.service';

/** An organization's slugs are unique (@@unique([organizationId, slug])): a taken one is a 409, not a 500. */
function slugTaken(e: unknown): never {
  if ((e as { code?: string }).code === 'P2002') throw new ConflictException('A workspace with this slug already exists');
  throw e;
}

@Injectable()
export class WorkspacesService {
  constructor(private readonly profiles: ProfilesService) {}

  async findAll(organizationId: string) {
    return prisma.workspace.findMany({
      where: { organizationId },
      include: { _count: { select: { profiles: true } } },
    });
  }

  async findById(id: string) {
    const ws = await prisma.workspace.findUnique({
      where: { id },
      include: { profiles: true },
    });
    if (!ws) throw new NotFoundException('Workspace not found');
    return { ...ws, profiles: ws.profiles.map(publicProfile) };
  }

  async create(organizationId: string, dto: any) {
    return prisma.workspace
      .create({
        data: {
          organizationId,
          name: dto.name,
          slug: dto.slug || this.generateSlug(dto.name),
          description: dto.description,
        },
      })
      .catch(slugTaken);
  }

  async update(id: string, dto: any) {
    return prisma.workspace
      .update({
        where: { id },
        data: { name: dto.name, slug: dto.slug, description: dto.description },
      })
      .catch(slugTaken);
  }

  async delete(id: string) {
    await this.profiles.removeAllOf({ workspaceId: id });
    await prisma.workspace.delete({ where: { id } });
    return { success: true };
  }

  private generateSlug(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
  }
}
