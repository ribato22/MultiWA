// queryDate: a query's date, none when it gives none, and a 400 for one that is not a date.
import { describe, it, expect } from 'vitest';
import type { HttpException } from '@nestjs/common';
import { queryDate } from './query-date';

describe('queryDate', () => {
  it('a date, or a date and time', () => {
    expect(queryDate('2026-12-01', 'startDate')).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(queryDate('2026-12-01T09:30:00+07:00', 'startDate')).toEqual(new Date('2026-12-01T02:30:00Z'));
  });

  it('none when the parameter is absent or empty', () => {
    expect([queryDate(undefined, 'startDate'), queryDate('', 'startDate')]).toEqual([undefined, undefined]);
  });

  it('a 400 that names the parameter for one that is not a date', () => {
    for (const value of ['yesterday', '2026-13-45', 'NaN']) {
      let error: HttpException | undefined;
      try {
        queryDate(value, 'endDate');
      } catch (e) {
        error = e as HttpException;
      }
      expect([error?.getStatus(), error?.message]).toEqual([400, 'endDate must be a date, such as 2026-12-01 or 2026-12-01T09:00:00Z']);
    }
  });
});
