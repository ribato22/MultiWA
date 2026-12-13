// The API's scheduled-message cron sends the messages that are due. The worker's tick on the scheduled queue only
// acknowledges its job: a worker that marked them sent would race the cron, and they would never be delivered.
import { describe, it, expect } from 'vitest';
import type { Job } from 'bullmq';
import { ScheduledProcessor } from './scheduled.processor';

describe('ScheduledProcessor', () => {
  it('skips the tick: the API sends scheduled messages', async () => {
    await expect(new ScheduledProcessor().process({ id: 'check-scheduled-messages' } as Job)).resolves.toEqual({
      skipped: true,
      reason: 'handled by API scheduled-message cron',
    });
  });
});
