// The workspace routes list and create in the signed-in user's organization, never one the request names. Each id route
// is tenant-checked by TenantGuard (workspaces-delete.spec.ts holds the delete's roles and check).
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { WorkspacesController } from './workspaces.controller';
import type { WorkspacesService } from './workspaces.service';

const req = { user: { id: 'u1', organizationId: 'org-1' } };

function setup() {
  const service = {
    findAll: vi.fn().mockResolvedValue('list'),
    create: vi.fn().mockResolvedValue('created'),
    findById: vi.fn().mockResolvedValue('one'),
    update: vi.fn().mockResolvedValue('updated'),
    delete: vi.fn().mockResolvedValue('deleted'),
  };
  return { service, controller: new WorkspacesController(service as unknown as WorkspacesService) };
}

describe('WorkspacesController', () => {
  it("lists and creates in the caller's organization", async () => {
    const { service, controller } = setup();
    expect(await controller.findAll(req)).toBe('list');
    expect(service.findAll).toHaveBeenCalledWith('org-1');
    expect(await controller.create(req, { name: 'Sales' })).toBe('created');
    expect(service.create).toHaveBeenCalledWith('org-1', { name: 'Sales' });
  });

  it('reads, changes and deletes the workspace of the id', async () => {
    const { service, controller } = setup();
    expect(await controller.findOne('w1')).toBe('one');
    expect(service.findById).toHaveBeenCalledWith('w1');
    expect(await controller.update('w1', { slug: 'sales' })).toBe('updated');
    expect(service.update).toHaveBeenCalledWith('w1', { slug: 'sales' });
    expect(await controller.delete('w1')).toBe('deleted');
    expect(service.delete).toHaveBeenCalledWith('w1');
  });
});
