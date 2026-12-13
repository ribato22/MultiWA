// MultiWA Gateway API - a date given in a query string
// apps/api/src/common/query-date.ts

import { BadRequestException } from '@nestjs/common';

/**
 * The date a query parameter gives, or undefined when it gives none (absent or empty). One that is not a date is a
 * 400: handed to Prisma, an invalid Date fails the query, which Nest answers with a 500.
 */
export function queryDate(value: string | undefined, name: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new BadRequestException(`${name} must be a date, such as 2026-12-01 or 2026-12-01T09:00:00Z`);
  return date;
}
