// The template routes hand the request to the service as it came. Each is tenant-checked by TenantGuard on the profile
// or the template; who may call them is held by role-route-coverage.spec.ts.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { TemplatesController } from './templates.controller';
import type { TemplatesService } from './templates.service';

function setup() {
  const service = Object.fromEntries(
    ['create', 'findAll', 'findOne', 'update', 'delete', 'preview', 'duplicate'].map((name) => [name, vi.fn().mockResolvedValue(name)]),
  );
  return { service, controller: new TemplatesController(service as unknown as TemplatesService) };
}

describe('TemplatesController', () => {
  it("creates and lists a profile's templates", async () => {
    const { service, controller } = setup();
    const dto = { profileId: 'p1', name: 'welcome', content: 'Hi {{name}}' } as any;
    expect(await controller.create(dto)).toBe('create');
    expect(service.create).toHaveBeenCalledWith(dto);
    expect(await controller.findAll('p1', 'greeting', 'wel')).toBe('findAll');
    expect(service.findAll).toHaveBeenCalledWith('p1', { category: 'greeting', search: 'wel' });
  });

  it('reads, changes, deletes, previews and duplicates the template of the id', async () => {
    const { service, controller } = setup();
    expect(await controller.findOne('t1')).toBe('findOne');
    expect(service.findOne).toHaveBeenCalledWith('t1');
    expect(await controller.update('t1', { name: 'hello' } as any)).toBe('update');
    expect(service.update).toHaveBeenCalledWith('t1', { name: 'hello' });
    expect(await controller.delete('t1')).toBe('delete');
    expect(service.delete).toHaveBeenCalledWith('t1');
    expect(await controller.preview('t1', { variables: { name: 'Ana' } })).toBe('preview');
    expect(service.preview).toHaveBeenCalledWith('t1', { name: 'Ana' });
    expect(await controller.duplicate('t1', { name: 'welcome 2' })).toBe('duplicate');
    expect(service.duplicate).toHaveBeenCalledWith('t1', 'welcome 2');
  });
});
