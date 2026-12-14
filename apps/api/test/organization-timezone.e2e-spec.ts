// The migration that gives each organization a time zone, run on a database that already holds an organization: it
// keeps Asia/Jakarta, the zone every daily limit reset in before. Inside a transaction that is rolled back, so the
// database stays as `prisma migrate deploy` left it.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { prisma } from '@multiwa/database';

const MIGRATION = readFileSync(
  resolve(__dirname, '../../../packages/database/prisma/migrations/20261214120000_organization_timezone/migration.sql'),
  'utf8',
);

class RolledBack extends Error {}

describe('Organization time zone migration (e2e)', () => {
  it('gives an organization already there Asia/Jakarta', async () => {
    const id = randomUUID();
    let rows: { timezone: string }[] = [];
    await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe('ALTER TABLE "organizations" DROP COLUMN "timezone"'); // the table before the migration
        await tx.$executeRaw`INSERT INTO "organizations" ("id", "name", "slug", "updatedAt") VALUES (${id}, 'Before', ${`tz-${id}`}, now())`;
        await tx.$executeRawUnsafe(MIGRATION);
        rows = await tx.$queryRaw`SELECT "timezone" FROM "organizations" WHERE "id" = ${id}`;
        throw new RolledBack();
      })
      .catch((e: unknown) => {
        if (!(e instanceof RolledBack)) throw e;
      });
    expect(rows).toEqual([{ timezone: 'Asia/Jakarta' }]);
    expect(await prisma.organization.count({ where: { id } })).toBe(0);
  });
});
