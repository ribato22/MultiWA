// An organization's day (packages/engine-runtime/src/time-zone.ts): its next local midnight, the start of its day, and
// its hour and weekday, across DST changes, half- and quarter-hour offsets, the zones furthest from UTC, and a DST change
// that skips midnight itself.
import { describe, it, expect } from 'vitest';
import { DEFAULT_TIME_ZONE, nextLocalMidnight, startOfLocalDay, timeZoneOf, zonedTime } from '@multiwa/engine-runtime';

const next = (tz: string, from: string) => nextLocalMidnight(new Date(from), tz).toISOString();
const start = (tz: string, at: string) => startOfLocalDay(new Date(at), tz).toISOString();
const clock = (tz: string, at: string) => {
  const { hour, weekday } = zonedTime(new Date(at), tz);
  return { hour, weekday };
};

describe('nextLocalMidnight and startOfLocalDay', () => {
  it('America/New_York: the 23-hour day of the spring change and the 25-hour day of the autumn one', () => {
    expect(next('America/New_York', '2026-03-07T17:00:00Z')).toBe('2026-03-08T05:00:00.000Z'); // Sat 12:00 EST → 00:00 EST
    expect(next('America/New_York', '2026-03-08T16:00:00Z')).toBe('2026-03-09T04:00:00.000Z'); // Sun 12:00 EDT → 00:00 EDT
    expect(start('America/New_York', '2026-03-08T16:00:00Z')).toBe('2026-03-08T05:00:00.000Z');
    expect(start('America/New_York', '2026-11-01T17:00:00Z')).toBe('2026-11-01T04:00:00.000Z'); // began in EDT
    expect(next('America/New_York', '2026-11-01T17:00:00Z')).toBe('2026-11-02T05:00:00.000Z'); // ends in EST
  });

  it('Europe/Berlin: the midnights either side of both DST changes', () => {
    expect(next('Europe/Berlin', '2026-03-28T12:00:00Z')).toBe('2026-03-28T23:00:00.000Z'); // 00:00 CET
    expect(next('Europe/Berlin', '2026-03-29T12:00:00Z')).toBe('2026-03-29T22:00:00.000Z'); // 00:00 CEST
    expect(start('Europe/Berlin', '2026-10-25T12:00:00Z')).toBe('2026-10-24T22:00:00.000Z');
    expect(next('Europe/Berlin', '2026-10-25T12:00:00Z')).toBe('2026-10-25T23:00:00.000Z');
  });

  it('Asia/Kolkata (+05:30) and Asia/Kathmandu (+05:45): a midnight on the half and the quarter hour', () => {
    expect(next('Asia/Kolkata', '2026-12-14T12:00:00Z')).toBe('2026-12-14T18:30:00.000Z');
    expect(start('Asia/Kolkata', '2026-12-14T12:00:00Z')).toBe('2026-12-13T18:30:00.000Z');
    expect(next('Asia/Kathmandu', '2026-12-14T12:00:00Z')).toBe('2026-12-14T18:15:00.000Z');
  });

  it('Pacific/Chatham (+12:45, +13:45 in summer): both offsets, and the 23-hour day its DST starts on', () => {
    expect(next('Pacific/Chatham', '2026-07-01T00:00:00Z')).toBe('2026-07-01T11:15:00.000Z');
    expect(next('Pacific/Chatham', '2026-12-14T00:00:00Z')).toBe('2026-12-14T10:15:00.000Z');
    expect(start('Pacific/Chatham', '2026-09-26T22:15:00Z')).toBe('2026-09-26T11:15:00.000Z'); // Sun 27 Sep, 12:00 local
    expect(next('Pacific/Chatham', '2026-09-26T22:15:00Z')).toBe('2026-09-27T10:15:00.000Z');
  });

  it('the extremes: Pacific/Kiritimati (UTC+14) is a day ahead, Etc/GMT+12 (UTC-12, the furthest behind) a day behind', () => {
    expect(next('Pacific/Kiritimati', '2026-12-14T00:00:00Z')).toBe('2026-12-14T10:00:00.000Z');
    expect(next('Pacific/Kiritimati', '2026-12-14T12:00:00Z')).toBe('2026-12-15T10:00:00.000Z');
    expect(next('Etc/GMT+12', '2026-12-14T00:00:00Z')).toBe('2026-12-14T12:00:00.000Z');
    expect(start('Etc/GMT+12', '2026-12-14T06:00:00Z')).toBe('2026-12-13T12:00:00.000Z');
  });

  it('America/Havana, whose DST change skips midnight: the day begins at the change, when the clock reads 01:00', () => {
    expect(next('America/Havana', '2026-03-07T17:00:00Z')).toBe('2026-03-08T05:00:00.000Z');
    expect(start('America/Havana', '2026-03-08T16:00:00Z')).toBe('2026-03-08T05:00:00.000Z');
    expect(clock('America/Havana', '2026-03-08T05:00:00Z')).toEqual({ hour: 1, weekday: 0 });
  });

  it('America/Santiago, whose clock goes back from 24:00 to 23:00: the day ends after the second 23:00 hour', () => {
    expect(next('America/Santiago', '2026-04-04T20:00:00Z')).toBe('2026-04-05T04:00:00.000Z');
    expect(next('America/Santiago', '2026-04-05T02:30:00Z')).toBe('2026-04-05T04:00:00.000Z'); // the first 23:30
    expect(next('America/Santiago', '2026-04-05T03:30:00Z')).toBe('2026-04-05T04:00:00.000Z'); // the second
  });

  it('is always later than the instant it is given, even at a midnight itself', () => {
    expect(next('Asia/Jakarta', '2026-12-13T17:00:00Z')).toBe('2026-12-14T17:00:00.000Z');
    expect(start('Asia/Jakarta', '2026-12-13T17:00:00Z')).toBe('2026-12-13T17:00:00.000Z');
  });
});

