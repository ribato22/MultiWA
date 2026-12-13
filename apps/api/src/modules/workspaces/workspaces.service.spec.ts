// GET /workspaces/:id lists the workspace's profiles: as on /profiles, where an announcement's file is kept stays
// inside the server. A new workspace needs a name, and a slug its organization uses answers 409: both answered 500.
// A change saves the slug it is given (it was dropped), and an empty name or slug is a 400 (an empty name was saved).
import { describe, it, expect, vi } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

vi.mock('@multiwa/database', () => ({
  prisma: { workspace: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() } },
}));

import { prisma } from '@multiwa/database';
import { WorkspacesService } from './workspaces.service';
import { CreateWorkspaceDto, UpdateWorkspaceDto } from './dto';

const profiles = { removeAllOf: vi.fn() };

describe('WorkspacesService.findAll', () => {
  it("lists the organization's workspaces with their profile counts", async () => {
    vi.mocked(prisma.workspace.findMany).mockResolvedValue([] as any);
    await new WorkspacesService(profiles as any).findAll('o1');
    expect(vi.mocked(prisma.workspace.findMany).mock.calls[0][0]).toEqual({ where: { organizationId: 'o1' }, include: { _count: { select: { profiles: true } } } });
  });
});

describe('WorkspacesService.findById', () => {
  it('404 for a workspace that is not there', async () => {
    vi.mocked(prisma.workspace.findUnique).mockResolvedValue(null);
    await expect(new WorkspacesService(profiles as any).findById('w9')).rejects.toThrow('Workspace not found');
  });

  it("answers with its profiles' settings without the announcement storage key", async () => {
    const settings = { callsAnnouncement: { storageKey: 'announcements/o1/p1/a.mp3', mimeType: 'audio/mpeg', durationSec: 4.2 } };
    vi.mocked(prisma.workspace.findUnique).mockResolvedValue({ id: 'w1', profiles: [{ id: 'p1', settings }] } as any);
    const ws = await new WorkspacesService(profiles as any).findById('w1');
    expect(ws.profiles.map((p) => p.settings)).toEqual([{ callsAnnouncement: { mimeType: 'audio/mpeg', durationSec: 4.2 } }]);
  });
});

describe('WorkspacesService.create', () => {
  const create = vi.mocked(prisma.workspace.create) as any;

  it('makes the slug from the name when none is given', async () => {
    create.mockImplementation(({ data }: any) => Promise.resolve(data));
    const ws = await new WorkspacesService(profiles as any).create('o1', { name: 'Sales Team' });
    expect(ws).toMatchObject({ organizationId: 'o1', name: 'Sales Team', slug: expect.stringMatching(/^sales-team-[0-9a-f]{6}$/) });
  });

  it('answers 409 for a slug the organization uses, and passes on other errors', async () => {
    create.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    await expect(new WorkspacesService(profiles as any).create('o1', { name: 'Sales', slug: 'sales' })).rejects.toThrow(ConflictException);
    create.mockRejectedValueOnce(new Error('connection lost'));
    await expect(new WorkspacesService(profiles as any).create('o1', { name: 'Sales', slug: 'sales' })).rejects.toThrow('connection lost');
  });

  it('asks for a name: without one no workspace can be made', async () => {
    const errors = await validate(plainToInstance(CreateWorkspaceDto, { slug: 'sales' }));
    expect(errors.map((e) => e.property)).toEqual(['name']);
    expect(await validate(plainToInstance(CreateWorkspaceDto, { name: 'Sales', slug: 'sales' }))).toEqual([]);
  });
});

describe('WorkspacesService.update and delete', () => {
  const update = vi.mocked(prisma.workspace.update) as any;

  it('saves the name, the slug and the description it is given', async () => {
    update.mockResolvedValue({ id: 'w1' });
    await new WorkspacesService(profiles as any).update('w1', { name: 'Sales', slug: 'sales', description: 'Leads' });
    expect(update.mock.calls[0][0]).toEqual({ where: { id: 'w1' }, data: { name: 'Sales', slug: 'sales', description: 'Leads' } });
  });

  it('answers 409 for a slug the organization uses, and passes on other errors', async () => {
    update.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    await expect(new WorkspacesService(profiles as any).update('w1', { slug: 'sales' })).rejects.toThrow(ConflictException);
    update.mockRejectedValueOnce(new Error('connection lost'));
    await expect(new WorkspacesService(profiles as any).update('w1', { slug: 'sales' })).rejects.toThrow('connection lost');
  });

  it('refuses an empty name or slug, and takes a change of any one field', async () => {
    const errors = await validate(plainToInstance(UpdateWorkspaceDto, { name: '', slug: '' }));
    expect(errors.map((e) => e.property)).toEqual(['name', 'slug']);
    expect(await validate(plainToInstance(UpdateWorkspaceDto, { description: '' }))).toEqual([]);
  });

  it("deletes the workspace's profiles as one profile is deleted (their sessions stop, their files go), then the workspace", async () => {
    vi.mocked(prisma.workspace.delete).mockResolvedValue({} as any);
    expect(await new WorkspacesService(profiles as any).delete('w1')).toEqual({ success: true });
    expect(profiles.removeAllOf).toHaveBeenCalledWith({ workspaceId: 'w1' });
    expect(vi.mocked(prisma.workspace.delete)).toHaveBeenCalledWith({ where: { id: 'w1' } });
    expect(profiles.removeAllOf.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(prisma.workspace.delete).mock.invocationCallOrder[0]);
  });

  it('keeps the workspace when one of its profiles could not be deleted', async () => {
    vi.mocked(prisma.workspace.delete).mockClear();
    profiles.removeAllOf.mockRejectedValueOnce(new Error('recordings unreachable'));
    await expect(new WorkspacesService(profiles as any).delete('w1')).rejects.toThrow('recordings unreachable');
    expect(prisma.workspace.delete).not.toHaveBeenCalled();
  });
});
