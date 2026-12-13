// The audit routes read the signed-in user's organization only, never one the request names, and a date that is not
// one is a 400. Who may call them (owners and admins) is held by role-route-coverage.spec.ts.
import { describe, it, expect, vi } from 'vitest';
import type { HttpException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { AuditController } from './audit.controller';
import { AuditAction, type AuditService } from './audit.service';

const req = { user: { id: 'u1', organizationId: 'org-1' } };

function setup() {
  const service = { query: vi.fn().mockResolvedValue('logs'), getSummary: vi.fn().mockResolvedValue('summary') };
  return { service, controller: new AuditController(service as unknown as AuditService) };
}

describe('AuditController', () => {
  it("lists the organization's logs with the filters asked for", async () => {
    const { service, controller } = setup();
    expect(await controller.query(req, 'u2', 'auth', 'profile', 'p1', '2026-12-01', '2026-12-02T12:00:00Z', 20, 40)).toBe('logs');
    expect(service.query).toHaveBeenCalledWith({
      organizationId: 'org-1',
      userId: 'u2',
      action: 'auth',
      resourceType: 'profile',
      resourceId: 'p1',
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-02T12:00:00Z'),
      limit: 20,
      offset: 40,
    });
  });

  it('a date that is not one: 400, and nothing is read', async () => {
    const { service, controller } = setup();
    const call = Promise.resolve().then(() => controller.query(req, undefined, undefined, undefined, undefined, 'last week'));
    expect(await call.then(() => 'no failure', (e: HttpException) => [e.getStatus(), e.message])).toEqual([
      400,
      'startDate must be a date, such as 2026-12-01 or 2026-12-01T09:00:00Z',
    ]);
    expect(service.query).not.toHaveBeenCalled();
  });

  it("summarizes the organization's last days", async () => {
    const { service, controller } = setup();
    expect(await controller.getSummary(req, 7)).toBe('summary');
    expect(service.getSummary).toHaveBeenCalledWith('org-1', 7);
  });

  it('lists every action with its category', () => {
    const actions = setup().controller.getActions();
    expect(actions).toHaveLength(Object.keys(AuditAction).length);
    expect(actions).toContainEqual({ key: 'MESSAGE_BULK_SEND', action: 'message.bulk_send', category: 'message' });
  });
});
