// The API's OpenAPI document, from one description: main.ts serves it at /api/docs, and
// test/openapi.e2e-spec.ts keeps the published copy, docs-site/static/openapi.json, the same.
import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { API_VERSION } from './version';

const DESCRIPTION = [
  'Self-hosted, open-source WhatsApp API gateway.',
  '',
  '## Authentication',
  'All endpoints except `/health*` require **one** of:',
  '- **Bearer JWT** — `Authorization: Bearer <token>` (obtain via `POST /auth/login`).',
  '- **API key** — `x-api-key: <key>` (create one on the dashboard API Keys page).',
  '',
  'Click **Authorize** above to try requests directly.',
  '',
  '## Recipients (`to`)',
  'Accepts a **phone number** — 7–15 digits; `+`, spaces, dashes are allowed and a local',
  '`0` prefix is read as the server\'s default country code, `DEFAULT_COUNTRY_CODE` (`62`',
  'unless set; e.g. `6281234567890`, `0812-3456-7890`, `+62 812 3456 7890`) — **or** a full',
  '**WhatsApp JID**: `…@s.whatsapp.net`, `…@c.us`,',
  '`…@g.us` (group), `…@lid`, `…@broadcast`, `…@newsletter`. Raw names are not accepted.',
  '',
  '## Sending model',
  'By default a send goes through the profile\'s send gate and the WhatsApp engine before it',
  'answers: `201` with `status: "sent"`, or with `success: false`, `status: "failed"` and an',
  '`error`. With `DURABLE_SEND=true` or `ENGINE_HOST=worker`, a send is queued instead and',
  'answers `201` with `status: "queued"`; the `message.sent` and `message.failed` **webhooks**',
  'and the `message:outgoing` WebSocket event give its outcome.',
  '',
  '## Errors',
  'Conventional HTTP status codes. Validation failures return `400` with a `message` array;',
  'missing/invalid credentials return `401`; daily send-limit hits return `429`. A send the',
  'WhatsApp engine has not finished after `SEND_TIMEOUT_MS` (60 s) returns `504` `SEND_TIMEOUT`:',
  'it may still be delivered, so a retry can send it twice.',
].join('\n');

/** The document of every route of `app`, which names `server` as the host to try requests on. */
export function openApiDocument(app: INestApplication, server: { url: string; description: string }): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('MultiWA Gateway API')
    .setDescription(DESCRIPTION)
    .setVersion(API_VERSION)
    .setContact('MultiWA', 'https://github.com/ribato22/MultiWA', '')
    .setLicense('MIT', 'https://github.com/ribato22/MultiWA/blob/main/LICENSE')
    .setExternalDoc('Documentation & guides', 'https://github.com/ribato22/MultiWA#readme')
    .addServer(server.url, server.description)
    // Names kept as the @nestjs/swagger defaults so existing @ApiBearerAuth()/@ApiSecurity('api-key') keep matching.
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'JWT access token from POST /auth/login' })
    .addApiKey({ type: 'apiKey', name: 'x-api-key', in: 'header', description: 'API key from the dashboard API Keys page' }, 'api-key')
    .addTag('Health', 'Liveness & readiness probes (no auth required)')
    .addTag('Authentication', 'Register, login, 2FA, token refresh')
    .addTag('Messages', 'Send messages (text, media, location, poll, contact), reactions, scheduling, history')
    .addTag('Profiles', 'WhatsApp profile/session lifecycle (connect, QR, status)')
    .addTag('Webhooks', 'Event subscriptions with HMAC-signed delivery')
    .addTag('Contacts', 'Contact directory')
    .addTag('Templates', 'Reusable message templates')
    .addTag('Broadcast', 'Bulk/broadcast campaigns')
    .addTag('Automation', 'No-code automation flows')
    .addTag('Calls', 'Incoming WhatsApp calls: the follow-up queue, answering in the dashboard, recordings and their announcement')
    .build();
  return SwaggerModule.createDocument(app, config);
}
