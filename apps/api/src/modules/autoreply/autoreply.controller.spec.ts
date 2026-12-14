// Each autoreply route hands its input to the service as it came. Who may call a route, and the tenant check of its
// profile or id, are held by role-route-coverage.spec.ts and tenant-route-coverage.spec.ts.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { AutoreplyController } from './autoreply.controller';
import { AutoreplyService } from './autoreply.service';

const QUICK = { profileId: 'p1', shortcut: '/hours', title: 'Hours', message: 'Open 8 to 9.' };
const RULE = { profileId: 'p1', keywords: ['price'], response: 'From $10.' };
const AI = { profileId: 'p1', enabled: true, prompt: 'Answer for Example Store.' };

describe('AutoreplyController', () => {
  it.each([
    ['createQuickReply', [QUICK], 'createQuickReply', [QUICK]],
    ['listQuickReplies', ['p1'], 'listQuickReplies', ['p1']],
    ['updateQuickReply', ['q1', { title: 'Hours' }], 'updateQuickReply', ['q1', { title: 'Hours' }]],
    ['deleteQuickReply', ['q1'], 'deleteQuickReply', ['q1']],
    ['create', [RULE], 'create', [RULE]],
    ['findAll', ['p1'], 'findAll', ['p1']],
    ['findOne', ['a1'], 'findOne', ['a1']],
    ['update', ['a1', { response: 'From $12.' }], 'update', ['a1', { response: 'From $12.' }]],
    ['delete', ['a1'], 'delete', ['a1']],
    ['toggle', ['a1'], 'toggle', ['a1']],
    ['configureWebhookReply', [{ profileId: 'p1', webhookUrl: 'https://example.com/reply', enabled: false }], 'configureWebhookReply', ['p1', 'https://example.com/reply', false]],
    ['getWebhookReply', ['p1'], 'getWebhookReply', ['p1']],
    ['configureAiHook', [AI], 'configureAiHook', [AI]],
    ['getAiHook', ['p1'], 'getAiHook', ['p1']],
  ] as const)('%s', async (route, args, method, expected) => {
    const service = { [method]: vi.fn().mockResolvedValue('answer') };
    const controller = new AutoreplyController(service as unknown as AutoreplyService);

    await expect((controller[route] as (...a: unknown[]) => Promise<unknown>)(...args)).resolves.toBe('answer');
    expect(service[method]).toHaveBeenCalledWith(...expected);
  });
});
