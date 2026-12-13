// The webhook routes hand the request to the service as it came. Each is tenant-checked by TenantGuard on the profile
// or the webhook; owners and admins only, with the webhooks:read or webhooks:write scope for a key.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { WebhooksController } from './webhooks.controller';
import type { WebhooksService } from './webhooks.service';

function setup() {
  const service = Object.fromEntries(
    ['create', 'findAll', 'findOne', 'update', 'delete', 'testDelivery'].map((name) => [name, vi.fn().mockResolvedValue(name)]),
  );
  return { service, controller: new WebhooksController(service as unknown as WebhooksService) };
}

describe('WebhooksController', () => {
  it("creates and lists a profile's webhooks", async () => {
    const { service, controller } = setup();
    const dto = { profileId: 'p1', url: 'https://hooks.example.com/in', events: ['message.received'] };
    expect(await controller.create(dto)).toBe('create');
    expect(service.create).toHaveBeenCalledWith(dto);
    expect(await controller.findAll('p1')).toBe('findAll');
    expect(service.findAll).toHaveBeenCalledWith('p1');
  });

  it('reads, changes, deletes and tests the webhook of the id', async () => {
    const { service, controller } = setup();
    expect(await controller.findOne('w1')).toBe('findOne');
    expect(service.findOne).toHaveBeenCalledWith('w1');
    expect(await controller.update('w1', { enabled: false })).toBe('update');
    expect(service.update).toHaveBeenCalledWith('w1', { enabled: false });
    expect(await controller.delete('w1')).toBe('delete');
    expect(service.delete).toHaveBeenCalledWith('w1');
    expect(await controller.test('w1')).toBe('testDelivery');
    expect(service.testDelivery).toHaveBeenCalledWith('w1');
  });
});
