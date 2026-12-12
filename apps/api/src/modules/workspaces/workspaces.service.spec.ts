// GET /workspaces/:id lists the workspace's profiles: as on /profiles, where an announcement's file is kept stays
// inside the server. A new workspace needs a name, and a slug its organization uses answers 409: both answered 500.
import { describe, it, expect, vi } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

vi.mock('@multiwa/database', () => ({ prisma: { workspace: { findUnique: vi.fn(), create: vi.fn() } } }));

import { prisma } from '@multiwa/database';
import { WorkspacesService } from './workspaces.service';
import { CreateWorkspaceDto } from './dto';

describe('WorkspacesService.findById', () => {
  it("answers with its profiles' settings without the announcement storage key", async () => {
    const settings = { callsAnnouncement: { storageKey: 'announcements/o1/p1/a.mp3', mimeType: 'audio/mpeg', durationSec: 4.2 } };
    vi.mocked(prisma.workspace.findUnique).mockResolvedValue({ id: 'w1', profiles: [{ id: 'p1', settings }] } as any);
    const ws = await new WorkspacesService().findById('w1');
    expect(ws.profiles.map((p) => p.settings)).toEqual([{ callsAnnouncement: { mimeType: 'audio/mpeg', durationSec: 4.2 } }]);
  });
});

describe('WorkspacesService.create', () => {
  const create = vi.mocked(prisma.workspace.create) as any;

  it('makes the slug from the name when none is given', async () => {
    create.mockImplementation(({ data }: any) => Promise.resolve(data));
    const ws = await new WorkspacesService().create('o1', { name: 'Sales Team' });
    expect(ws).toMatchObject({ organizationId: 'o1', name: 'Sales Team', slug: expect.stringMatching(/^sales-team-[0-9a-f]{6}$/) });
  });

  it('answers 409 for a slug the organization uses, and passes on other errors', async () => {
    create.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    await expect(new WorkspacesService().create('o1', { name: 'Sales', slug: 'sales' })).rejects.toThrow(ConflictException);
    create.mockRejectedValueOnce(new Error('connection lost'));
    await expect(new WorkspacesService().create('o1', { name: 'Sales', slug: 'sales' })).rejects.toThrow('connection lost');
  });

  it('asks for a name: without one no workspace can be made', async () => {
    const errors = await validate(plainToInstance(CreateWorkspaceDto, { slug: 'sales' }));
    expect(errors.map((e) => e.property)).toEqual(['name']);
    expect(await validate(plainToInstance(CreateWorkspaceDto, { name: 'Sales', slug: 'sales' }))).toEqual([]);
  });
});
