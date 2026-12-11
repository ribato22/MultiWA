// POST /bulk/send answers with where to read the batch's status: a path the API serves, under its /api/v1 prefix.
import { describe, it, expect, vi } from 'vitest';

// Keep @multiwa/engines -> baileys -> libsignal (an optional native dep) out of the import graph.
vi.mock('../profiles/engine-manager.service', () => ({ EngineManagerService: class {} }));
vi.mock('../messages/messages.service', () => ({ MessagesService: class {} }));

import { BulkService } from './bulk.service';
import { BulkMessageType } from './dto';

describe('BulkService.sendBulk', () => {
  it('answers with the status URL of GET /api/v1/bulk/batch/:batchId', async () => {
    const sendText = vi.fn().mockResolvedValue({ success: true, messageId: 'm1' });
    const bulk = new BulkService({ getEngine: async () => ({}) } as any, { sendText } as any);
    const { batchId, statusUrl } = await bulk.sendBulk({
      profileId: 'p1',
      messages: [{ chatId: '628123456789', type: BulkMessageType.TEXT, content: { text: 'hi' } }],
    } as any);

    expect(statusUrl).toBe(`/api/v1/bulk/batch/${batchId}`);
    await vi.waitFor(async () => expect((await bulk.getBatchStatus(batchId, 'p1')).status).toBe('completed'));
    expect(sendText).toHaveBeenCalledWith({ profileId: 'p1', to: '628123456789', text: 'hi' });
  });
});
