// MultiWA Gateway API - Main Entry Point
// apps/api/src/main.ts

// Sentry first, before anything it hooks into is loaded (a no-op without SENTRY_DSN).
import './instrument';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { SwaggerModule } from '@nestjs/swagger';
import * as crypto from 'crypto';
import { AppModule } from './app.module';
import { configureApp, trustProxySetting } from './app.factory';
import { installBrowserRejectionGuard, loadStorageSettings, logLevel, requestLogFields, useAppLogger } from '@multiwa/engine-runtime';
import { openApiDocument } from './openapi';

// LOG_LEVEL and LOG_FORMAT, for Nest's loggers and console.* alike (docs/18, "Logging").
useAppLogger();

// One profile's headless browser going away (e.g. a remote logout navigating the
// page while its engine is torn down) must not kill every other session with it.
installBrowserRejectionGuard((message) => console.warn(`⚠️  [process] ${message}`));

// Fail fast on missing/weak security secrets so a production deploy can never
// silently run with a forgeable JWT secret or an ephemeral encryption key.
function validateSecurityConfig() {
  const isProd = process.env.NODE_ENV === 'production';
  const KNOWN_WEAK = new Set([
    '',
    'default-secret-change-me',
    'change-this-refresh-secret',
    'change-this-to-a-random-secret',
    'your-secure-generated-secret-key-here',
    'your-super-secret-jwt-key-change-in-production',
    'your-super-secret-refresh-key-change-in-production',
    'CHANGE_ME',
  ]);
  for (const name of ['JWT_SECRET', 'JWT_REFRESH_SECRET']) {
    const v = process.env[name];
    if (!v || KNOWN_WEAK.has(v)) {
      if (isProd) {
        throw new Error(
          `${name} is missing or a known default. Set a strong value in production, e.g. \`openssl rand -base64 48\`.`,
        );
      }
      // Dev convenience: generate an ephemeral secret so local runs work, loudly.
      process.env[name] = crypto.randomBytes(48).toString('base64');
      console.warn(
        `⚠️  [security] ${name} unset/default — generated an ephemeral dev secret (tokens reset on restart). NEVER do this in production.`,
      );
    }
  }
  if (isProd && !process.env.ENCRYPTION_KEY) {
    throw new Error(
      'ENCRYPTION_KEY must be set in production (32-byte hex). Auto-generation is disabled because a new key on each restart makes previously-encrypted secrets undecryptable.',
    );
  }
}

async function bootstrap() {
  try {
    validateSecurityConfig();
    // Settings → Storage, read once, before the stores are made: a change saved later applies at the next start.
    await loadStorageSettings();
    console.log('🔧 [1/7] Creating NestJS application...');
    const app = await NestFactory.create<NestFastifyApplication>(
      AppModule,
      // trustProxy: req.ip is the client behind the reverse proxy (TRUST_PROXY). The request log's url
      // names no phone number (requestLogFields).
      new FastifyAdapter({ logger: { level: logLevel(), serializers: { req: requestLogFields } }, trustProxy: trustProxySetting() }),
    );
    console.log('✅ [1/7] NestJS application created');

    // Apply the shared production config: multipart, helmet, global prefix, CORS,
    // WebSocket adapter, and the API-wide ValidationPipe (whitelist). Kept in
    // app.factory so the e2e harness boots with the identical middleware/pipe stack.
    console.log('🔧 [2-6/7] Applying app configuration...');
    await configureApp(app);
    console.log('✅ [2-6/7] App configuration applied');

    // Swagger / OpenAPI: the document test/openapi.e2e-spec.ts publishes, on this server.
    // Public-safe: default to same-origin; deployments can override with SWAGGER_SERVER_URL.
    const document = openApiDocument(app, { url: process.env.SWAGGER_SERVER_URL || '/', description: 'Current host' });
    SwaggerModule.setup('api/docs', app, document, {
      customSiteTitle: 'MultiWA Gateway API — Docs',
      swaggerOptions: {
        persistAuthorization: true,
        docExpansion: 'none',
        filter: true,
        displayRequestDuration: true,
        tagsSorter: 'alpha',
        operationsSorter: 'alpha',
      },
    });
    console.log('✅ [6/7] Validation & Swagger configured');

    // Enable graceful shutdown: on SIGTERM/SIGINT Nest fires OnModuleDestroy /
    // OnApplicationShutdown so in-flight work drains (BullMQ workers/queues close,
    // engine sessions detach, DB/Redis connections release) instead of being
    // killed mid-flight. Must be enabled before listen() to register the hooks.
    app.enableShutdownHooks();

    // Start server. API_PORT wins; fall back to the platform-injected PORT (e.g.
    // Render) so image deploys bind the port the platform health-checks.
    const port = process.env.API_PORT || process.env.PORT || 3000;
    const host = process.env.API_HOST || '0.0.0.0';
    
    console.log(`🔧 [7/7] Listening on ${host}:${port}...`);
    await app.listen(port, host);
    console.log(`🚀 MultiWA Gateway API running on http://${host}:${port}`);
    console.log(`📚 API Documentation: http://${host}:${port}/api/docs`);
    console.log(`🔌 WebSocket enabled on /socket.io/`);
  } catch (err) {
    console.error('❌ Bootstrap failed at step:', err);
    process.exit(1);
  }
}

bootstrap().catch((err) => {
  console.error('❌ Unhandled bootstrap error:', err);
  process.exit(1);
});
