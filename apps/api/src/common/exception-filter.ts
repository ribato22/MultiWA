import { ArgumentsHost, Catch, HttpServer, IntrinsicException, Logger } from '@nestjs/common';
import type { AbstractHttpAdapter } from '@nestjs/core';
import { SentryGlobalFilter } from '@sentry/nestjs/setup';

/**
 * The API's exception filter: Sentry's (an error Nest did not expect goes to Sentry when it is on, and is answered 500
 * as Nest does), with the request's id in that error's log line. Nest logged it without one, so the X-Request-Id a
 * caller quotes led to Fastify's two lines for the request, not to the error and its stack.
 */
@Catch()
export class AppExceptionFilter extends SentryGlobalFilter {
  private static readonly log = new Logger('ExceptionsHandler');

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
