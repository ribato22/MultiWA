// Each bulk route hands its input to the service as it came. Who may call a route, the scope an API key needs, and the
// tenant check of its profile are held by role-route-coverage.spec.ts and tenant-route-coverage.spec.ts.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
vi.mock('./bulk.service', () => ({ BulkService: class {} }));

import { BulkController } from './bulk.controller';
import type { BulkService } from './bulk.service';

const DTO = { profileId: 'p1', messages: [{ chatId: '628111', type: 'text', content: { text: 'hi' } }] };

describe('BulkController', () => {
  it.each([
    ['sendBulk', [DTO], [DTO]],
    ['listBatches', ['p1'], ['p1']],
    ['getBatchStatus', ['b1', 'p1'], ['b1', 'p1']],
    ['cancelBatch', ['b1', 'p1'], ['b1', 'p1']],
  ] as const)('%s', async (route, args, expected) => {
    const service = { [route]: vi.fn().mockResolvedValue('answer') };
    const controller = new BulkController(service as unknown as BulkService);

    await expect((controller[route] as (...a: unknown[]) => Promise<unknown>)(...args)).resolves.toBe('answer');
    expect(service[route]).toHaveBeenCalledWith(...expected);
  });
});
