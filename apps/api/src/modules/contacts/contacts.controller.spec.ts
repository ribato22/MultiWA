// Each contacts route hands its input to the service. A single ?tags=x is a list of one, for the list and the export
// alike; the export is a file when ?download=true. Who may call a route, the scope an API key needs, and the tenant
// check of its profile or contact are held by role-route-coverage.spec.ts and tenant-route-coverage.spec.ts.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
vi.mock('./contacts.service', () => ({ ContactsService: class {} }));

import { ContactsController } from './contacts.controller';
import type { ContactsService } from './contacts.service';

const answering = (method: string, answer: unknown = 'answer') => {
  const service = { [method]: vi.fn().mockResolvedValue(answer) };
  return { service, controller: new ContactsController(service as unknown as ContactsService) };
};

describe('ContactsController', () => {
  it.each([
    ['create', [{ profileId: 'p1', phone: '628111' }], 'create', [{ profileId: 'p1', phone: '628111' }]],
    ['tags', ['p1'], 'tagCounts', ['p1']],
    ['findOne', ['c1'], 'findOne', ['c1']],
    ['update', ['c1', { name: 'Ana' }], 'update', ['c1', { name: 'Ana' }]],
    ['delete', ['c1'], 'delete', ['c1']],
    ['import', [{ profileId: 'p1', contacts: [{ phone: '628111' }] }], 'bulkImport', [{ profileId: 'p1', contacts: [{ phone: '628111' }] }]],
    ['importCsv', [{ profileId: 'p1', csvData: 'phone\n628111' }], 'importFromCsv', [{ profileId: 'p1', csvData: 'phone\n628111' }]],
    ['addTags', ['c1', { tags: ['vip'] }], 'addTags', ['c1', ['vip']]],
    ['removeTags', ['c1', { tags: ['vip'] }], 'removeTags', ['c1', ['vip']]],
    ['validatePhone', ['p1', '628111'], 'validatePhone', ['p1', '628111']],
    ['validateBulk', ['p1', { phones: ['628111'] }], 'validateBulk', ['p1', ['628111']]],
    ['syncFromWhatsApp', ['p1'], 'syncFromWhatsApp', ['p1']],
    ['saveToWhatsApp', ['p1', { phone: '628111', firstName: 'Ana', lastName: 'Lee', syncToPhone: true }], 'saveToWhatsApp', ['p1', '628111', 'Ana', 'Lee', true]],
    ['deleteFromWhatsApp', ['p1', '628111'], 'deleteFromWhatsApp', ['p1', '628111']],
  ] as const)('%s', async (route, args, method, expected) => {
    const { service, controller } = answering(method);

    await expect((controller[route] as (...a: unknown[]) => Promise<unknown>)(...args)).resolves.toBe('answer');
    expect(service[method]).toHaveBeenCalledWith(...expected);
  });

  it('lists contacts with one tag or several', async () => {
    const { service, controller } = answering('findAll');

    await controller.findAll('p1', 'ana', 'vip', 20, 40);
    expect(service.findAll).toHaveBeenLastCalledWith('p1', { search: 'ana', tags: ['vip'], limit: 20, offset: 40 });
    await controller.findAll('p1', undefined, ['vip', 'buyer']);
    expect(service.findAll).toHaveBeenLastCalledWith('p1', { search: undefined, tags: ['vip', 'buyer'], limit: undefined, offset: undefined });
  });

  it('exports the contacts of one tag as a list, or as a file to download', async () => {
    const { service, controller } = answering('exportToCsv', { csv: 'phone\n628111', count: 1, filename: 'contacts_p1_1.csv' });
    const res = { header: vi.fn(), send: vi.fn().mockReturnValue('sent') };

    expect(await controller.exportCsv('p1', 'vip')).toEqual({ csv: 'phone\n628111', count: 1, filename: 'contacts_p1_1.csv' });
    expect(service.exportToCsv).toHaveBeenLastCalledWith('p1', { tags: ['vip'] });

    expect(await controller.exportCsv('p1', undefined, true, res as any)).toBe('sent');
    expect(service.exportToCsv).toHaveBeenLastCalledWith('p1', { tags: undefined });
    expect(res.header).toHaveBeenCalledWith('Content-Type', 'text/csv');
    expect(res.header).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="contacts_p1_1.csv"');
    expect(res.send).toHaveBeenCalledWith('phone\n628111');
  });

  it('a sync needs the profile', async () => {
    const { service, controller } = answering('syncFromWhatsApp');

    await expect(controller.syncFromWhatsApp('')).rejects.toThrow('profileId is required as query param');
    expect(service.syncFromWhatsApp).not.toHaveBeenCalled();
  });
});
