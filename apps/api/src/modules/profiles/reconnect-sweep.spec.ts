// RECONNECT_SWEEP_INTERVAL_MS=0 turns the reconnect sweep off, as the configuration reference says; an unset, empty
// or garbled value keeps the default of 3 minutes.
import { describe, it, expect } from 'vitest';
import { sweepInterval } from '@multiwa/engine-runtime';

describe('RECONNECT_SWEEP_INTERVAL_MS', () => {
  it.each([
    [undefined, 180_000], ['', 180_000], ['  ', 180_000], ['soon', 180_000],
    ['0', 0], ['-1', -1], ['60000', 60_000],
  ])('%j: %d', (value, expected) => {
    expect(sweepInterval(value)).toBe(expected);
  });
});
