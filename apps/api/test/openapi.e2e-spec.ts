// The API's OpenAPI document, as the docs site publishes it: docs-site/static/openapi.json, served at
// https://ribato22.github.io/MultiWA/docs/openapi.json. It is built from the routes and their DTOs in Nest's preview mode,
// which runs no constructor, so no database or engine is needed. A change to a route or a DTO changes it: refresh it with
// `pnpm --filter api openapi:update`.
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { openApiDocument } from '../src/openapi';

const PUBLISHED = resolve(__dirname, '../../../docs-site/static/openapi.json');

describe('the published OpenAPI document', () => {
  it('is the one the API builds', async () => {
    const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { preview: true, logger: false });
    await configureApp(app);
    const built = `${JSON.stringify(openApiDocument(app, { url: 'http://localhost:3333', description: 'A MultiWA server: put yours here' }), null, 2)}\n`;
    await app.close();

    if (process.env.UPDATE_OPENAPI === '1') writeFileSync(PUBLISHED, built);
    const published = readFileSync(PUBLISHED, 'utf8');
    // A short failure, not a diff of the whole document.
    expect(published === built, 'docs-site/static/openapi.json is not what the API builds: refresh it with pnpm --filter api openapi:update').toBe(true);
  }, 60_000);
});
