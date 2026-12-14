// MultiWA Gateway - reusable OpenAPI response decorators
// apps/api/src/common/decorators/api-responses.ts
//
// Standard, documented error responses so the Swagger docs are consistent and
// complete across every endpoint. Compose with applyDecorators on controllers.

import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

const validationExample = {
  statusCode: 400,
  message: ['to must be a WhatsApp phone number or JID'],
  error: 'Bad Request',
};

/** 400 — class-validator rejected the request body/params. */
export function ApiValidationError() {
  return ApiBadRequestResponse({
    description: 'Validation failed — the `message` array lists the offending fields.',
    schema: { example: validationExample },
  });
}

/** 401 + 403 — auth errors common to every protected endpoint. */
export function ApiAuthErrors() {
  return applyDecorators(
    ApiUnauthorizedResponse({
      description: 'Missing or invalid JWT / API key.',
      schema: { example: { statusCode: 401, message: 'Unauthorized' } },
    }),
    ApiForbiddenResponse({
      description: 'Authenticated, but your role may not call this route, or the resource is outside your organization/workspace.',
      schema: { example: { statusCode: 403, message: 'Forbidden resource', error: 'Forbidden' } },
    }),
  );
}

/** 404 — addressed resource does not exist (or not in your tenant). */
export function ApiNotFound(resource = 'Resource') {
  return ApiNotFoundResponse({
    description: `${resource} not found.`,
    // JSON by name: a schema alone is shown under each type the route produces, audio on the audio routes.
    content: { 'application/json': { schema: { example: { statusCode: 404, message: `${resource} not found`, error: 'Not Found' } } } },
  });
}

/** 429 — the send gate refused the send, and Retry-After says when to try again. */
export function ApiRateLimited() {
  return ApiTooManyRequestsResponse({
    description:
      "The send gate refused the send, by the code in `error`: `DAILY_LIMIT_REACHED` or `COLD_DAILY_LIMIT_REACHED` (until `resetAt`, midnight in the organization's time zone), `COLD_CIRCUIT_OPEN` (until `retryAt`), `REPEAT_SUPPRESSED`, or `SEND_QUEUE_FULL` (the profile's earlier sends would hold it longer than `SEND_WAIT_MAX_MS`). Nothing was sent.",
    headers: { 'Retry-After': { description: 'Seconds to wait before sending it again.', schema: { type: 'integer' } } },
    schema: { example: { error: 'DAILY_LIMIT_REACHED', lane: 'service', limit: 1000, count: 1000, resetAt: '2026-12-14T17:00:00.000Z' } },
  });
}
