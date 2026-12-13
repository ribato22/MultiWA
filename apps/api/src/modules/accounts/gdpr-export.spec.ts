// The organization's export (GET /account/export) carries its customers, with their links, notes and tags.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { customerFindMany, findMany } = vi.hoisted(() => ({ customerFindMany: vi.fn(), findMany: {} as Record<string, ReturnType<typeof vi.fn>> }));
vi.mock('@multiwa/database', () => ({
  prisma: new Proxy({}, {
    get: (_, model: string) =>
      model === 'customer'
        ? { findMany: customerFindMany }
        : { findUnique: async () => ({ id: 'u1' }), findMany: (findMany[model] ??= vi.fn(async () => [])) },
  }),
}));

import { GdprController } from './gdpr.controller';

describe('GdprController.exportData', () => {
  it("carries the organization's customers, with their links, notes and tags", async () => {
    const customers = [{
      id: 'c-1', externalId: '1234567890', displayName: 'Budi Santoso', tags: ['vip'],
      links: [{ id: 'l-1', phone: '6281100000001' }], notes: [{ id: 'n-1', body: 'Prefers a call after 16:00' }],
    }];
    customerFindMany.mockResolvedValue(customers);
    const exported: any = await new GdprController({} as any, {} as any).exportData({ user: { id: 'u1', organizationId: 'org-1' } });
    expect(customerFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: 'org-1' } }));
    expect(customerFindMany.mock.calls[0][0].select).toMatchObject({
      externalId: true, displayName: true, tags: true, manualFields: true,
      links: { select: expect.objectContaining({ phone: true, lastUsedAt: true }) },
      notes: { select: expect.objectContaining({ body: true, createdAt: true }) },
    });
    expect(exported.customers).toBe(customers);
    expect(exported.statistics.totalCustomers).toBe(1);
  });

  describe("the organization's profiles", () => {
    const exportOf = () => new GdprController({} as any, {} as any).exportData({ user: { id: 'u1', organizationId: 'org-1' } });
    beforeEach(() => {
      customerFindMany.mockResolvedValue([]);
      for (const model of ['workspace', 'profile', 'message', 'contact', 'automation']) {
        (findMany[model] ??= vi.fn()).mockReset().mockResolvedValue([]);
      }
    });

    it('carries their messages (the newest 10000), contacts and automations, and counts what it carries', async () => {
      findMany.workspace.mockResolvedValue([{ id: 'w1' }, { id: 'w2' }]);
      findMany.profile.mockResolvedValue([{ id: 'p1' }, { id: 'p2' }]);
      findMany.message.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }]);
      findMany.contact.mockResolvedValue([{ id: 'c1' }]);
      const exported: any = await exportOf();
      expect(findMany.workspace).toHaveBeenCalledWith({ where: { organizationId: 'org-1' }, select: { id: true, name: true } });
      expect(findMany.profile).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId: { in: ['w1', 'w2'] } } }));
      expect(findMany.message).toHaveBeenCalledWith(
        expect.objectContaining({ where: { profileId: { in: ['p1', 'p2'] } }, orderBy: { timestamp: 'desc' }, take: 10000 }),
      );
      for (const model of ['contact', 'automation']) {
        expect(findMany[model]).toHaveBeenCalledWith(expect.objectContaining({ where: { profileId: { in: ['p1', 'p2'] } } }));
      }
      expect(exported.statistics).toMatchObject({ totalProfiles: 2, totalMessages: 3, totalContacts: 1, totalAutomations: 0 });
      expect(exported.messages).toEqual([{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }]);
    });

    it('with none, it asks for no message, contact or automation', async () => {
      const exported: any = await exportOf();
      for (const model of ['message', 'contact', 'automation']) expect(findMany[model]).not.toHaveBeenCalled();
      expect(exported).toMatchObject({ messages: [], contacts: [], automations: [], statistics: { totalProfiles: 0, totalMessages: 0 } });
    });
  });
});
