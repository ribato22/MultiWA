// The engine managers read every onDisconnected as a lost engine: they destroy it and connect it again. So an adapter
// must not report the disconnect or the destroy a manager asked for, and the whatsapp-web.js and Baileys adapters
// don't. The mock engine reported one: disconnecting a mock profile recursed (destroy → onDisconnected → destroy …)
// until the stack overflowed, and every frame then retried the connection.
import { describe, expect, it, vi } from 'vitest';
import { MockAdapter } from '@multiwa/engines';

describe('Mock engine', () => {
  it('reports no disconnect when it is disconnected or destroyed', async () => {
    const onDisconnected = vi.fn();
    const engine = new MockAdapter();
    await engine.initialize({ profileId: 'p1', onDisconnected });
    await engine.disconnect();
    await engine.destroy();
    expect(onDisconnected).not.toHaveBeenCalled();
  });
});
