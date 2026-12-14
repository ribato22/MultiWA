import { ArgumentsHost, Catch, HttpException, HttpServer, HttpStatus, IntrinsicException, Logger } from '@nestjs/common';
import type { AbstractHttpAdapter } from '@nestjs/core';
import { SentryGlobalFilter } from '@sentry/nestjs/setup';
import type { FastifyReply } from 'fastify';

/**
 * Retry-After, in whole seconds, for a 429 whose body says when to try again: `retryInMs` (SEND_QUEUE_FULL,
 * REPEAT_SUPPRESSED), or the time in `retryAt` (COLD_CIRCUIT_OPEN) or `resetAt` (the daily limits). Undefined otherwise.
 */
export function retryAfterSeconds(body: unknown, now = Date.now()): number | undefined {
  const { retryInMs, retryAt, resetAt } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const at = retryAt ?? resetAt;
  const ms = typeof retryInMs === 'number' ? retryInMs : at instanceof Date || typeof at === 'string' ? new Date(at).getTime() - now : NaN;
  return Number.isFinite(ms) ? Math.max(1, Math.ceil(ms / 1000)) : undefined;
}

/**
 * The API's exception filter: Sentry's (an error Nest did not expect goes to Sentry when it is on, and is answered 500
 * as Nest does), with the request's id in that error's log line. Nest logged it without one, so the X-Request-Id a
 * caller quotes led to Fastify's two lines for the request, not to the error and its stack.
 */
@Catch()
export class AppExceptionFilter extends SentryGlobalFilter {
  private static readonly log = new Logger('ExceptionsHandler');

  // A send-gate 429 says when the send may go: in Retry-After too, which HTTP clients and their retry policies read.
  override catch(exception: unknown, host: ArgumentsHost): void {
    if (exception instanceof HttpException && exception.getStatus() === HttpStatus.TOO_MANY_REQUESTS && host.getType() === 'http') {
      const seconds = retryAfterSeconds(exception.getResponse());
      if (seconds !== undefined) host.switchToHttp().getResponse<FastifyReply>().header('Retry-After', String(seconds));
    }
    super.catch(exception, host);
  }

  override handleUnknownError(exception: unknown, host: ArgumentsHost, applicationRef: AbstractHttpAdapter | HttpServer): void {
    const id = host.getType() === 'http' ? host.switchToHttp().getRequest<{ id?: unknown } | undefined>()?.id : undefined;
    // Not a request, an error Nest does not log, or one that brings its own status (the http-errors kind): as Nest has it.
    if (typeof id !== 'string' || exception instanceof IntrinsicException || this.isHttpError(exception)) {
      return super.handleUnknownError(exception, host, applicationRef);
    }
    super.handleUnknownError(new IntrinsicException(), host, applicationRef); // Nest's 500 answer, which it does not log
    const error = exception instanceof Error ? exception : undefined;
    AppExceptionFilter.log.error(`${error ? error.message : String(exception)} (request ${id})`, error?.stack);
  }
}
