// pageSize, clampMessagePage and pageOffset: how many rows a list answers with and skips, whatever the caller asked for.
import { describe, it, expect } from 'vitest';
import { MAX_MESSAGE_PAGE, MAX_PAGE_SIZE, clampMessagePage, pageOffset, pageSize } from './page-size';

describe('pageSize', () => {
  it('answers the requested size up to the cap', () => {
    expect(pageSize(20)).toBe(20);
    expect(pageSize(MAX_PAGE_SIZE)).toBe(1000);
    expect(pageSize(1_000_000)).toBe(1000);
  });

  it('reads a query string, and falls back on anything that is not a number of at least 1', () => {
    expect(pageSize('30' as unknown as number)).toBe(30);
    expect(pageSize(undefined)).toBe(50);
    expect(pageSize(0)).toBe(50);
    expect(pageSize(0.5)).toBe(50);
    expect(pageSize(-5)).toBe(50);
    expect(pageSize(Number.NaN)).toBe(50);
    expect(pageSize(undefined, 20)).toBe(20);
  });
});

// A message row can hold its media inline, so a message page stops at 500, below pageSize's 1000.
describe('clampMessagePage', () => {
  it('answers the requested size, floored, up to the message cap', () => {
    expect(clampMessagePage(10)).toBe(10);
    expect(clampMessagePage(10.9)).toBe(10);
    expect(clampMessagePage(MAX_MESSAGE_PAGE)).toBe(500);
    expect(clampMessagePage(MAX_PAGE_SIZE)).toBe(500);
    expect(clampMessagePage(100_000)).toBe(500);
  });

  // A page of 0 rows is always full, so hasMore would say true for ever to a client paging on it.
  it('reads a query string, and falls back on anything that is not a number of at least 1', () => {
    expect(clampMessagePage('10')).toBe(10);
    expect(clampMessagePage('100000')).toBe(500);
    for (const bad of [undefined, null, 0, 0.5, -5, Number.NaN, 'abc', '']) {
      expect(clampMessagePage(bad)).toBe(50);
    }
  });
});

// Prisma fails a query on a skip that is negative, fractional or endless (?offset=1e400), and Nest answered a 500.
describe('pageOffset', () => {
  it('answers the whole rows asked for, from a number or a query string', () => {
    expect(pageOffset(20)).toBe(20);
    expect(pageOffset('20')).toBe(20);
    expect(pageOffset(2.9)).toBe(2);
    expect(pageOffset('1e400')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('skips nothing for anything that is not a number above 0', () => {
    for (const bad of [undefined, null, 0, 0.5, -1, -0.5, Number.NaN, 'abc', '', '-Infinity']) {
      expect(pageOffset(bad as number | string | null | undefined)).toBe(0);
    }
  });
});