describe('zonedTime', () => {
  it('reads the hour and weekday on the zone’s clock, a day apart at the extremes', () => {
    // Monday 14 December 2026, 12:00 UTC.
    expect(clock('UTC', '2026-12-14T12:00:00Z')).toEqual({ hour: 12, weekday: 1 });
    expect(clock('Pacific/Kiritimati', '2026-12-14T12:00:00Z')).toEqual({ hour: 2, weekday: 2 });
    expect(clock('Etc/GMT+12', '2026-12-14T06:00:00Z')).toEqual({ hour: 18, weekday: 0 });
    expect(clock('Asia/Kathmandu', '2026-12-14T12:00:00Z')).toEqual({ hour: 17, weekday: 1 });
  });

  it('never reads 2 o’clock on the night New York skips it', () => {
    expect(clock('America/New_York', '2026-03-08T06:30:00Z').hour).toBe(1);
    expect(clock('America/New_York', '2026-03-08T07:30:00Z').hour).toBe(3);
  });

  it('numbers the days of the zone, which change at its midnight', () => {
    const day = (at: string) => zonedTime(new Date(at), 'Asia/Kolkata').day;
    expect(day('2026-12-14T18:29:59Z') + 1).toBe(day('2026-12-14T18:30:00Z'));
  });

  it('reads an invalid date as no time, and a zone this Node does not know as the default', () => {
    expect(zonedTime(new Date(NaN), 'Asia/Jakarta').day).toBeNaN();
    expect(next('Mars/Base', '2026-12-14T12:00:00Z')).toBe(next(DEFAULT_TIME_ZONE, '2026-12-14T12:00:00Z'));
  });
});

describe('timeZoneOf', () => {
  it("is the profile's organization's zone, or Asia/Jakarta outside any", () => {
    expect(timeZoneOf({ workspace: { organization: { timezone: 'Europe/Berlin' } } })).toBe('Europe/Berlin');
    expect(timeZoneOf({ workspace: null })).toBe('Asia/Jakarta');
    expect(timeZoneOf(null)).toBe('Asia/Jakarta');
  });
});
